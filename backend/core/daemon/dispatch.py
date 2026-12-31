"""stdin command dispatch — registry-based handlers.

Extracted from daemon/__init__.py (pure structural refactor). The if/elif chain
is replaced by a ``COMMAND_HANDLERS`` dict; each handler receives the request_id
injecting ``emit`` shim instead of capturing a closure-local ``_emit``.
"""

from __future__ import annotations

from backend.core.prompt_templates import load_prompt
from backend.core.prompt_profiles import with_prompt_profile

from backend.core.loop.lifecycle import TERMINAL, transition

import json
import sys
import threading
import traceback
import uuid
from datetime import datetime
from pathlib import Path

from backend.core.config import ConfigManager, ProjectConfig
from backend.core.sync_session import SyncSession
from backend.core.errors import error_payload
from backend.core.storage import StorageCommitUnknown, StorageReferenceMissing
from backend.core.daemon.emit import _emit as _emit_global
from backend.core.daemon.persist import _save_session_checkpoint
from backend.core.daemon.policy_helpers import (
    _snapshot_workspace, _resolve_llm_config, _runtime_llm_from_config,
    _refresh_runtime_llm,
)
from backend.core.loop.models import ProcessStatus, RingLevel
from backend.core.loop.tools import ToolRegistry
from backend.core.loop.capabilities import ActorKind, CapabilityProfiles
from backend.core.loop.trace import (
    DeltaCoalescer,
    TraceJournal,
    list_traces,
    read_trace,
    read_trace_detail,
)


# Tests replace dispatch.threading.Thread to execute task bodies synchronously.
# Keep an immutable reference for the independent deadline watchdog.
_DEADLINE_THREAD = threading.Thread


# ── Command Handlers ────────────────────────────────────────


def _resume_context_snapshot(process, context_snapshot, *, canonical_user_turn: bool):
    """Keep task-local routing facts across non-public resumable boundaries."""
    if context_snapshot is None and process is not None and not canonical_user_turn:
        return dict(process.read_context_snapshot()[0] or {})
    return context_snapshot


def _update_turn_preferences(process, incoming, *, continuing: bool):
    """An approval or recovery makes another RPC, but belongs to the same turn."""
    preferences = process.runtime_preferences
    first = preferences.get("request_started_at_utc") if continuing else None
    preferences.pop("request_started_at_utc", None)
    preferences.update(incoming or {})
    if first:
        preferences["request_started_at_utc"] = first


def _normalize_context_signals(context_snapshot):
    """Convert persisted wire signals to live governance objects."""
    if not context_snapshot or not isinstance(context_snapshot.get("signals"), list):
        return context_snapshot
    from backend.core.loop.signals import normalize_governance_signals
    return {
        **context_snapshot,
        "signals": normalize_governance_signals(context_snapshot["signals"]),
    }


def _resolve_capability_command(cmd: dict, *, default_actor: str) -> dict:
    """Resolve caller intent to a server-owned profile and optional lease."""
    actor_kind = str(cmd.get("actor_kind") or default_actor)
    default_profile = (
        "supervisor.control"
        if actor_kind == ActorKind.SUPERVISOR.value
        else "governance.observe"
    )
    profile_id = str(cmd.get("capability_profile_id") or default_profile)
    profile = CapabilityProfiles.get(profile_id)
    if profile.actor_kind.value != actor_kind and not (
        actor_kind == ActorKind.SUPERVISOR.value
        and profile_id == "supervisor.control"
    ):
        raise ValueError(
            f"Capability profile {profile_id} is not valid for actor {actor_kind}"
        )

    # Raw lists are no longer an authority boundary. Empty lists remain accepted
    # for old clients; non-empty lists must migrate to a profile id.
    raw_tools = cmd.get("tool_registry", cmd.get("tools", [])) or []
    if raw_tools:
        raise ValueError(
            "Raw tool lists cannot grant capabilities; use capability_profile_id"
        )

    task_kind = str(cmd.get("task_kind") or (
        "supervisor" if actor_kind == ActorKind.SUPERVISOR.value else "answer"
    ))
    from backend.core.loop.completion_protocol import TaskKind
    try:
        TaskKind(task_kind)
    except ValueError as exc:
        raise ValueError(f"Unknown task_kind: {task_kind}") from exc
    if cmd.get("self_execute_request") is not None:
        raise ValueError(
            "self_execute_request cannot be granted by a caller; "
            "the supervisor must call request_self_execute"
        )
    lease = None
    tool_names = CapabilityProfiles.resolve_tools(profile_id, lease=lease)
    explicit_test_ids = [
        str(item) for item in (cmd.get("required_test_ids", []) or []) if str(item)
    ]
    from backend.core.loop.test_manifest import extract_declared_test_ids
    declared_test_ids = extract_declared_test_ids(
        "\n".join(str(cmd.get(key, "")) for key in (
            "instruction", "task_description",
        ))
    )
    return {
        "actor_kind": actor_kind,
        "profile_id": profile_id,
        "lease": lease,
        "task_kind": task_kind,
        "required_test_ids": list(dict.fromkeys(
            explicit_test_ids + declared_test_ids
        )),
        "registry": ToolRegistry(tool_names),
    }


def _cmd_fork_agent(cmd, session, project, daemon_ctx, emit):
    apm = daemon_ctx.get("apm") if daemon_ctx else None
    if apm is None:
        emit({"event": "command_result", "cmd": "fork_agent",
              "error": "AgentProcessManager not available"})
        return
    role = cmd.get("role", "worker")
    max_steps = cmd.get("max_steps", 50)
    parent_id = cmd.get("parent_id")
    context_snapshot = cmd.get("context_snapshot")
    task_description = cmd.get("task_description", "")
    task_id = cmd.get("task_id", "")
    try:
        capability = _resolve_capability_command(cmd, default_actor="worker")
        ring = RingLevel.RING_0 if capability["actor_kind"] == "supervisor" else RingLevel.RING_3
        proc = apm.fork(parent_id=parent_id, role=role,
                       tool_registry=capability["registry"], max_steps=max_steps,
                       ring_level=ring, context_snapshot=context_snapshot,
                       task_description=task_description, task_id=task_id,
                       actor_kind=capability["actor_kind"],
                       capability_profile_id=capability["profile_id"],
                       capability_lease=capability["lease"],
                       task_kind=capability["task_kind"],
                       required_test_ids=capability["required_test_ids"])
        emit({"event": "command_result", "cmd": "fork_agent",
              "result": {"process_id": proc.process_id, "role": role,
                         "ring": ring.value}})
    except ValueError as e:
        emit({"event": "command_result", "cmd": "fork_agent",
              "error": str(e)})


def _cmd_dispatch_tool(cmd, session, project, daemon_ctx, emit):
    apm = daemon_ctx.get("apm") if daemon_ctx else None
    dispatcher = daemon_ctx.get("dispatcher") if daemon_ctx else None
    if dispatcher is None or apm is None:
        emit({"event": "command_result", "cmd": "dispatch_tool",
              "error": "ToolDispatcher or AgentProcessManager not available"})
        return
    process_id = cmd.get("process_id", "")
    tool_name = cmd.get("tool", "")
    tool_args = cmd.get("args", {})
    process = apm.get(process_id)
    if process is None:
        emit({"event": "command_result", "cmd": "dispatch_tool",
              "error": f"Process not found: {process_id}"})
        return
    result = dispatcher.dispatch(process, tool_name, tool_args)
    emit({"event": "command_result", "cmd": "dispatch_tool",
          "result": {
              "allowed": result.allowed,
              "data": result.data,
              "error": result.error,
              "duration_ms": result.duration_ms,
              "steps_remaining": result.steps_remaining,
              "process_status": process.status.value,
          }})


def _cmd_llm_configure(cmd, session, project, daemon_ctx, emit):
    base_url = cmd.get("base_url", "")
    api_key = cmd.get("api_key", "")
    model_id = cmd.get("model_id", "")
    if not base_url or not api_key or not model_id:
        emit({"event": "command_result", "cmd": "llm_configure",
              "error": "base_url, api_key, model_id are all required"})
        return
    from backend.core.loop.llm import LLMProvider
    daemon_ctx["llm"] = LLMProvider(
        base_url, api_key, model_id,
        protocol=str(cmd.get("protocol") or "openai_chat"),
        capabilities=dict(cmd.get("capabilities") or {}),
    )
    emit({"event": "command_result", "cmd": "llm_configure",
          "result": {"model": model_id, "base_url": base_url}})


def _cmd_llm_call(cmd, session, project, daemon_ctx, emit):
    llm_provider = _refresh_runtime_llm(daemon_ctx, session.workspace_path)
    evq = daemon_ctx.get("evq") if daemon_ctx else None
    if llm_provider is None:
        emit({"event": "command_result", "cmd": "llm_call",
              "error": "LLM not configured. Send llm_configure first."})
        return
    if evq is None:
        emit({"event": "command_result", "cmd": "llm_call",
              "error": "Event queue not available"})
        return
    messages = cmd.get("messages", [])
    process_id = cmd.get("process_id", "")
    if not messages:
        emit({"event": "command_result", "cmd": "llm_call",
              "error": "messages required"})
        return
    # Run LLM call in background thread to avoid blocking main loop
    def _call_llm_thread():
        try:
            response = llm_provider.chat(messages)
            evq.put({"event": "llm_response", "process_id": process_id,
                     "response": response, "status": "success"})
        except Exception as exc:
            evq.put({"event": "llm_response", "process_id": process_id,
                     "response": None, "status": "error",
                     "error": str(exc)})
    threading.Thread(target=_call_llm_thread, daemon=True,
                    name=f"llm-{process_id[:8]}").start()
    emit({"event": "command_result", "cmd": "llm_call",
          "result": {"status": "pending", "process_id": process_id}})


def _cmd_status(cmd, session, project, daemon_ctx, emit):
    raw = cmd.get("raw", False)
    semantic_only = cmd.get("semantic_only", False)
    if semantic_only:
        d = session.status_dict(semantic=True)
        emit({"event": "command_result", "cmd": "status",
              "result": d.get("semantic", {})})
    else:
        emit({"event": "command_result", "cmd": "status",
              "result": session.status_dict(semantic=not raw)})


def _cmd_scan(cmd, session, project, daemon_ctx, emit):
    emit({"event": "operation_started", "op": "scan"})
    try:
        session.step_scan(hash_cache=daemon_ctx.get("hash_cache"))
        session.step_load_commits()
        emit({"event": "operation_complete", "op": "scan",
              "status": "success",
              "result": session.status_dict(semantic=True)})
    except Exception as exc:
        emit({"event": "operation_complete", "op": "scan",
              "status": "failed", "error": str(exc)})


def _cmd_formalize(cmd, session, project, daemon_ctx, emit):
    indices = cmd.get("indices")
    message = cmd.get("message")
    session.step_load_commits()
    if indices is not None:
        session.selected_workspace = set(indices)
    fc = session.step_create_formal_commit(selected_indices=None if indices is None else set(indices), message=message)
    if fc:
        emit({"event": "command_result", "cmd": "formalize",
              "result": {"commit": f"[{fc.prefix}-{fc.number}]",
                         "message": fc.message}})
    else:
        emit({"event": "command_result", "cmd": "formalize",
              "result": None, "error": "create_formal_commit failed"})


def _cmd_sync(cmd, session, project, daemon_ctx, emit):
    emit({"event": "operation_started", "op": "sync"})
    ok = session.step_sync()
    emit({"event": "operation_complete", "op": "sync",
          "status": "success" if ok else "failed"})


def _cmd_push(cmd, session, project, daemon_ctx, emit):
    emit({"event": "operation_started", "op": "push"})
    ok, _ = session.step_push()
    emit({"event": "operation_complete", "op": "push",
          "status": "success" if ok else "failed"})


def _cmd_trial(cmd, session, project, daemon_ctx, emit):
    from backend.core.application import ApplicationServices
    from backend.core.publish.legacy import trial_rows
    action = cmd.get("action", "list")
    if action == "list":
        session.step_check_trial()
        result = trial_rows(session, compatibility=True)
        emit({"event": "command_result", "cmd": "trial",
              "result": result})
    elif action in ("accept", "promote", "discard"):
        idx = cmd.get("index")
        if idx is None:
            emit({"event": "command_result", "cmd": "trial",
                  "error": "index required"})
            return
        change = ApplicationServices().triage_active_session(
            session, idx, action, expected_revision=cmd.get("expected_revision", ""),
        )
        if change.get("stale"):
            code = "LEGACY_SESSION_STALE" if change.get("session_stale") else "LEGACY_SELECTION_STALE"
            if not cmd.get("expected_revision"):
                code = "LEGACY_SELECTION_REQUIRED"
            emit({"event": "command_result", "cmd": "trial", "result": "failed", "error": code})
            return
        emit({"event": "command_result", "cmd": "trial",
              "result": "ok" if change["triaged"] else "failed",
              **({"error": change["failure_code"]} if change.get("failure_code") else {})})
    else:
        emit({"event": "command_result", "cmd": "trial", "result": "failed", "error": "INVALID_ACTION"})


def _cmd_session(cmd, session, project, daemon_ctx, emit):
    action = cmd.get("action", "status")
    if action == "save":
        path = session.save_session()
        emit({"event": "command_result", "cmd": "session",
              "result": {"saved": str(path)}})
    elif action == "status":
        emit({"event": "command_result", "cmd": "session",
              "result": session.status_dict(semantic=True)})
    elif action == "resume":
        loaded = SyncSession.load_session(project, ConfigManager.load())
        emit({"event": "command_result", "cmd": "session",
              "result": {"resumed": loaded is not None}})


def _cmd_round_complete(cmd, session, project, daemon_ctx, emit):
    changed = _snapshot_workspace(session, project)

    # ── v0.35 Phase 3: 回收 —— round_complete 时从上下文撤出知识 ──
    try:
        from backend.core.knowledge.models import (
            classify_lesson_heat, get_sticky_lessons,
        )
        from backend.core.knowledge.lesson import LessonManager

        ws = Path(session.workspace_path)
        all_lessons = (
            LessonManager.load_instance(ws, project.name)
            + LessonManager.load_pending(ws, project.name)
        )
        sticky_ids = set(get_sticky_lessons(all_lessons))

        # 遍历 A Agent session（如果存在），标记非 sticky 的 recall 结果
        # 注意：此 worktree 版没有 ContextWindow；主动 prunes 留给未来
        emit({
            "event": "recycle_check",
            "total_lessons": len(all_lessons),
            "sticky_count": len(sticky_ids),
            "hot_lesson_ids": list(sticky_ids)[:5],
        })
    except Exception:
        pass

    emit({"event": "command_result", "cmd": "round_complete",
          "result": {"snapshot": changed is not None,
                     "files": len(changed) if changed else 0}})


def _cmd_reject(cmd, session, project, daemon_ctx, emit):
    reason = cmd.get("reason", "")
    instruction = cmd.get("instruction", "")
    from backend.core.history import HistoryManager
    HistoryManager.add_operation(
        project.name, "rejection", "recorded",
        {"round": cmd.get("round", 0),
         "reason": reason,
         "instruction": instruction,
         "timestamp": datetime.now().isoformat()},
        correlation_id=session._correlation_id,
    )
    rejection_count = sum(e.project_name == project.name and e.operation == "rejection"
                          for e in HistoryManager.load())
    emit({"event": "command_result", "cmd": "reject",
          "result": {"rejection_count": rejection_count}})


def _process_status_payload(proc, *, presentation: dict | None = None) -> dict:
    """Canonical public process projection shared by every native status path."""
    from backend.core.loop.permission_broker import pending_for_display
    proc_session = getattr(proc, "session", None)
    child_ids, child_contracts, child_reviews = proc.coordination_snapshot()
    worktree_path = getattr(proc, "worktree_path", "")
    worktree = dict(getattr(proc, "worktree", {}) or {})
    isolated = bool(worktree.get("isolated", False))
    dependencies = list(getattr(proc, "depends_on", []) or [])
    owner_parent = [proc.parent_id] if proc.parent_id else []
    manager = getattr(proc, "_manager", None)
    if presentation is None:
        presentation = (manager.presentation.read(proc.process_id)
                        if manager is not None and getattr(manager, "presentation", None) else {})
    downstream_ids = [
        item.process_id for item in manager.downstream_of(proc.process_id)
    ] if manager is not None else []
    proc_session = getattr(proc, "session", None)
    estimated_tokens = (
        proc_session.estimate_tokens() if proc_session is not None else 0
    )
    # Keep the compatibility attribute current for recovery and third-party
    # projections, but derive the authoritative value from the live session.
    proc.estimated_tokens = estimated_tokens
    process_context = (
        proc.read_context_snapshot()[0]
        if hasattr(proc, "read_context_snapshot")
        else dict(getattr(proc, "context_snapshot", {}) or {})
    )
    from backend.core.loop.provider_identity import recorded_model_id
    from backend.core.loop.lifecycle import execution_closeout
    from backend.core.loop.coordination import coordination_summary_from_context
    return {
        "process_id": proc.process_id,
        "role": proc.role,
        "display_name": str(getattr(proc_session, "display_name", "")),
        **presentation,
        "session_id": str(getattr(proc_session, "session_id", "")),
        "ring_level": proc.ring_level.value,
        "status": proc.status.value,
        "execution_active": bool(manager and getattr(manager, "is_executing", lambda _pid: False)(proc.process_id)),
        **execution_closeout(proc, manager),
        "routing_compilation": dict((process_context.get("task_contract") or {}).get("routing_compilation") or {}),
        "state_revision": int(getattr(proc, "durable_revision", 0)),
        "steps_used": proc.steps_used,
        "max_steps": proc.max_steps,
        "parent_id": proc.parent_id,
        "parent_ids": list(dict.fromkeys(owner_parent + dependencies)),
        "depends_on": dependencies,
        "downstream_ids": downstream_ids,
        "child_ids": child_ids,
        "child_contracts": child_contracts,
        "child_reviews": child_reviews,
        "created_at": proc.created_at,
        "worktree_path": worktree_path,
        "worktree": {
            **worktree,
            "path": str(worktree.get("path") or worktree_path),
            "isolated": isolated,
            "state": str(
                worktree.get("state") or ("isolated" if isolated else "shared_workspace")
            ),
            "base_commit": str(worktree.get("base_commit") or ""),
            "output_commit": str(worktree.get("result_commit") or ""),
            "dirty": worktree.get("dirty"),
        },
        "provider_id": getattr(proc, "provider_id", ""),
        "model_id": recorded_model_id(getattr(proc, "model_id", ""), getattr(proc_session, "host_ledger", [])),
        "estimated_tokens": estimated_tokens,
        "active_task_id": getattr(proc, "active_task_id", ""),
        "task_kind": getattr(proc, "task_kind", ""),
        "actor_kind": getattr(proc, "actor_kind", ""),
        "capability_profile_id": getattr(proc, "capability_profile_id", ""),
        "relationship_policy": dict(
            process_context.get("relationship_policy") or {}
        ),
        "coordination": coordination_summary_from_context(process_context),
        "pending_decision": pending_for_display(proc.pending_decision, proc),
        "advancement": __import__("backend.core.loop.mechanisms", fromlist=["projection"]).projection(proc),
        "task_execution_policy": __import__("backend.core.loop.task_execution_policy", fromlist=["projection"]).projection(proc),
        "task_contract_revision": int((process_context.get("task_contract") or {}).get("revision", 0)),
        "harness_mechanisms": __import__("backend.core.mechanism_runtime.application", fromlist=["projection"]).projection(proc),
        "task_maintenance": {key: (process_context.get("task_maintenance") or {}).get(key)
                             for key in ("task_id", "revision", "epoch", "phase", "manifest", "changes", "maintenance_items")},
        "recovery": dict(proc.recovery) if isinstance(proc.recovery, dict) else None,
        "mailbox": (
            proc.mailbox.snapshot() if getattr(proc, "mailbox", None) is not None else None
        ),
        "task_budget": (
            proc.task_budget.snapshot()
            if getattr(proc, "task_budget", None) is not None else None
        ),
        "context": (
            proc_session.context_view(auto_compact=bool(
                getattr(proc, "runtime_preferences", {}).get("auto_compact", True)
            )) if proc_session is not None else {}
        ),
        "cache_summary": (
            proc_session.cache_summary() if proc_session is not None else {}
        ),
    }


def _cmd_loop_status(cmd, session, project, daemon_ctx, emit):
    apm = daemon_ctx.get("apm") if daemon_ctx else None
    storage = (daemon_ctx or {}).get("storage")
    storage_projection_errors: list[dict[str, str]] = []

    def read_storage_projection(surface: str, reader, fallback):
        """Keep live runtime status available when a durable read is damaged.

        Project-wide B history is authoritative when it can be read, but a
        damaged SQLite page must not hide still-running in-memory processes or
        turn the entire Dashboard into an INTERNAL_ERROR.  The storage health
        payload below carries the failure explicitly and suppresses all
        maintenance writes for this poll.
        """
        if storage is None:
            return fallback
        try:
            return reader()
        except Exception as exc:
            storage_projection_errors.append({
                "surface": surface,
                "message": str(exc),
            })
            return fallback

    processes = read_storage_projection(
        "project_b_processes", storage.read_project_b_processes
        if storage is not None else None, {},
    )
    # The B-process projection intentionally excludes A for /processlist, but
    # /runtime context and the project chat need the latest durable root even
    # after it has left the in-memory manager.  Merge the two read models here;
    # the UI must not infer A usage from a B-only collection.
    root_reader = getattr(storage, "read_latest_root_process", None) if storage is not None else None
    if callable(root_reader):
        durable_root = read_storage_projection(
            "latest_root_process", root_reader, None,
        )
        if isinstance(durable_root, dict) and durable_root.get("process_id"):
            processes[str(durable_root["process_id"])] = durable_root
    from backend.core.loop.permission_broker import project_stored_permissions
    processes = project_stored_permissions(processes)
    if apm is not None:
        presentations = read_storage_projection(
            "process_presentation", getattr(storage, "read_process_presentations", lambda: {})
            if storage is not None else None, {},
        )
        for pid, proc in apm._processes.items():
            if getattr(proc, "role", None) == "subagent":
                continue
            processes[pid] = _process_status_payload(proc, presentation=presentations.get(pid, {}))
    # Stored running labels are recovery/history facts, not live execution.
    for payload in processes.values():
        payload.setdefault("execution_active", False)
    pending_question_rows = []
    for payload in processes.values():
        pending = payload.get("pending_decision")
        if not isinstance(pending, dict):
            continue
        pending_question_rows.append({
            **pending,
            "source_process_id": str(pending.get("source_process_id") or payload.get("process_id") or ""),
            "source_actor_kind": str(pending.get("source_actor_kind") or payload.get("actor_kind") or "worker"),
            "source_display_name": str(pending.get("source_display_name") or payload.get("display_name") or "B"),
            "owner_process_id": str(pending.get("owner_process_id") or payload.get("parent_id") or payload.get("process_id") or ""),
        })
    pending_question_rows.sort(key=lambda item: (
        str(item.get("created_at") or ""), int(item.get("decision_sequence") or 0),
        str(item.get("decision_id") or ""),
    ))
    from backend.core.history import HistoryManager
    try:
        entries = HistoryManager.load()
    except Exception as exc:
        entries = []
        if storage is not None:
            storage_projection_errors.append({
                "surface": "history", "message": str(exc),
            })
    recent_tools = []
    for e in entries:
        if e.operation == "tool_executed" and e.project_name == project.name:
            d = e.detail
            recent_tools.append({
                "timestamp": e.timestamp,
                "process_id": d.get("process_id", ""),
                "tool_name": d.get("tool_name", ""),
                "allowed": d.get("allowed", False),
                "duration_ms": d.get("duration_ms", 0),
                "role": d.get("role", ""),
                "blocked_reason": d.get("blocked_reason", ""),
                "diff": d.get("diff", ""),
            })
    recent_tools = recent_tools[-20:]
    empty_conversations = {
        "main_conversation": [], "agent_conversations": {},
        "conversation_process_id": "", "session_id": "",
    }
    conversations = read_storage_projection(
        "latest_conversations", storage.read_latest_conversations
        if storage is not None else None, dict(empty_conversations),
    )
    if storage is not None:
        project_b_conversations = read_storage_projection(
            "project_b_conversations", storage.read_project_b_conversations, {},
        )
        conversations["agent_conversations"] = {
            **project_b_conversations,
            **dict(conversations.get("agent_conversations") or {}),
        }
    storage_health = None
    if storage is not None:
        if storage_projection_errors:
            storage_health = {
                "level": "blocked",
                "reasons": ["storage_projection_failed"],
                "message": "; ".join(
                    f"{item['surface']}: {item['message']}"
                    for item in storage_projection_errors
                ),
                "projection_errors": storage_projection_errors,
            }
        else:
            try:
                storage_health = storage.check_health().to_dict()
                # Dashboard polling is frequent, but the runtime enforces a
                # monotonic five-minute sampling cadence before any metric write.
                storage.record_storage_metric()
                storage.maintain_cas()
            except Exception as exc:
                storage_health = {
                    "level": "blocked",
                    "reasons": ["storage_health_check_failed"],
                    "message": str(exc),
                }
    emit({"event": "command_result", "cmd": "loop_status",
          "result": {
              "daemon_online": True,
              "provider_routes": daemon_ctx["llm"].status() if hasattr((daemon_ctx or {}).get("llm"), "status") else [],
              "usability_statistics": daemon_ctx["usability"].status() if (daemon_ctx or {}).get("usability") else {"state": "unavailable"},
              "processes": processes,
              "pending_questions": pending_question_rows,
              "recent_tool_executed": recent_tools,
              **conversations,
              "recovery_available": list(
                  (daemon_ctx or {}).get("recovery_available", [])
              ),
              "recovery_candidates": [
                  dict(item) for item in
                  (daemon_ctx or {}).get("recovery_candidates", [])
                  if isinstance(item, dict)
              ],
              "storage": storage_health,
          }})


def _cmd_task_result(cmd, session, project, daemon_ctx, emit):
    """Return the authoritative state of one admitted Agent process.

    ``agent_complete`` is the low-latency notification path, but it must not be
    the only way a Native Host can learn that durable work finished.  This
    read-only command is deliberately small so clients can reconcile a missed
    or delayed terminal notification without loading history, traces, or the
    complete Dashboard status projection.
    """
    apm = daemon_ctx.get("apm") if daemon_ctx else None
    process_id = str(cmd.get("process_id") or "")
    task_id = str(cmd.get("task_id") or "")
    process = apm.get(process_id) if apm is not None and process_id else None
    if process is None:
        emit({"event": "command_result", "cmd": "task_result",
              "error": f"Process not found: {process_id}"})
        return
    if task_id and str(process.active_task_id or "") != task_id:
        emit({"event": "command_result", "cmd": "task_result",
              "error": "TASK_CORRELATION_MISMATCH"})
        return
    terminal = process.status not in {
        ProcessStatus.RUNNING,
        ProcessStatus.WAITING,
        ProcessStatus.AWAITING_USER,
        ProcessStatus.CANCELLING,
        ProcessStatus.RECOVERING,
        ProcessStatus.RESUME_AVAILABLE,
        ProcessStatus.RECOVERY_REVIEW_REQUIRED,
    }
    turn_settled = bool(process.status == ProcessStatus.AWAITING_USER
                        and process.lifecycle_finalized and isinstance(process.result, dict))
    execution_lock = getattr(process, '_run_lock', None)
    turn_owned = execution_lock is not None and execution_lock.locked()
    outcome_available = (terminal or turn_settled) and not turn_owned and isinstance(process.result, dict)
    emit({"event": "command_result", "cmd": "task_result",
          "result": {
              "task_id": str(process.active_task_id or task_id),
              "process_id": process.process_id,
              "session_id": str(getattr(process.session, "session_id", "")),
              "status": process.status.value,
              "terminal": terminal,
              "turn_settled": turn_settled and not turn_owned,
              "outcome": dict(process.result) if outcome_available else None,
          }})


def _cmd_cache_stats(cmd, session, project, daemon_ctx, emit):
    hash_cache = daemon_ctx.get("hash_cache") if daemon_ctx else None
    stats = hash_cache.stats() if hash_cache else {}
    emit({"event": "command_result", "cmd": "cache_stats",
          "result": stats})


def _cmd_trace(cmd, session, project, daemon_ctx, emit):
    """Read the observer-only task trace without touching Agent state."""
    action = str(cmd.get("action") or "read")
    workspace = session.workspace_path
    storage = (daemon_ctx or {}).get("storage")
    try:
        if action == "detail":
            result = {
                "ref": str(cmd.get("ref", "")),
                "detail": read_trace_detail(
                    workspace, str(cmd.get("ref", "")), storage=storage,
                ),
            }
        elif action == "list":
            result = {"traces": list_traces(
                workspace, limit=100, storage=storage,
            )}
        elif action in {"summary", "index", "block"}:
            from backend.core.loop.trace import TraceJournal
            trace_id = str(cmd.get("trace_id") or cmd.get("task_id") or "")
            if not trace_id:
                raise ValueError("trace_id is required")
            with TraceJournal(workspace, trace_id, storage=storage) as journal:
                if action == "summary":
                    result = journal.read_summary(process_id=str(cmd.get("process_id") or ""),
                                                  include_recent=cmd.get("include_recent", True) is not False)
                elif action == "index":
                    result = journal.read_index(process_id=str(cmd.get("process_id") or ""),
                        after_seq=int(cmd.get("after_seq", -1)), limit=int(cmd.get("limit", 200)), snapshot=cmd.get("snapshot"))
                else:
                    result = journal.read_block(cmd.get("body_ref"),
                        after_seq=int(cmd["after_seq"]) if "after_seq" in cmd else None, limit=int(cmd.get("limit", 500)))
        else:
            trace_id = str(cmd.get("trace_id") or cmd.get("task_id") or "")
            if not trace_id:
                raise ValueError("trace_id is required")
            result = read_trace(
                workspace,
                trace_id,
                after_seq=int(cmd.get("after_seq", 0) or 0),
                limit=int(cmd.get("limit", 500) or 500),
                storage=storage,
                process_id=str(cmd.get("process_id") or ""),
                include_deltas=cmd.get("include_deltas", True) is not False,
            )
        emit({"event": "command_result", "cmd": "trace", "result": result})
    except (OSError, ValueError) as exc:
        emit({"event": "command_result", "cmd": "trace", "error": str(exc)})


def _btw_parent_snapshot(apm, process_id: str, *, max_chars: int = 24000, store=None) -> dict:
    """Build a bounded, read-only view of an A/B session for a BTW sidecar.

    The sidecar never receives tool authority and its messages are not appended
    to the parent session.  Only user/assistant prose is copied: provider
    reasoning, tool receipts and system/governance instructions remain outside
    this low-authority conversational view.
    """
    process = apm.get(process_id) if apm is not None and process_id else None
    if process is None:
        # Completed conversations need not be live processes after a daemon
        # restart. Read the existing atomic checkpoint, without restoring an
        # executor, granting a lease or registering a second process.
        reader = getattr(store, 'read_discussion_state', None) or getattr(store, 'load_process_state', None)
        state = reader(process_id) if reader and process_id else None
        if not state or process_id in store.deleted_process_ids():
            return {"attached": False, "process_id": process_id}
        from types import SimpleNamespace
        raw = state.get("process") or {}
        runtime = state.get("runtime_state") or {}
        context = dict(runtime.get("context_snapshot") or {})
        proxy = SimpleNamespace(process_id=process_id, role=raw.get("role",""),
            active_task_id=(state.get("task") or {}).get("task_id") or (state.get("task") or {}).get("id") or process_id,
            parent_id=raw.get("parent_process_id"),
            depends_on=[d["depends_on_process_id"] for d in state.get("dependencies",[]) if d.get("depends_on_process_id")],
            status=SimpleNamespace(value=raw.get("status","")),
            task_description=(state.get("task",{}).get("contract") or {}).get("task_description",""),
            pending_decision=runtime.get("pending_decision"),
            session=SimpleNamespace(messages=(state.get("session") or {}).get("messages",[]),
                host_ledger=(state.get("session") or {}).get("host_ledger",[])),
            read_context_snapshot=lambda: (context,int(raw.get("state_revision",0))))
        snapshot = _btw_parent_snapshot(SimpleNamespace(get=lambda _id:proxy),process_id,max_chars=max_chars)
        if 'public_pending_question' in state:
            snapshot['pending_question'] = state['public_pending_question']
        snapshot['source_warnings'] = list(state.get('source_warnings') or [])
        snapshot['partial'] = bool(snapshot['source_warnings'])
        snapshot['projection'] = state.get('projection','saved-discussion-source')
        return snapshot

    context, version = process.read_context_snapshot()
    contract = dict(context.get("task_contract") or {})
    visible_contract = {
        key: contract[key]
        for key in (
            "goal", "execution_mode", "delegation_required", "deliverables",
            "acceptance_criteria", "uncertainties", "requires_user_decision",
        )
        if key in contract
    }
    remaining = max(0, int(max_chars))
    selected: list[dict] = []
    from backend.core.loop.session import _is_conversation_user
    messages = [item for item in list(getattr(getattr(process, "session", None), "messages", []) or [])
        if isinstance(item, dict) and not item.get("host_authority") and item.get("provider_visible") is not False
        and (_is_conversation_user(item) or item.get("role") == "assistant")]
    clipped_content = False
    for item in reversed(messages):
        if not isinstance(item, dict) or item.get("role") not in {"user", "assistant"}:
            continue
        content = item.get("content")
        if not isinstance(content, str) or not content.strip():
            continue
        if remaining <= 0:
            break
        clipped = content[:min(6000, remaining)]
        clipped_content = clipped_content or len(clipped) < len(content)
        selected.append({"role": item["role"], "content": clipped})
        remaining -= len(clipped)
    selected.reverse()
    # Keep the current public card outside conversational truncation. Reuse the
    # ledger projection, not an invented question or a copy of internal policy.
    from backend.core.loop.question_broker import decision_evidence
    pending = getattr(process, "pending_decision", None) or {}
    pending_question = next((item for item in decision_evidence(process, limit=32)["items"]
        if item["decision_id"] == pending.get("decision_id") and item["status"] == "awaiting_user"), None) if pending else None
    return {
        "attached": True,
        "process_id": process.process_id,
        "task_id": getattr(process, "active_task_id", "") or process.process_id,
        "contract_revision": int(contract.get("revision", 0)),
        "role": process.role,
        "status": process.status.value,
        "task_description": process.task_description,
        "context_version": version,
        "task_contract": visible_contract,
        "owner_process_id": getattr(process,"parent_id",None) or "",
        "depends_on": list(getattr(process,"depends_on",[]) or []),
        "relationship_policy": dict(context.get("relationship_policy") or {}),
        "pending_question": pending_question,
        "conversation": selected,
        "truncated": clipped_content or len(selected) < sum(
            1 for item in messages
            if isinstance(item, dict)
            and item.get("role") in {"user", "assistant"}
            and isinstance(item.get("content"), str)
            and item.get("content", "").strip()
        ),
    }


def _btw_scope_snapshot(apm, process_ids: list[str], *, max_chars: int = 32000, store=None) -> dict:
    """Build one bounded BTW view across a selected A/B group."""
    selected_ids = list(dict.fromkeys(
        str(item) for item in list(process_ids or []) if str(item)
    ))[:64]
    if not selected_ids:
        return {"attached": False, "source_process_ids": [], "sources": []}
    per_source = max(1, int(max_chars) // len(selected_ids))
    sources = [
        _btw_parent_snapshot(apm, process_id, max_chars=per_source, store=store)
        for process_id in selected_ids
    ]
    sources = [item for item in sources if item.get("attached")]
    graph = []
    for source in sources:
        graph.append({key:source[key] for key in
                      ("process_id","owner_process_id","depends_on","relationship_policy")})
    return {
        "attached": bool(sources),
        "partial": len(set(process_ids)) > len(sources) or any(item.get("truncated") or item.get('partial') for item in sources),
        "focus_process_id": selected_ids[0],
        "source_process_ids": [str(item["process_id"]) for item in sources],
        "sources": sources,
        "relationship_graph": graph,
    }


def _decision_instruction(pending, answer, selected_option, *, resume_original_calls):
    """Describe the committed choice without turning a rule into an order to use a tool."""
    if resume_original_calls:
        return ""
    guidance = "Continue the same task under this decision."
    if pending.get("kind") == "execution_policy":
        outcome = ("Rules applied." if selected_option["action"] == "apply"
                   else "Kept the previous rules. Do not repeat the cancelled proposal.")
        guidance = (
            f"{outcome} This choice concerns rules only. It grants no resource access. "
            "If the original request only set conditions or exceptions, finish with a brief scope summary now. "
            "Make no tool calls, including trial reads or permission requests. "
            "Continue only work explicitly requested in addition to the rule, under the effective policy. "
            "执行时只给工具自身的参数。不要复制规则的 action 字段，Gitgo 按当前规则决定是否询问。"
        )
    return f"[USER DECISION {pending['decision_id']}]\n{answer}\n{guidance}"


def _cmd_task(cmd, session, project, daemon_ctx, emit):
    # A decision ticket and a mechanism revision must linearize on the same
    # admission fence. Provider execution happens on its separate run thread.
    if cmd.get("action") == "decision":
        manager = (daemon_ctx or {}).get("apm")
        process = manager.get(str(cmd.get("process_id") or "")) if manager else None
        if process is not None:
            from backend.core.loop.mechanism_lifecycle import fence
            with fence(process):
                return _cmd_task_body(cmd, session, project, daemon_ctx, emit)
    return _cmd_task_body(cmd, session, project, daemon_ctx, emit)


def _cmd_task_body(cmd, session, project, daemon_ctx, emit):
    # ── 原生 Task 命令 —— Agent 编排的单一入口 ──
    # 整合了 MCP 层之前的 _resolve_llm_config / _ensure_agent / _chat_via_daemon 逻辑。
    # MCP 工具变为薄适配器：只构建上下文 + 调用此命令。
    apm = daemon_ctx.get("apm") if daemon_ctx else None
    dispatcher = daemon_ctx.get("dispatcher") if daemon_ctx else None
    evq = daemon_ctx.get("evq") if daemon_ctx else None
    llm_provider = daemon_ctx.get("llm") if daemon_ctx else None
    action = cmd.get("action", "chat")
    canonical_user_turn = action == "chat"
    if action == "continue_mechanism":
        action = "chat"

    if action in {"undo_preview", "undo"}:
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        store = (daemon_ctx or {}).get("session_store")
        if store is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "SESSION_UNDO_STORAGE_UNAVAILABLE"})
            return
        process_id = str(cmd.get("process_id") or "")
        process = apm.get(process_id) if process_id else None
        if process is None and not process_id:
            roots = [
                item for item in apm.list_processes()
                if item.parent_id is None and item.session is not None
            ]
            process = max(roots, key=lambda item: item.created_at or "") if roots else None
            process_id = process.process_id if process is not None else ""
        if not process_id:
            latest = store.load_latest_root_process_state()
            process_id = str((latest or {}).get("process", {}).get("process_id") or "")
        if not process_id:
            emit({"event": "command_result", "cmd": "task",
                  "error": "SESSION_UNDO_UNAVAILABLE:no conversation"})
            return
        state = store.load_process_state(process_id)
        session_id = str((state or {}).get("session", {}).get("session_id") or "")
        process_scope = (
            apm._cancellation_closure(process_id)
            if apm.get(process_id) is not None else []
        )
        # A and each B own distinct sessions. Session equality therefore does
        # not describe the task tree and previously allowed an A rewind while
        # a descendant was still executing. Use the same ownership/DAG closure
        # as cancellation so undo cannot fork live side effects from history.
        live = [
            item for item in process_scope
            if item.status in {
                ProcessStatus.RUNNING, ProcessStatus.WAITING,
                ProcessStatus.AWAITING_USER, ProcessStatus.CANCELLING,
                ProcessStatus.RECOVERING,
            }
        ]
        if live:
            emit({"event": "command_result", "cmd": "task",
                  "error": "SESSION_UNDO_PROCESS_TREE_ACTIVE:" + ",".join(
                      item.process_id for item in live
                  )})
            return
        try:
            preview = store.preview_undo(process_id)
        except (ValueError, RuntimeError) as exc:
            emit({"event": "command_result", "cmd": "task", "error": str(exc)})
            return
        if action == "undo_preview":
            emit({"event": "command_result", "cmd": "task", "result": preview})
            return
        checkpoint_id = str(cmd.get("checkpoint_id") or "")
        if not checkpoint_id:
            emit({"event": "command_result", "cmd": "task",
                  "error": "SESSION_UNDO_CONFIRMATION_REQUIRED"})
            return
        try:
            result, restored, target = store.undo(process_id, checkpoint_id)
        except (ValueError, RuntimeError) as exc:
            emit({"event": "command_result", "cmd": "task", "error": str(exc)})
            return
        target_runtime = dict(target.get("runtime_state") or {})
        for item in apm.list_processes():
            if item.session is not None and item.session.session_id == session_id:
                from backend.core.loop.read_approval import revoke_read_requests
                revoke_read_requests(item)
                item.session = restored
        apm._sessions[session_id] = restored
        anchor = apm.get(process_id)
        if anchor is not None:
            with anchor._coordination_lock:
                anchor.child_ids = list(target_runtime.get("child_ids") or [])
                anchor.delegated_contracts = dict(
                    target_runtime.get("delegated_contracts") or {}
                )
                anchor.child_reviews = dict(target_runtime.get("child_reviews") or {})
            anchor.pending_decision = None
            anchor.capability_lease = None
            anchor.dynamic_tools.clear()
            anchor.runtime_preferences["session_lineage_rewound"] = checkpoint_id
            store.save_process_checkpoint(anchor)
        if evq is not None:
            evq.put({
                "event": "session_rewound",
                "process_id": process_id,
                "session_id": session_id,
                "checkpoint_id": checkpoint_id,
                "messages_removed": result.get("messages_removed", 0),
                "workspace_reverted": False,
            })
        emit({"event": "command_result", "cmd": "task", "result": result})
        return

    if action == "btw_cancel":
        sidecar_id = str(cmd.get("sidecar_id") or "")
        tasks = (daemon_ctx or {}).setdefault("btw_tasks", {})
        lock = (daemon_ctx or {}).setdefault("btw_tasks_lock", threading.RLock())
        with lock:
            entry = tasks.get(sidecar_id)
        if entry is None:
            emit({"event": "command_result", "cmd": "task", "result": {
                "sidecar_id": sidecar_id, "cancelled": False,
                "reason": "sidecar_not_active",
            }})
            return
        entry["cancel_event"].set()
        sidecar_process = entry.get("process")
        if sidecar_process is not None:
            sidecar_process.cancel_requested = True
            sidecar_process.cancellation_reason = "user_cancelled"
        emit({"event": "command_result", "cmd": "task", "result": {
            "sidecar_id": sidecar_id, "cancelled": True,
        }})
        return

    if action == "btw":
        review = cmd.get("experience_review")
        llm_provider = _refresh_runtime_llm(daemon_ctx, session.workspace_path) if review is None else None
        if review is None and llm_provider is None:
            cfg = _resolve_llm_config(str(session.workspace_path))
            if cfg:
                llm_provider = _runtime_llm_from_config(cfg)
        if review is None and llm_provider is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "LLM provider not configured"})
            return
        question = str(cmd.get("question") or "").strip()
        if not question:
            emit({"event": "command_result", "cmd": "task",
                  "error": "question is required"})
            return
        requested_process_ids = list(cmd.get("process_ids") or [])
        if not requested_process_ids and cmd.get("process_id"):
            requested_process_ids = [str(cmd.get("process_id"))]
        parent_snapshot = {}
        if review is None and cmd.get("publish_evidence") is None:
            parent_snapshot = _btw_scope_snapshot(apm, requested_process_ids, store=(daemon_ctx or {}).get("session_store"))
        if review is not None:
            from backend.core.application.services import ApplicationServices
            from backend.core.application.experience_egress import review_provider
            from backend.core.storage.models import ExperienceError

            def authorized_context():
                if not isinstance(review, dict) or review.get("approved") is not True:
                    raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "Approve the displayed review context first.")
                scope = ApplicationServices().experience.pending_btw_context(
                    project.name, review.get("project_id"), review.get("pending_id"), review.get("version"),
                    working_draft=review.get("working_draft"),
                )
                if scope["context_id"] != review.get("context_id"):
                    raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "The review context or model changed. Reopen the review.")
                return scope

            try:
                scope = authorized_context()
                llm_provider = review_provider(scope["provider_id"], scope["provider_revision"], authorized_context)
                parent_snapshot = {"experience_candidate": scope["context"]}
            except ExperienceError as exc:
                emit({"event": "command_result", "cmd": "task", "error": str(exc),
                      "code": exc.code, "error_info": {"name": exc.code, "details": exc.details}})
                return
        if review is None and cmd.get("publish_evidence") is not None:
            parent_snapshot = {"attached": False, "sources": [], "source_process_ids": [],
                               "publish_observation": cmd["publish_evidence"]}
        if cmd.get("lesson_proposal") is not None:
            ref = cmd["lesson_proposal"]
            try:
                if not isinstance(ref, dict):
                    raise ValueError("INVALID_HARVEST_REFERENCE")
                from backend.core.knowledge.harvest import get_harvest_proposal_context
                from backend.core.history import HistoryManager
                with HistoryManager.workspace_scope(str(session.workspace_path)):
                    parent_snapshot["lesson_proposal"] = get_harvest_proposal_context(
                        project.name, str(ref.get("proposal_id") or ""),
                        str(ref.get("proposal_version") or ""), ref.get("candidate_index", 0), ref.get("draft"))
            except ValueError as exc:
                emit({"event": "command_result", "cmd": "task", "error": str(exc)})
                return
        sidecar_id = str(cmd.get("sidecar_id") or uuid.uuid4())
        tasks = (daemon_ctx or {}).setdefault("btw_tasks", {})
        lock = (daemon_ctx or {}).setdefault("btw_tasks_lock", threading.RLock())
        with lock:
            if sidecar_id in tasks:
                emit({"event": "command_result", "cmd": "task",
                      "error": f"BTW_SIDECAR_BUSY:{sidecar_id}"})
                return
        cancel_event = threading.Event()
        entry = {"cancel_event": cancel_event, "process": None, "thread": None}
        sidecar_workspace = str(session.workspace_path) if review is None else ""

        @with_prompt_profile
        def run_btw_sidecar():
            reasoning_parts: list[str] = []
            try:
                from backend.core.loop.executor import agent_step
                from backend.core.loop.runtime import AgentRuntimeFactory, RuntimeSpec
                profile_id = "supervisor.chat" if review is not None else "supervisor.answer"
                tool_names = CapabilityProfiles.resolve_tools(profile_id)
                sidecar = AgentRuntimeFactory.create(RuntimeSpec(
                    role="btw-sidecar",
                    ring_level=RingLevel.RING_3,
                    tool_registry=ToolRegistry(tool_names),
                    max_steps=12,
                    context_snapshot={"brief": "Isolated read-only BTW discussion."},
                    task_description=question[:200],
                    task_id=f"btw:{sidecar_id}",
                    workspace_path=sidecar_workspace,
                    provider_id=str(getattr(llm_provider, "provider_id", "")),
                    model_id=str(getattr(llm_provider, "model_id", "")),
                    actor_kind="supervisor",
                    capability_profile_id=profile_id,
                    task_kind="answer",
                    runtime_preferences={"auto_compact": True},
                    storage=getattr(apm, "storage", None),
                ))
                sidecar.cancellation_event = cancel_event
                with lock:
                    if sidecar_id in tasks:
                        tasks[sidecar_id]["process"] = sidecar
                for item in list(cmd.get("history") or [])[-8:]:
                    if not isinstance(item, dict) or item.get("role") not in {
                        "user", "assistant",
                    }:
                        continue
                    content = str(item.get("content") or "")[:8000]
                    if item["role"] == "user":
                        sidecar.session.append_user(content)
                    else:
                        sidecar.session.append_assistant(content)

                # Parent evidence and application policy are model context,
                # not a new user goal. Passing the entire snapshot as the
                # instruction duplicated it in alignment's original/current
                # request and promoted quoted parent text into intent sources.
                instructions = load_prompt('runtime/btw')
                if review is not None:
                    from backend.core.application.experience_redraft import draft_instruction
                    instructions = draft_instruction(scope["context"]["kind"])
                sidecar.session.append_host_steering(
                    instructions
                    + "\nPARENT_SNAPSHOT_DATA:\n"
                    + json.dumps(parent_snapshot, ensure_ascii=False, sort_keys=True),
                    steering_type='btw_parent_context', version=sidecar_id,
                )

                def emit_sidecar_event(event: dict) -> None:
                    payload = dict(event)
                    payload["sidecar_id"] = sidecar_id
                    payload["btw"] = True
                    if payload.get("event") == "reasoning_delta":
                        reasoning_parts.append(str(payload.get("delta") or ""))
                    emit(payload)

                outcome = agent_step(
                    process=sidecar,
                    llm_provider=llm_provider,
                    instruction=question,
                    dispatcher=dispatcher,
                    workspace_path=sidecar_workspace,
                    on_stream_event=emit_sidecar_event,
                )
                if sidecar.pending_decision:
                    # Only the existing real question is published. The sidecar
                    # keeps its read-only registry; configuration is a scoped
                    # application command committed by the user's real reply.
                    if apm is None:raise RuntimeError("BTW question routing requires the process manager")
                    store=(daemon_ctx or {}).get("session_store")
                    if store is None:raise RuntimeError("BTW question requires durable checkpoint storage")
                    store.save_process_checkpoint(sidecar)
                    apm.register_restored(sidecar)
                usage = (
                    dict(sidecar.session.provider_usage[-1])
                    if sidecar.session.provider_usage else {}
                )
                task_error = (outcome or {}).get("error")
                if isinstance(task_error, dict):
                    emit_sidecar_event({
                        "event": "error", "code": task_error.get("code"),
                        "message": str(task_error.get("message") or "BTW task failed"),
                    })
                result = {
                    "sidecar_id": sidecar_id,
                    "answer": str((outcome or {}).get("response")
                                  or (task_error or {}).get("message") or ""),
                    "error": task_error,
                    "reasoning_content": "".join(reasoning_parts),
                    "usage": usage,
                    "status": str((outcome or {}).get("status") or sidecar.status.value),
                    "isolated": True,
                    "read_only_tools": True,
                    "pending_decision":dict(sidecar.pending_decision) if sidecar.pending_decision else None,
                    "decision_process_id":sidecar.process_id if sidecar.pending_decision else "",
                    "parent_context_attached": bool(parent_snapshot.get("attached")),
                    "parent_process_id": str(
                        (parent_snapshot.get("source_process_ids") or [""])[0]
                    ),
                    "source_process_ids": list(parent_snapshot.get("source_process_ids") or []),
                    "attached_source_count": len(parent_snapshot.get("sources") or []),
                }
                storage = (daemon_ctx or {}).get("storage") or getattr(apm, "storage", None)
                if review is not None:
                    from backend.core.application.experience_redraft import draft_patch
                    authorized_context()
                    if not task_error and result["status"] == "completed":
                        result["experience_draft"] = draft_patch(scope["context"], result["answer"])
                elif storage is not None and hasattr(storage, "commit_state_revision"):
                    from backend.core.loop.discussion_adoption import save_discussion
                    result.update(save_discussion(storage, sidecar_id, question, result, parent_snapshot.get("sources") or []))
                # Completion publishes an idle boundary. Retire this worker
                # before notifying clients so an immediate follow-up is valid.
                with lock:
                    if tasks.get(sidecar_id) is entry:
                        tasks.pop(sidecar_id, None)
                emit({"event": "btw_complete", "sidecar_id": sidecar_id,
                      "result": result})
                # The immutable discussion is the source, never an instruction
                # or permission. Existing registered lifecycle consumers may
                # classify/collect it while the main model keeps working.
                if review is None and cmd.get("publish_evidence") is None:
                    from .discussion_delivery import notify_discussion
                    notify_discussion(result, apm, (daemon_ctx or {}).get("session_store"),
                                      str(session.workspace_path), llm_provider, emit)
                if evq is not None:
                    evq.put({"event": "btw_completed", "sidecar_id": sidecar_id,
                             "usage": usage, "isolated": True})
            except Exception as exc:
                emit({"event": "btw_complete", "sidecar_id": sidecar_id,
                      "error": str(exc), "cancelled": cancel_event.is_set()})
            finally:
                with lock:
                    if tasks.get(sidecar_id) is entry:
                        tasks.pop(sidecar_id, None)

        thread = threading.Thread(
            target=run_btw_sidecar,
            name=f"gitgo-btw-{sidecar_id[:8]}",
            daemon=True,
        )
        entry["thread"] = thread
        with lock:
            tasks[sidecar_id] = entry
        # Acknowledge before starting so even an immediate provider/tool failure
        # cannot race ahead of DaemonClient's waiter registration.
        emit({"event": "command_result", "cmd": "task", "result": {
            "accepted": True, "sidecar_id": sidecar_id,
            "isolated": True, "read_only_tools": True,
        }})
        thread.start()
        return

    if action == "btw_adopt":
        try:
            from backend.core.loop.discussion_adoption import adopt_discussion
            process = apm.get(str(cmd.get("process_id") or "")) if apm else None
            if process is None:
                raise ValueError("BTW_ADOPTION_TARGET_UNAVAILABLE")
            result = adopt_discussion(process, (daemon_ctx or {}).get("storage") or apm.storage,
                sidecar_id=str(cmd.get("sidecar_id") or ""), discussion_ref=str(cmd.get("discussion_ref") or ""),
                expected_task_id=str(cmd.get("task_id") or ""), expected_contract_revision=cmd.get("expected_revision"),
                store=(daemon_ctx or {}).get("session_store"))
            if process.parent_id and result["status"] == "pending":
                from backend.core.loop.coordination import publish_coordination_event
                try:
                    publish_coordination_event(apm, process, kind="task_scope_revision",
                        summary="The user explicitly adopted a BTW requirement for this owned task; reconcile its parent plan and retain assigned obligations.",
                        details={"change_id": result["change"]["id"], "source_ref": result["change"]["source_ref"]},
                        requires_supervisor_action=True)
                    owner = apm.get(process.parent_id)
                    if owner is not None and (daemon_ctx or {}).get("session_store") is not None:
                        daemon_ctx["session_store"].save_process_checkpoint(owner)
                except Exception as exc:
                    result["notification_warning"] = str(exc)
            emit({"event": "command_result", "cmd": "task", "result": result})
            if evq is not None:
                evq.put({"event": "task_change_admitted", "process_id": process.process_id,
                    "task_id": process.active_task_id, **result})
                evq.put({"event": "progress_summary", "phase": "task_maintenance", "process_id": process.process_id,
                    "task_id": process.active_task_id, "message": "讨论采用请求已保存，等待主任务对齐目标、计划与验收条件。"})
            from backend.core.daemon.mechanism_control import resume_waiters
            resume_waiters(session, project, daemon_ctx)
        except (ValueError, KeyError, TypeError, OSError, RuntimeError) as exc:
            emit({"event": "command_result", "cmd": "task", "error": str(exc)})
        return

    if action == "btw_note":
        note = str(cmd.get("note") or "").strip()
        if not note:
            emit({"event": "command_result", "cmd": "task", "error": "note is required"})
            return
        from backend.core.history import HistoryManager
        HistoryManager.set_workspace(str(session.workspace_path))
        HistoryManager.add_operation(
            "user", "btw_note", "success",
            {"sidecar_id": str(cmd.get("sidecar_id") or ""), "note": note},
            correlation_id=str(cmd.get("sidecar_id") or uuid.uuid4()),
        )
        emit({"event": "command_result", "cmd": "task", "result": {
            "status": "saved", "model_visible": False,
            "sidecar_id": str(cmd.get("sidecar_id") or ""),
        }})
        return

    if action == "compact":
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        process_id = str(cmd.get("process_id") or "")
        process = apm.get(process_id) if process_id else None
        if process is None and not process_id:
            roots = [
                item for item in apm._processes.values()
                if item.parent_id is None and item.session is not None
            ]
            process = max(roots, key=lambda item: item.created_at or "") if roots else None
        if process is not None and process.status in {
            ProcessStatus.RUNNING, ProcessStatus.WAITING, ProcessStatus.AWAITING_USER,
        }:
            if cmd.get("decision_id") or cmd.get("choice"):
                emit({"event": "command_result", "cmd": "task",
                      "error": "PROCESS_BUSY: compaction approval must target a parked session"})
                return
            process.session.manual_compact_requested = True
            _save_session_checkpoint(daemon_ctx, process)
            if evq is not None:
                evq.put({
                    "event": "context_compaction_requested",
                    "process_id": process.process_id,
                    "session_id": process.session.session_id,
                    "trigger": "manual",
                })
            emit({"event": "command_result", "cmd": "task", "result": {
                "status": "queued",
                "process_id": process.process_id,
                "session_id": process.session.session_id,
                "applies_at": "next_safe_turn_boundary",
            }})
            return

        session_store = (daemon_ctx or {}).get("session_store")
        state = None
        if process is not None:
            state = session_store.load_process_state(process.process_id) if session_store else None
        elif session_store is not None:
            state = (
                session_store.load_process_state(process_id)
                if process_id else session_store.load_latest_root_process_state()
            )
        if not state:
            emit({"event": "command_result", "cmd": "task",
                  "error": f"PROCESS_NOT_FOUND:{process_id or 'latest-root'}"})
            return
        from backend.core.loop.session import AgentSession
        from backend.core.loop.manual_compaction import compact_parked_session
        restored_session = AgentSession.from_durable_state(dict(state.get("session") or {}))
        llm_provider = _refresh_runtime_llm(daemon_ctx, session.workspace_path)
        if llm_provider is None:
            cfg = _resolve_llm_config(str(session.workspace_path))
            if cfg:
                llm_provider = _runtime_llm_from_config(cfg)
        if llm_provider is None and not cmd.get("choice"):
            emit({"event": "command_result", "cmd": "task",
                  "error": "LLM not configured. Set env vars or configure in Dashboard."})
            return
        previous_epoch = restored_session.context_epoch
        durable_process_id = str((state.get("process") or {}).get("process_id") or process_id)
        result = compact_parked_session(
            restored_session, llm_provider, process_id=durable_process_id,
            task_id=str((state.get("task") or {}).get("task_id") or ""),
            decision_id=str(cmd.get("decision_id") or ""),
            choice=str(cmd.get("choice") or ""),
        )
        checkpoint_ref = session_store.save_restored_session_checkpoint(
            durable_process_id, restored_session, state,
        )
        apm._sessions[restored_session.session_id] = restored_session
        if process is not None:
            process.session = restored_session
            process.durable_revision = checkpoint_ref.revision
        if evq is not None:
            evq.put({
                "event": "context_compaction_completed" if result["status"] == "completed" else "context_compaction_failed",
                "process_id": durable_process_id,
                "session_id": restored_session.session_id,
                "trigger": "manual",
                "previous_epoch": previous_epoch,
                "context_epoch": restored_session.context_epoch,
                **result,
            })
        emit({"event": "command_result", "cmd": "task", "result": {
            "process_id": durable_process_id,
            "session_id": restored_session.session_id,
            **result,
        }})
        return

    if action == "fork":
        # 仅 fork Agent，不执行
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        role = cmd.get("role", "executor")
        max_steps = cmd.get("max_steps", 50)
        parent_id = cmd.get("parent_id")
        context_snapshot = cmd.get("context_snapshot")
        task_description = cmd.get("task_description", "")
        task_id = cmd.get("task_id", "")
        provider_id = cmd.get("provider_id", "")
        model_id = cmd.get("model_id", "")
        try:
            capability = _resolve_capability_command(cmd, default_actor="worker")
            ring = RingLevel.RING_0 if capability["actor_kind"] == "supervisor" else RingLevel.RING_3
            proc = apm.fork(
                parent_id=parent_id, role=role,
                tool_registry=capability["registry"], max_steps=max_steps,
                ring_level=ring, context_snapshot=context_snapshot,
                task_description=task_description, task_id=task_id,
                workspace_path=str(session.workspace_path),
                provider_id=provider_id, model_id=model_id,
                actor_kind=capability["actor_kind"],
                capability_profile_id=capability["profile_id"],
                capability_lease=capability["lease"],
                task_kind=capability["task_kind"],
                required_test_ids=capability["required_test_ids"],
                runtime_preferences=dict(cmd.get("runtime_preferences") or {}),
            )
            emit({"event": "command_result", "cmd": "task",
                  "result": {"process_id": proc.process_id, "role": role,
                             "ring_level": ring.value}})
        except ValueError as e:
            emit({"event": "command_result", "cmd": "task",
                  "error": str(e)})
        return

    if action == "status":
        # 查询所有 Agent 进程状态
        processes = {}
        if apm is not None:
            for pid, proc in apm._processes.items():
                processes[pid] = _process_status_payload(proc)
        # v0.45: include recent_tool_executed from history for v4 dashboard
        from backend.core.history import HistoryManager
        entries = HistoryManager.load()
        recent_tools = []
        for e in entries:
            if e.operation == "tool_executed" and e.project_name == project.name:
                d = e.detail
                recent_tools.append({
                    "timestamp": e.timestamp,
                    "process_id": d.get("process_id", ""),
                    "tool_name": d.get("tool_name", ""),
                    "allowed": d.get("allowed", False),
                    "duration_ms": d.get("duration_ms", 0),
                    "role": d.get("role", ""),
                    "blocked_reason": d.get("blocked_reason", ""),
                    "diff": d.get("diff", ""),
                })
        recent_tools = recent_tools[-20:]
        emit({"event": "command_result", "cmd": "task",
              "result": {"daemon_online": True,
                         "processes": processes,
                         "recent_tool_executed": recent_tools,
                         "providers": []}})
        return

    if action == "kill":
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        process_id = cmd.get("process_id", "")
        cancel_result = apm.kill(
            process_id,
            reason=str(cmd.get("reason") or "user_cancelled"),
            wait_timeout=max(0.0, min(float(cmd.get("wait_timeout", 0) or 0), 30.0)),
        )
        persisted_parked = set(cancel_result.get("cancelled_parked", [])) if getattr(apm, "session_store", None) else set()
        for cancelled_id in cancel_result.get("process_ids", []):
            if cancelled_id in persisted_parked:
                continue
            cancelled_process = apm.get(cancelled_id)
            if cancelled_process is not None:
                _save_session_checkpoint(daemon_ctx, cancelled_process)
        emit({"event": "command_result", "cmd": "task",
              "result": {"process_id": process_id, **cancel_result}})
        return

    if action == "instruct":
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        process_id = cmd.get("process_id", "")
        instruction = cmd.get("instruction", "")
        process = apm.get(process_id)
        if process is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": f"Process not found: {process_id}"})
            return
        if process.status not in (ProcessStatus.RUNNING, ProcessStatus.WAITING, ProcessStatus.AWAITING_USER):
            emit({"event": "command_result", "cmd": "task",
                  "error": f"PROCESS_NOT_RUNNING:{process.status.value}"})
            return
        message, source_event, change = None, None, None
        store = (daemon_ctx or {}).get("session_store") or getattr(apm, "session_store", None)
        try:
            from backend.core.loop.mechanism_lifecycle import fence
            from backend.core.loop.task_contract import get_task_contract
            from backend.core.loop.task_maintenance import add_change
            from backend.core.loop.mechanism_catalog import digest
            with fence(process), process.session._mechanism_lock, process._context_lock, process.mailbox.admission():
                try:
                    message = process.mailbox.enqueue_instruction(instruction)
                    if store is not None:
                        from backend.core.loop.mechanism_lifecycle import next_authority_sequence
                        source_event = {"event": "task_user_instruction_received", "task_id": process.active_task_id,
                            "process_id": process.process_id, "source_ref": "user:" + digest(str(instruction)), "content": str(instruction),
                            "authority_sequence": next_authority_sequence(process.session)}
                        process.session.host_ledger.append(source_event)
                        change = add_change(process, str(instruction), identifier="feedback-" + message.message_id,
                            source_ref=source_event["source_ref"], expected_task_id=process.active_task_id,
                            expected_contract_revision=get_task_contract(process).get("revision", 0), store=store, user_adopted=False)
                except (ValueError, RuntimeError, OSError) as exc:
                    if not isinstance(exc, StorageCommitUnknown):
                        if message is not None:
                            process.mailbox.retract_uncommitted(message.message_id)
                        if source_event is not None:
                            process.session.host_ledger.remove(source_event)
                    raise
        except (ValueError, RuntimeError, OSError) as exc:
            emit({"event": "command_result", "cmd": "task",
                  "error": str(exc)})
            return
        apm.notify_state_changed(process_id)
        emit({"event": "command_result", "cmd": "task",
              "result": {
                  "status": "accepted",
                  "process_id": process_id,
                  "task_id": process.active_task_id,
                  "instruction": message.to_dict(),
                  "change": change, "persistence": "checkpoint" if store is not None else "memory_only",
              }})
        if change is not None:
            from backend.core.daemon.mechanism_control import resume_waiters
            resume_waiters(session, project, daemon_ctx)
        return

    if action == "discard":
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        process_id = str(cmd.get("process_id", ""))
        process = apm.get(process_id)
        if process is None or not isinstance(process.recovery, dict):
            emit({"event": "command_result", "cmd": "task",
                  "error": f"RECOVERY_PROCESS_NOT_FOUND:{process_id}"})
            return
        reason = str(cmd.get("reason") or "user_discarded_recovery").strip()
        from backend.core.loop.outcome import OutcomeStatus, TaskOutcome
        discarded = []
        for target in reversed(apm._cancellation_closure(process_id)):
            if getattr(target, "worktree", {}).get("path"):
                try:
                    apm.dispose_process_worktree(target, keep_ref=False)
                except Exception as exc:
                    target.recovery = {
                        **dict(target.recovery or {}),
                        "worktree_cleanup_error": str(exc),
                    }
            if target.status.value in {
                "completed", "failed", "cancelled", "timed_out", "killed", "orphaned",
            }:
                continue
            transition(target, ProcessStatus.CANCELLED)
            target.recovery = {
                **dict(target.recovery or {}),
                "state": "discarded",
                "discard_reason": reason,
            }
            if target.mailbox is not None:
                target.mailbox.close(reason)
            target.result = TaskOutcome(
                task_id=target.active_task_id or target.process_id,
                process_id=target.process_id,
                status=OutcomeStatus.CANCELLED,
                process_status=target.status.value,
                response="Recovery candidate discarded by explicit user action.",
                steps_used=target.steps_used,
                steps_remaining=max(0, target.max_steps - target.steps_used),
                session_tokens=target.session.estimate_tokens(),
                llm_used=target.steps_used > 0,
                tool_calls_executed=len(target.tool_receipts),
                metadata={"recovery_discarded": True, "reason": reason},
            ).to_dict()
            _save_session_checkpoint(daemon_ctx, target)
            discarded.append(target.process_id)
        available = (daemon_ctx or {}).get("recovery_available", [])
        daemon_ctx["recovery_available"] = [
            item for item in available if item not in discarded
        ]
        candidates = (daemon_ctx or {}).get("recovery_candidates", [])
        daemon_ctx["recovery_candidates"] = [
            item for item in candidates if item.get("process_id") not in discarded
        ]
        if evq is not None:
            evq.put({
                "event": "session_recovery_discarded",
                "process_id": process_id,
                "process_ids": discarded,
                "reason": reason,
            })
        emit({"event": "command_result", "cmd": "task",
              "result": {"status": "discarded", "process_id": process_id,
                         "process_ids": discarded}})
        return

    if action == "resume":
        if apm is None or evq is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager or event queue not available"})
            return
        process_id = str(cmd.get("process_id", ""))
        process = apm.get(process_id)
        if process is None or not isinstance(process.recovery, dict):
            emit({"event": "command_result", "cmd": "task",
                  "error": f"RECOVERY_PROCESS_NOT_FOUND:{process_id}"})
            return
        if process.status not in {
            ProcessStatus.RESUME_AVAILABLE,
            ProcessStatus.RECOVERY_REVIEW_REQUIRED,
        }:
            emit({"event": "command_result", "cmd": "task",
                  "error": f"PROCESS_NOT_RECOVERABLE:{process.status.value}"})
            return
        unresolved_upstream = [
            dependency_id for dependency_id in process.depends_on
            if (
                apm.get(dependency_id) is None
                or apm.get(dependency_id).status != ProcessStatus.COMPLETED
            )
        ]
        if unresolved_upstream:
            emit({"event": "command_result", "cmd": "task",
                  "error": "RECOVERY_UPSTREAM_NOT_COMPLETED:"
                           + ",".join(unresolved_upstream)})
            return
        manually_verified = bool(cmd.get("manually_verified", False))
        verification_note = str(cmd.get("verification_note") or "").strip()
        requires_verification = bool(
            process.recovery.get("requires_manual_verification", False)
        )
        if process.recovery.get("resume_forbidden", False):
            reason_codes = [
                str(item.get("code") or "UNKNOWN")
                for item in (process.recovery.get("reasons") or [])
            ]
            emit({"event": "command_result", "cmd": "task",
                  "error": "RECOVERY_RESUME_FORBIDDEN:"
                           + ",".join(reason_codes)})
            return
        if requires_verification and not manually_verified:
            evq.put({
                "event": "session_recovery_blocked",
                "process_id": process_id,
                "reason": "manual_verification_required",
                "recovery": dict(process.recovery),
            })
            emit({"event": "command_result", "cmd": "task",
                  "error": "RECOVERY_MANUAL_VERIFICATION_REQUIRED"})
            return
        if manually_verified and not verification_note:
            emit({"event": "command_result", "cmd": "task",
                  "error": "verification_note is required for verified recovery"})
            return

        from backend.core.loop.recovery import recovery_instruction
        previous_status = process.status
        sealed_calls = process.session.seal_dangling_tool_calls(
            recovery_code="RECOVERY_RESULT_UNAVAILABLE",
        )
        process.capability_lease = None
        process.dynamic_tools.clear()
        process.mailbox.reopen_for_recovery()
        if process.task_budget is not None:
            process.task_budget.resume_from_user()
        process.result = None
        transition(process, ProcessStatus.RECOVERING)
        process.recovery = {
            **dict(process.recovery),
            "state": "recovering",
            "manually_verified": manually_verified,
            "verification_note": verification_note,
            "sealed_tool_call_ids": sealed_calls,
        }
        process.session.append_host_steering(
            recovery_instruction(
                process, verification_note, verified=manually_verified,
            ),
            steering_type="daemon_recovery",
            version=str(process.recovery.get("checkpoint_at") or ""),
        )
        store = (daemon_ctx or {}).get("session_store")
        try:
            if store is not None:
                store.save_process_checkpoint(process)
                store.append_event(process_id, "recovery_resume_claimed", {
                    "manually_verified": manually_verified,
                    "verification_note": verification_note,
                    "sealed_tool_call_ids": sealed_calls,
                })
        except Exception as exc:
            process.status = previous_status
            emit({"event": "command_result", "cmd": "task",
                  "error": f"RECOVERY_CHECKPOINT_FAILED:{exc}"})
            return
        transition(process, ProcessStatus.RUNNING)
        process.session.host_ledger.append({
            "event": "recovery_resume_claimed", "process_id": process.process_id,
            "task_id": process.active_task_id, "created_at": datetime.now().isoformat(),
        })
        cmd = {
            **cmd,
            "action": "chat",
            "task_id": process.active_task_id,
            "task_kind": process.task_kind,
            "actor_kind": process.actor_kind,
            "capability_profile_id": process.capability_profile_id,
            "role": process.role,
            "max_steps": process.max_steps,
            "task_description": process.task_description,
            "instruction": "",
        }
        action = "chat"
        available = (daemon_ctx or {}).get("recovery_available", [])
        daemon_ctx["recovery_available"] = [
            item for item in available if item != process_id
        ]
        candidates = (daemon_ctx or {}).get("recovery_candidates", [])
        daemon_ctx["recovery_candidates"] = [
            item for item in candidates if item.get("process_id") != process_id
        ]
        evq.put({
            "event": "session_recovery_resumed",
            "task_id": process.active_task_id,
            "process_id": process_id,
            "manually_verified": manually_verified,
            "sealed_tool_call_ids": sealed_calls,
        })

    if action == "decision":
        if apm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager not available"})
            return
        process_id = str(cmd.get("process_id", ""))
        process = apm.get(process_id)
        if process is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": f"Process not found: {process_id}"})
            return
        pending = process.pending_decision
        if process.status != ProcessStatus.AWAITING_USER or not isinstance(pending, dict):
            emit({"event": "command_result", "cmd": "task",
                  "error": f"PROCESS_NOT_AWAITING_USER:{process.status.value}"})
            return
        decision_id = str(cmd.get("decision_id", ""))
        if not decision_id or decision_id != str(pending.get("decision_id", "")):
            emit({"event": "command_result", "cmd": "task",
                  "error": "DECISION_ID_MISMATCH"})
            return
        answer = str(cmd.get("instruction", "")).strip()
        if not answer:
            emit({"event": "command_result", "cmd": "task",
                  "error": "decision instruction is required"})
            return
        round_answers = None
        if pending.get("questions"):
            from backend.core.loop.decision_support import validate_round_answer
            try:
                round_answers = validate_round_answer(pending, answer)
            except (ValueError, TypeError, KeyError) as exc:
                emit({"event": "command_result", "cmd": "task",
                      "error": f"DECISION_ROUND_INVALID:{exc}"})
                return
        import copy
        decision_before = {
            "preferences": copy.deepcopy(process.runtime_preferences),
            "batch": copy.deepcopy(process.pending_tool_batch),
            "result": process.result,
            "ledger_length": len(process.session.host_ledger),
            "force_compact": process.session.force_compact_requested,
            "context_abort": process.session.context_abort_requested,
        }
        options = list(pending.get("options") or [])
        selected_index = None
        selected_option = None
        if pending.get("kind") in {"permission", "manual_execution", "execution_policy"}:
            # A qualified reply is not an unconditional authorization. Preserve
            # the legacy number-only form, but never ignore trailing text.
            for index, option in enumerate(options):
                choice = f"Choose option {index + 1}"
                if answer in {choice, f"{choice}: {option.get('label', '')}"}:
                    selected_index, selected_option = index, dict(option)
                    break
            if selected_option is None:
                emit({"event": "command_result", "cmd": "task",
                      "error": ("PERMISSION_DECISION_SELECTION_REQUIRED" if pending["kind"] == "permission"
                                else "DECISION_SELECTION_INVALID")})
                return
        elif answer.startswith("Choose option "):
            selection_text = answer.removeprefix("Choose option ").split(":", 1)[0].strip()
            if selection_text.isdigit():
                candidate_index = int(selection_text) - 1
                if 0 <= candidate_index < len(options):
                    selected_index = candidate_index
                    selected_option = dict(options[candidate_index])
        if pending.get("kind") == "context_force_compaction":
            if selected_option is None:
                emit({"event": "command_result", "cmd": "task",
                      "error": "DECISION_SELECTION_INVALID"})
                return
            selected_action = str(selected_option.get("action", ""))
            if selected_action == "force_compact":
                process.session.force_compact_requested = True
            elif selected_action == "stop":
                process.session.context_abort_requested = True
            else:
                emit({"event": "command_result", "cmd": "task",
                      "error": "DECISION_ACTION_INVALID"})
                return
        approval_grant = None
        if process.parent_id and not apm.has_continuation(process.process_id):
            emit({"event": "command_result", "cmd": "task", "error": "CHILD_CONTINUATION_UNAVAILABLE"})
            return
        if pending.get("kind") == "manual_execution":
            from backend.core.loop.mechanisms import approve_unit
            try:
                approve_unit(process, pending, str((selected_option or {}).get("action") or ""))
            except ValueError as exc:
                emit({"event": "command_result", "cmd": "task", "error": str(exc)})
                return
        if pending.get("kind") == "permission":
            selected_action = str(selected_option.get("action", ""))
            from backend.core.loop.permission_broker import (
                finish_grant_checkpoint, grant_from_decision, permission_decision_is_current,
            )
            batch = process.pending_tool_batch
            if (not permission_decision_is_current(process, pending)
                    or (isinstance(batch, dict) and batch.get("decision_id") != decision_id)):
                emit({"event": "command_result", "cmd": "task", "error": "PERMISSION_DECISION_MISMATCH"})
                return
            approval_grant = grant_from_decision(process, pending, selected_action, checkpoint=True)
            if selected_action in {"allow_once", "allow_task"} and approval_grant is None:
                # No successful reply, ledger entry or resume without a grant.
                # Keep the original card actionable so the user can refuse it.
                emit({"event": "command_result", "cmd": "task",
                      "error": "PERMISSION_APPROVAL_UNAVAILABLE",
                      "message": "This approval is no longer valid. Deny the request and ask for a new one."})
                return
            if isinstance(batch, dict):
                batch["decision_action"] = selected_action
        policy_proposal = None
        if pending.get("kind") == "execution_policy":
            action_choice = (selected_option or {}).get("action")
            if action_choice not in {"apply", "cancel"} or pending.get("display_template") != "task_execution_policy":
                emit({"event": "command_result", "cmd": "task", "error": "TASK_EXECUTION_POLICY_SELECTION_REQUIRED"})
                return
            if action_choice == "apply":
                policy_proposal = pending["display_context"]
        if pending.get("kind") == "completion_exception":
            if selected_option is None:
                emit({"event": "command_result", "cmd": "task",
                      "error": "COMPLETION_DECISION_SELECTION_REQUIRED"})
                return
            selected_action = str(selected_option.get("action", ""))
            from backend.core.loop.completion_control import validate_decision
            try:
                validate_decision(process, pending, selected_action)
            except ValueError as exc:
                emit({"event": "command_result", "cmd": "task", "error": str(exc)})
                return
            if selected_action == "accept_partial":
                process.runtime_preferences["completion_exception"] = {
                    "contract_digest": pending["contract_digest"],
                    "decision_id": decision_id,
                    "gate_ids": list(pending.get("completion_gate_ids") or []),
                    "accepted_at": datetime.now().isoformat(),
                    "answer": answer,
                }
            elif selected_action not in {"continue", "amend_scope", "stop"}:
                emit({"event": "command_result", "cmd": "task",
                      "error": "COMPLETION_DECISION_ACTION_INVALID"})
                return
        process.session.host_ledger.append({
            "event": "user_decision_received",
            "authority_sequence": __import__('backend.core.loop.mechanism_lifecycle', fromlist=['next_authority_sequence']).next_authority_sequence(process.session),
            "created_at": datetime.now().isoformat(),
            "process_id": process.process_id,
            "decision_id": decision_id,
            "answer": answer,
            **({"answers": round_answers} if round_answers is not None else {}),
            "kind": str(pending.get("kind") or "choice"),
            "state_topic": str(pending.get("state_topic") or ""),
            "selected_index": selected_index,
            "selected_label": str((selected_option or {}).get("label") or ""),
            "selected_action": str((selected_option or {}).get("action") or ""),
            "approval_grant_id": str((approval_grant or {}).get("grant_id") or ""),
            "task_id": process.active_task_id,
        })
        process.pending_decision = None
        process.result = None
        if pending.get("kind") == "completion_exception" and selected_action in {"accept_partial", "stop", "amend_scope"}:
            process.runtime_preferences["completion_control_action"] = {
                "action": selected_action, "request": dict(pending),
            }
        if pending.get("kind") == "completion_exception" and selected_action == "continue":
            process.runtime_preferences.pop("completion_gate_fingerprint", None)
            process.runtime_preferences.pop("completion_gate_repeats", None)
        transition(process, ProcessStatus.RUNNING)
        # Admission of a decision means its answer/grant is durable before a
        # resumed effect or an admitted acknowledgement can reach the UI.
        store = (daemon_ctx or {}).get("session_store")
        try:
            if policy_proposal is not None:
                from backend.core.loop.task_execution_policy import activate
                activate(process, policy_proposal["task_id"], policy_proposal["parameters"],
                    policy_proposal["revision"], store, decision_id=decision_id)
            elif store is not None:
                store.save_process_checkpoint(process)
        except StorageCommitUnknown:
            from backend.core.loop.lifecycle import block_uncertain_checkpoint
            block_uncertain_checkpoint(process)
            emit({"event": "command_result", "cmd": "task",
                  "error": "DECISION_COMMIT_UNKNOWN", "details": {
                      "decision_id": decision_id, "automatic_replay_suppressed": True}})
            return
        except Exception as exc:
            process.status = ProcessStatus.AWAITING_USER  # Uncommitted prepare rollback.
            process.pending_decision = pending
            process.result = decision_before["result"]
            process.runtime_preferences = decision_before["preferences"]
            process.pending_tool_batch = decision_before["batch"]
            if approval_grant is not None:
                finish_grant_checkpoint(process, approval_grant, committed=False)
            del process.session.host_ledger[decision_before["ledger_length"]:]
            process.session.force_compact_requested = decision_before["force_compact"]
            process.session.context_abort_requested = decision_before["context_abort"]
            emit({"event": "command_result", "cmd": "task", "error": f"DECISION_CHECKPOINT_FAILED:{exc}"})
            return
        if approval_grant is not None:
            finish_grant_checkpoint(process, approval_grant, committed=True)
        if (pending.get("permission_request") or {}).get("lesson_checker_change"):
            if process.task_budget is not None:process.task_budget.resume_from_user()
            from backend.core.knowledge.checker import apply_decision
            from backend.core.storage import get_storage
            try:
                configured=apply_decision(process,pending,selected_action,
                    getattr(process,"runtime_storage",None) or get_storage(str(session.workspace_path)))
                process.session.host_ledger.append({"event":"lesson_checker_configured",
                    "decision_id":decision_id,"task_id":process.active_task_id,
                    "configured":configured.get("configured",False),"result":configured})
                transition(process,ProcessStatus.COMPLETED)
                process.result={"response":"检查器配置已更新。" if configured.get("configured") else "未启用或修改检查器。",
                                "lesson_checker":configured}
                # Configuration has committed. A projection/checkpoint error
                # must not turn it into an uncommitted retry.
                try:
                    if store is not None:store.save_process_checkpoint(process)
                    apm.notify_state_changed(process.process_id)
                except Exception as observer_error:
                    process.result["warning"]={"code":"CHECKER_CONFIGURATION_PROJECTION_UNAVAILABLE",
                        "effect_state":"committed" if configured.get("configured") else "not_committed",
                        "error_type":type(observer_error).__name__}
                emit({"event":"command_result","cmd":"task","result":{
                    "status":"completed","process_id":process.process_id,"task_id":process.active_task_id,
                    **process.result}})
            except Exception as exc:
                # The user reply stays durable. Configuration CAS failure is
                # not a permission to reuse this decision for a new definition.
                process.session.host_ledger.append({"event":"lesson_checker_configuration_failed",
                    "decision_id":decision_id,"error_type":type(exc).__name__})
                transition(process,ProcessStatus.FAILED)
                if store is not None:store.save_process_checkpoint(process)
                emit({"event":"command_result","cmd":"task","error":str(exc)})
            return
        if process.task_budget is not None:
            process.task_budget.resume_from_user()
        resume_original_calls = bool(process.pending_tool_batch and (
            pending.get("kind") in {"permission", "manual_execution", "runtime_checkpoint"}
            or process.pending_tool_batch.get('semantic_boundary')))
        instruction = _decision_instruction(
            pending, answer, selected_option, resume_original_calls=resume_original_calls)
        if process.parent_id:
            apm.resume_child(process.process_id, instruction)
            emit({"event": "command_result", "cmd": "task", "result": {
                "status": "running", "process_id": process.process_id, "task_id": process.active_task_id}})
            if evq is not None:
                evq.put({"event": "decision_resumed", "process_id": process.process_id,
                         "task_id": process.active_task_id, "decision_id": decision_id})
            return
        cmd = {
            **cmd,
            "action": "chat",
            # The validated pending decision owns the resume identity, including
            # when the answer arrived through A's view or an older frontend.
            "session_id": process.session.session_id,
            "conversation_process_id": process.process_id,
            "task_id": process.active_task_id,
            "task_kind": process.task_kind,
            "actor_kind": process.actor_kind,
            "capability_profile_id": process.capability_profile_id,
            "max_steps": process.max_steps,
            "instruction": instruction,
        }
        action = "chat"
        if evq is not None:
            evq.put({
                "event": "decision_resumed",
                "task_id": process.active_task_id,
                "process_id": process.process_id,
                "decision_id": decision_id,
            })

    if action == "chat":
        # ── chat: 完整 Agent 编排 ──
        if apm is None or dispatcher is None or evq is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "AgentProcessManager, ToolDispatcher, or event queue not available"})
            return

        instruction = cmd.get("instruction", "")
        role = cmd.get("role", "supervisor")
        max_steps = cmd.get("max_steps", 50)
        context_snapshot = cmd.get("context_snapshot")
        provider_id = cmd.get("provider_id", "")
        model_id = cmd.get("model_id", "")
        task_description = cmd.get("task_description", instruction[:200] if instruction else "")
        task_id = cmd.get("task_id", "") or str(uuid.uuid4())
        requested_process_id = cmd.get("process_id", "")
        process = None
        direct_followup = None
        boundary_compaction_failure = None
        continuation_id = str(requested_process_id or cmd.get("conversation_process_id") or "")
        if not continuation_id and cmd.get("session_id"):
            from backend.core.loop.conversation_continuation import require_root_session_for_implicit_continuation
            try:
                require_root_session_for_implicit_continuation(
                    apm, (daemon_ctx or {}).get("session_store"), str(cmd["session_id"]))
            except (ValueError, StorageReferenceMissing) as exc:
                emit({"event": "command_result", "cmd": "task",
                      "error": str(exc), "code": str(exc).split(":", 1)[0]})
                return
        if continuation_id:
            from backend.core.loop.conversation_continuation import resolve_conversation_process
            try:
                process = resolve_conversation_process(
                    apm, (daemon_ctx or {}).get("session_store"), session.workspace_path,
                    continuation_id, str(cmd.get("session_id") or ""),
                )
            except (ValueError, StorageReferenceMissing) as exc:
                emit({"event": "command_result", "cmd": "task",
                      "error": str(exc), "code": str(exc).split(":", 1)[0]})
                return
        if (process is not None and process.parent_id and process.actor_kind != "supervisor"
                and process.status.value in {"completed", "failed", "cancelled", "timed_out", "killed"}):
            # The direct UI continuation creates a new user task/budget. It must
            # not bypass the owner's unfinished contract or budget by reusing B's
            # session. The supervisor's delegate_task path handles remaining work.
            from backend.core.loop.continuation_contract import require_direct_followup
            try:
                direct_followup = require_direct_followup(process, apm,
                    store=(daemon_ctx or {}).get("session_store"), workspace=session.workspace_path,
                    adopted_change=bool(cmd.get("adopted_change_origin")))
            except ValueError as exc:
                emit({"event": "command_result", "cmd": "task", "error": str(exc),
                      "code": getattr(exc, "code", "CONTINUATION_REJECTED"),
                      "next_actions": getattr(exc, "next_actions", []),
                      "owner_process_id": process.parent_id})
                return
        if cmd.get("fresh_task_budget") and process is not None and not cmd.get("adopted_change_origin"):
            # A new user turn is adaptive, as for A: observation starts without
            # an invented mutation requirement; committed effects promote it.
            cmd = {**cmd, "parent_id": process.parent_id,
                   "actor_kind": process.actor_kind, "role": process.role,
                   "capability_profile_id": process.capability_profile_id,
                   "task_kind": "answer",
                   "runtime_preferences": {**dict(cmd.get("runtime_preferences") or {}),
                       "user_direct_continuation": True,
                       "predecessor_process_id": process.process_id}}
        context_snapshot = _normalize_context_signals(context_snapshot)

        if cmd.get("manual_delegation"):
            active_roots = [p for p in apm.list_processes()
                            if p.actor_kind == "supervisor" and p.status in (
                                ProcessStatus.RUNNING, ProcessStatus.WAITING,
                                ProcessStatus.AWAITING_USER,
                            )]
            if active_roots:
                from backend.core.errors import error_payload
                emit({"event": "command_result", "cmd": "task",
                      **error_payload("SUPERVISOR_BUSY")})
                return

        # Resolve LLM config
        llm = _refresh_runtime_llm(daemon_ctx, session.workspace_path)
        if llm is None:
            cfg = _resolve_llm_config(str(session.workspace_path))
            if cfg:
                llm = _runtime_llm_from_config(cfg)
        if llm is None:
            emit({"event": "command_result", "cmd": "task",
                  "error": "LLM not configured. Set env vars or configure in Dashboard."})
            return
        # The task loop and the workspace watcher share one daemon.  Provider
        # resolution used to remain local to this task admission, leaving
        # event-driven background work (notably automatic lesson harvest)
        # permanently unable to run in the native Dashboard path.  Publish the
        # resolved client at this safe boundary. Subsequent task admissions
        # revalidate its configuration without restarting the project daemon.
        if daemon_ctx is not None:
            daemon_ctx["llm"] = llm

        # Resumable boundaries belong to the existing task, not to a new
        # admission.  Start from the process-owned snapshot so its compiled
        # routing/capability contract survives permission and question cards.
        # Fresh governance signals are merged below at the same safe boundary.
        context_snapshot = _resume_context_snapshot(
            process, context_snapshot, canonical_user_turn=canonical_user_turn,
        )
        # ``_resume_context_snapshot`` may replace the command snapshot with a
        # process-owned durable snapshot. Normalize *after* that replacement;
        # doing it only before resume leaves restored dictionaries in the live
        # SignalBus and crashes on attribute access.
        context_snapshot = _normalize_context_signals(context_snapshot)

        # Build the canonical structured governance context for the first turn.
        if context_snapshot is None:
            try:
                from backend.core.loop.context_builder import (
                    build_governance_context, build_policy_source_snapshot,
                )
                from backend.core.policy import PolicyEngine
                policy_results = PolicyEngine.from_project(
                    project.name, Path(session.workspace_path),
                ).run(
                    session, project,
                    task_kind=str(cmd.get("task_kind") or "answer"),
                )
                context_snapshot = build_governance_context(
                    project.name, str(session.workspace_path),
                    current_policy_results=policy_results,
                    source_snapshot=build_policy_source_snapshot(session),
                )
                daemon_ctx["governance_context"] = context_snapshot
                daemon_ctx["governance_signals"] = context_snapshot["signals"]
            except Exception as exc:
                emit({
                    "event": "command_result", "cmd": "task",
                    "error": f"GOVERNANCE_CONTEXT_BUILD_FAILED:{exc}",
                })
                return

        # Root admission records only transport facts. Semantic requirements
        # are proposed by A through declare_task_contract; the Host deliberately
        # does not classify natural-language wording here.
        existing_contract = dict((context_snapshot or {}).get("task_contract") or {})
        if canonical_user_turn:
            context_snapshot = {
                **(context_snapshot or {}),
                "task_contract": {
                    # Semantic contract fields are task-local.  A reused session,
                    # manual compaction, or a governance refresh may carry the
                    # previous turn's compiled contract in the context snapshot;
                    # copying it here lets a new task start with stale execution
                    # mode and tool authority.  Preserve only the schema version,
                    # then let A declare this turn's facts again.
                    "schema_version": int(existing_contract.get("schema_version", 1) or 1),
                    "task_description": task_description,
                    "task_kind": str(cmd.get("task_kind") or "supervisor"),
                    "capability_profile_id": str(
                        cmd.get("capability_profile_id") or "supervisor.control"
                    ),
                    "required_test_ids": list(cmd.get("required_test_ids") or []),
                },
            }
        else:
            # Permission answers, user-decision resumes and safe-boundary
            # instructions continue the *same* task.  Re-admitting them as a
            # fresh public turn used to erase execution_mode and the scoped
            # capability contract immediately before the suspended tool call
            # was replayed.  The resulting provider surface contained only the
            # pre-contract tools, so an approved call failed with TOOL_NOT_FOUND.
            # Governance data may refresh below, but task-local routing facts
            # must remain byte-for-byte stable across a resumable boundary.
            context_snapshot = {
                **(context_snapshot or {}),
                "task_contract": existing_contract,
            }

        if cmd.get("manual_delegation"):
            context_snapshot["task_contract"].update({
                "execution_mode": "delegate", "delegation_required": True,
                "minimum_delegated_outcomes": 1,
                "host_requirements": {
                    "manual_B_creation": True,
                    "excluded_process_ids": [p.process_id for p in apm.list_processes()],
                },
            })

        # Inject daemon's latest governance signals into context
        fresh = daemon_ctx.get("governance_context") or {}
        gov_signals = fresh.get("signals", daemon_ctx.get("governance_signals"))
        if gov_signals is not None:
            from backend.core.loop.governance_projection import GovernanceProjection
            context_snapshot = GovernanceProjection.compose({
                **(context_snapshot or {}), "project_name": project.name,
                "workspace_path": str(session.workspace_path),
            }, [*gov_signals, *(fresh.get("evidence_candidates") or [])], base_brief=str(fresh.get(
                "base_brief", (context_snapshot or {}).get("base_brief", ""),
            )))

        # Publish mutable latest refs plus immutable pinned digests.  Admission
        # keeps only the role-relevant eager summary in the prompt; the rest is
        # available through context_open/context_search.
        try:
            from backend.core.loop.context_policy import context_admission_policy
            from backend.core.loop.context_store import seed_context_objects
            context_snapshot = seed_context_objects(
                str(session.workspace_path), context_snapshot or {},
            )
            context_snapshot["context_policy"] = context_admission_policy(
                str(cmd.get("actor_kind") or "supervisor"),
                str(cmd.get("task_kind") or "supervisor"),
            )
        except (OSError, ValueError) as exc:
            emit({
                "event": "command_result", "cmd": "task",
                "error": f"CONTEXT_OBJECT_SEED_FAILED:{exc}",
            })
            return

        # ``multi_agent`` is an intent hint, not permission to enter the old
        # in-memory SlotScheduler. The production A process owns decomposition,
        # durable DAG admission and worktree lifecycle through its structural
        # tools, so there is exactly one scheduler/control-plane truth.
        if cmd.get("multi_agent", False):
            emit({
                "event": "multi_agent_routed_to_supervisor",
                "task_id": task_id,
                "target_files": list(cmd.get("target_files", []) or []),
            })

        # Find or fork agent
        reuse_session = None
        predecessor_process = None
        if process is not None and process.status not in (
            ProcessStatus.RUNNING, ProcessStatus.WAITING,
        ):
            if cmd.get("action") == "continue_mechanism":
                emit({"event": "command_result", "cmd": "task", "error": "MECHANISM_CONTINUATION_NOT_RUNNABLE"})
                return
            # 4A: a terminal task never reopens its execution lease. A new
            # process may continue the same durable conversation session.
            reuse_session = process.session
            predecessor_process = process
            process = None
        if process is None and reuse_session is None and cmd.get("session_id"):
            requested_session_id = str(cmd.get("session_id") or "")
            reuse_session = apm.get_session(requested_session_id)
            if reuse_session is None:
                session_store = (daemon_ctx or {}).get("session_store")
                durable_process_id = str(cmd.get("conversation_process_id") or "")
                durable_state = (
                    session_store.load_process_state(durable_process_id)
                    if session_store is not None and durable_process_id else None
                )
                if durable_state:
                    from backend.core.loop.session import AgentSession
                    candidate = AgentSession.from_durable_state(
                        dict(durable_state.get("session") or {})
                    )
                    if candidate.session_id == requested_session_id:
                        reuse_session = candidate
                        apm._sessions[candidate.session_id] = candidate
        transferred_maintenance = None
        if cmd.get("adopted_change_origin"):
            origin = cmd["adopted_change_origin"]
            source = apm.get(str(origin.get("process_id") or ""))
            from backend.core.loop.task_maintenance import state_for, KEY as MAINTENANCE_KEY
            from copy import deepcopy
            source_state = state_for(source) if source is not None else {}
            change = source_state.get("changes", {}).get(origin.get("change_id"))
            if (predecessor_process is not source or not change or change["status"] != "pending"
                    or origin.get("task_id") != source.active_task_id or task_id != source.active_task_id):
                emit({"event": "command_result", "cmd": "task", "error": "BTW_ADOPTION_CONTINUATION_CHANGED"})
                return
            transferred_maintenance = deepcopy(source_state)
            transferred_maintenance.update(task_id=task_id, process_id="")
            for item in transferred_maintenance["changes"].values():
                if item["status"] == "pending":
                    item["continued_from_task_id"] = item["target_task_id"]
                    item["target_task_id"] = task_id
            context_snapshot[MAINTENANCE_KEY] = transferred_maintenance
            source_context = source.read_context_snapshot()[0]
            for key in ("task_contract", "engineering_workflow", "alignment_runtime"):
                if key in source_context:
                    context_snapshot[key] = deepcopy(source_context[key])
            task_description = source.task_description
        adopted_root_continuation = (transferred_maintenance is not None and predecessor_process.parent_id is None
                                     and predecessor_process.actor_kind == 'supervisor')
        if adopted_root_continuation and (daemon_ctx or {}).get('session_store') is None:
            emit({'event': 'command_result', 'cmd': 'task', 'error': 'BTW_ADOPTION_CHECKPOINT_UNAVAILABLE'})
            return
        if process is None:
            # Fork new agent
            try:
                capability = _resolve_capability_command(cmd, default_actor="supervisor")
                if predecessor_process is not None and cmd.get("fresh_task_budget") and predecessor_process.actor_kind != "supervisor":
                    from backend.core.loop.conversation_continuation import bounded_continuation_tools
                    capability["registry"] = ToolRegistry(bounded_continuation_tools(
                        capability["registry"].list_all(),
                        issued_tools=predecessor_process.tool_registry.list_all()
                        if predecessor_process.tool_registry is not None else []))
                ring = RingLevel.RING_0 if capability["actor_kind"] == "supervisor" else RingLevel.RING_3
                logical_parent_id = cmd.get("parent_id")
                process = apm.fork(
                    # A user can explicitly continue a terminal B as a new
                    # execution with the same session. It must receive a fresh
                    # task budget rather than inheriting an exhausted tree.
                    parent_id=(None if cmd.get("fresh_task_budget") else logical_parent_id),
                    role=role, tool_registry=capability["registry"],
                    max_steps=max_steps, ring_level=ring,
                    context_snapshot=context_snapshot,
                    task_description=task_description,
                    task_id=task_id,
                    workspace_path=str(session.workspace_path),
                    provider_id=provider_id, model_id=model_id,
                    actor_kind=capability["actor_kind"],
                    capability_profile_id=capability["profile_id"],
                    capability_lease=capability["lease"],
                    task_kind=capability["task_kind"],
                    required_test_ids=capability["required_test_ids"],
                    task_budget_limits=dict(cmd.get("task_budget") or {}),
                    runtime_preferences=dict(cmd.get("runtime_preferences") or {}),
                    session_id=("" if reuse_session is not None else str(cmd.get("session_id", ""))),
                    session=reuse_session,
                    adopted_root_origin=(cmd.get('adopted_change_origin')
                        if predecessor_process is not None and predecessor_process.parent_id is None
                        and predecessor_process.actor_kind == 'supervisor' else None),
                )
                # fork serializes session admission. Do not mutate the shared
                # history before it succeeds: another execution may own it.
                if (canonical_user_turn and reuse_session is not None and predecessor_process is not None
                        and not cmd.get("adopted_change_origin")):
                    previous_result = dict(predecessor_process.result or {})
                    child_outcomes = []
                    child_ids, contracts, reviews = predecessor_process.coordination_snapshot()
                    for child_id in child_ids[-16:]:
                        child = apm.get(child_id)
                        child_outcomes.append({
                            "display_name": (
                                child.session.display_name if child is not None else "unavailable"
                            ),
                            "status": child.status.value if child is not None else "missing",
                            "target_files": list(
                                dict(contracts.get(child_id) or {}).get("target_files") or []
                            )[:16],
                            "review": str(dict(reviews.get(child_id) or {}).get("verdict") or "not_reviewed"),
                        })
                    try:
                        compacted = reuse_session.compact_completed_task_boundary(
                            checkpoint={
                                "status": previous_result.get("status") or predecessor_process.status.value,
                                "response": previous_result.get("response") or "",
                                "deliverables": list(
                                    dict(previous_result.get("metadata") or {}).get("deliverables") or []
                                ),
                                "child_outcomes": child_outcomes,
                            },
                        )
                    except Exception as exc:
                        # Atomic staging leaves the old context intact. This is
                        # optional context GC: retain the admitted execution and
                        # budget, report the failure, then run without compaction.
                        compacted = False
                        from backend.core.errors import error_payload
                        failure = error_payload("CONTEXT_COMPACTION_FAILED", details={
                            "trigger": "completed_task_boundary", "reason": str(exc),
                            "continuing_without_compaction": True})
                        boundary_compaction_failure = {
                            "event": "context_compaction_failed", "code": "CONTEXT_COMPACTION_FAILED",
                            "process_id": process.process_id, "task_id": task_id,
                            "session_id": reuse_session.session_id,
                            "trigger": "completed_task_boundary", "changed": False,
                            "reason": "Prior context retained; continuing without compaction.",
                            "error": failure["error_info"]}
                        emit(boundary_compaction_failure)
                    if compacted:
                        emit({
                            "event": "context_compaction_completed",
                            "trigger": "completed_task_boundary",
                            "forced": False,
                            "context_epoch": reuse_session.context_epoch,
                            "changed": True,
                        })
                if predecessor_process is not None and process.parent_id is None:
                    if predecessor_process.actor_kind == "supervisor":
                        apm.inherit_terminal_coordination(process, predecessor_process)
                    elif logical_parent_id:
                        process.parent_id = str(logical_parent_id)
                        # parent_id preserves conversation identity for presentation;
                        # this new user task is independent of A's delegation/completion.
                        # Only the successful Host gate above can mint this receipt.
                        if direct_followup is not None:
                            from backend.core.loop.mechanism_lifecycle import next_authority_sequence
                            origin = direct_followup["direct_user_origin"]
                            with process.session._mechanism_lock:
                                process.session.host_ledger.append({
                                    "event": "direct_user_task_admitted",
                                    "process_id": process.process_id, "task_id": task_id,
                                    "predecessor_process_id": predecessor_process.process_id,
                                    "accepted_source_process_id": origin["accepted_source_process_id"],
                                    "owner_process_id": origin["owner_process_id"],
                                    "authority_sequence": next_authority_sequence(process.session),
                                })
                        process.runtime_preferences["predecessor_process_id"] = predecessor_process.process_id
            except ValueError as e:
                from backend.core.loop.manager import SessionExecutionActive
                failure = {"error": str(e)}
                if isinstance(e, SessionExecutionActive):
                    from backend.core.errors import error_payload
                    failure = error_payload(e.code, details={"process_id": e.process_id,
                                                             "effect_state": "not_committed"})
                emit({"event": "command_result", "cmd": "task", **failure})
                return
        else:
            # Resume existing agent — update context
            if process.status not in (ProcessStatus.RUNNING, ProcessStatus.WAITING):
                emit({"event": "command_result", "cmd": "task",
                      "error": f"PROCESS_NOT_RUNNABLE:{process.status.value}"})
                return
            if process.active_task_id and process.active_task_id != task_id:
                emit({"event": "command_result", "cmd": "task",
                      "error": (
                          "PROCESS_HAS_DIFFERENT_ACTIVE_TASK: use task/instruct "
                          "or start a new process on the same session"
                      )})
                return
            process.task_description = task_description
            if process.active_task_id != task_id:
                from backend.core.loop.read_approval import revoke_read_requests
                revoke_read_requests(process)
            _update_turn_preferences(process, cmd.get("runtime_preferences"),
                continuing=not canonical_user_turn and process.active_task_id == task_id)
            process.active_task_id = task_id
            if context_snapshot:
                process.replace_context_snapshot(context_snapshot)

        if transferred_maintenance is not None:
            from backend.core.loop.discussion_adoption import inherit_interrupted_task
            inherit_interrupted_task(process, predecessor_process)
            from backend.core.loop.task_maintenance import KEY as MAINTENANCE_KEY
            transferred_maintenance["process_id"] = process.process_id
            transferred_maintenance["epoch"] += 1
            transferred_maintenance.pop("manifest", None)
            for item in transferred_maintenance["changes"].values():
                if item["status"] == "pending":
                    item["target_process_id"] = process.process_id
            process.update_context_snapshot(lambda ctx: {**ctx, MAINTENANCE_KEY: transferred_maintenance})

        if not process._run_lock.acquire(blocking=False):
            emit({"event": "command_result", "cmd": "task",
                  "error": f"PROCESS_BUSY:{process.process_id}"})
            return

        process.runtime_preferences["runtime_command_id"] = str(cmd.get("command_id") or "")

        # A process/session may continue across public turns.  Record immutable
        # task-local boundaries before this turn mutates telemetry, receipts or
        # inherited coordination so terminal outcomes never copy the complete
        # historical session into every new Trace row.
        process._turn_provider_usage_start = len(process.session.provider_usage)
        process._turn_cache_telemetry_start = len(process.session.cache_telemetry)
        process._turn_tool_receipts_start = len(process.tool_receipts)
        process._turn_contract_ids = set(process.delegated_contracts)

        if canonical_user_turn:
            store = (daemon_ctx or {}).get("session_store")
            admission_checkpointed = False
            try:
                if not cmd.get("adopted_change_origin"):
                    from backend.core.loop.mechanism_catalog import digest
                    from backend.core.loop.mechanism_lifecycle import next_authority_sequence
                    with process.session._mechanism_lock:
                        process.session.host_ledger.append({"event": "task_user_instruction_received",
                            "task_id": task_id, "process_id": process.process_id, "content": str(instruction),
                            "source_ref": "user:" + digest(str(instruction)), "authority_sequence": next_authority_sequence(process.session)})
                if store is not None:
                    checkpoint = store.checkpoint_before_user_turn(
                        process,
                        turn_id=task_id,
                        turn_preview=str(instruction),
                    )
                    admission_checkpointed = True
                    evq.put({
                        "event": "session_lineage_checkpointed",
                        "process_id": process.process_id,
                        "session_id": process.session.session_id,
                        **checkpoint,
                    })
                if adopted_root_continuation:
                    # The complete successor, cumulative budget and Host
                    # continuation receipt are durable before this audit write.
                    apm._record_fork_history(process, str(session.workspace_path))
            except Exception as exc:
                process._run_lock.release()
                retained = {}
                if adopted_root_continuation:
                    # Admission already consumed an agent slot and bound a new
                    # lease. Do not retry it as fresh work or erase old usage.
                    from backend.core.loop.discussion_adoption import retain_failed_continuation, checkpoint_retained_continuation
                    retain_failed_continuation(process, exc)
                    retained = checkpoint_retained_continuation(apm, process)
                emit({"event": "command_result", "cmd": "task",
                      "error": ('ADOPTED_CONTINUATION_ADMISSION_FAILED' if adopted_root_continuation
                                else f"SESSION_UNDO_CHECKPOINT_FAILED:{exc}"),
                      **({'code': 'ADOPTED_CONTINUATION_ADMISSION_FAILED', 'detail': str(exc),
                          'admission_checkpointed': admission_checkpointed, **retained,
                          # DaemonClient/NativeHost already preserve this
                          # explicit details boundary, not arbitrary top-level fields.
                          'error_info': {'name': 'ADOPTED_CONTINUATION_ADMISSION_FAILED',
                              'details': {'admission_checkpointed': admission_checkpointed, **retained}}}
                         if adopted_root_continuation else {})})
                return

        # Run agent_step in background thread.  The trace journal is observer
        # only: failures are surfaced as diagnostics but never change task
        # authorization or completion.
        from backend.core.loop.executor import agent_step
        trace = TraceJournal(
            session.workspace_path, task_id,
            storage=(daemon_ctx or {}).get("storage"),
        )
        process.runtime_preferences["experience_trace_id"] = trace.trace_id
        if boundary_compaction_failure is not None:
            trace.append(boundary_compaction_failure)
        trace.append({
            "event": "task_admitted",
            "task_id": task_id,
            "process_id": process.process_id,
            "session_id": process.session.session_id,
            "actor_kind": process.actor_kind,
            "task_kind": process.task_kind,
            "admission_reason": str(cmd.get("admission_reason") or ""),
        }, detail={
            "instruction": instruction,
            "capability_profile_id": process.capability_profile_id,
            "required_test_ids": list(process.required_test_ids),
            "budget": dict(cmd.get("task_budget") or {}),
            "frontend_origin": dict(process.runtime_preferences.get("frontend_origin") or {}),
        })

        def _run_task_body():
            # v0.44: on_stream_event 闭包 —— 流式事件即时入队
            delta_coalescer = DeltaCoalescer()

            from .task_observations import TaskObservations
            observations = TaskObservations(process, apm, (daemon_ctx or {}).get("session_store"), trace, evq)
            _persist_stream_event = observations.persist

            def _emit_stream_event(event):
                event = dict(event)
                agent_task_id = str(event.get("task_id", ""))
                if agent_task_id and agent_task_id != task_id:
                    event["agent_task_id"] = agent_task_id
                event["root_task_id"] = task_id
                event["task_id"] = task_id
                for ready in delta_coalescer.push(event):
                    _persist_stream_event(ready)

            try:
                execution_workspace = str(session.workspace_path)
                if (
                    getattr(process, "worktree", {}).get("isolated")
                    and getattr(process, "worktree_path", "")
                ):
                    execution_workspace = process.worktree_path
                process_context, _ = process.read_context_snapshot()
                task_contract = dict(process_context.get("task_contract") or {})
                from backend.core.loop.interface_contract import (
                    verify_declared_contract,
                )
                input_violations = verify_declared_contract(
                    task_contract.get("interface_contract"),
                    execution_workspace,
                    list(task_contract.get("input_interfaces") or []),
                )
                if input_violations:
                    raise RuntimeError(
                        "INTERFACE_CONTRACT_VIOLATION:"
                        + json.dumps(input_violations, ensure_ascii=False)
                    )
                result = agent_step(
                    process, llm, instruction, dispatcher,
                    workspace_path=execution_workspace,
                    on_stream_event=_emit_stream_event,
                )
                output_violations = verify_declared_contract(
                    task_contract.get("interface_contract"),
                    execution_workspace,
                    list(task_contract.get("output_interfaces") or []),
                )
                if output_violations and process.status == ProcessStatus.COMPLETED:
                    transition(process, ProcessStatus.FAILED)
                    process.result = {
                        "status": "failed",
                        "process_id": process.process_id,
                        "code": "INTERFACE_CONTRACT_VIOLATION",
                        "error": "declared output interface was not satisfied",
                        "violations": output_violations,
                    }
                    result = process.result
                if (
                    process.parent_id
                    and process.task_kind == "action"
                    and process.status == ProcessStatus.COMPLETED
                    and getattr(process, "worktree", {}).get("state") == "leased"
                ):
                    apm.seal_process_worktree(process)
                    _emit_stream_event({
                        "event": "worktree_sealed",
                        "process_id": process.process_id,
                        "worktree": dict(process.worktree),
                    })
                if (
                    process.actor_kind == "reviewer"
                    and getattr(process, "worktree", {}).get("isolated")
                ):
                    apm.dispose_process_worktree(process, keep_ref=False)
                from backend.core.loop.outcome import TaskOutcome
                outcome = TaskOutcome.from_dict(result).to_dict()
            except Exception as exc:
                # The exception may have happened after an external side effect.
                # Replaying the whole Agent turn would therefore be ambiguous and
                # can duplicate writes/commands. Provider-level retry remains in
                # LLMProvider; an unexpected task crash is terminal and explicit.
                from backend.core.loop.outcome import TaskOutcome
                transition(process, ProcessStatus.FAILED)
                outcome = TaskOutcome.failed(
                    task_id=task_id,
                    process_id=process.process_id,
                    process_status=process.status.value,
                    code="TASK_THREAD_CRASHED",
                    message=str(exc),
                    retryable=False,
                    steps_used=process.steps_used,
                    llm_used=process.steps_used > 0,
                    metadata={
                        "execution_ambiguous": True,
                        "automatic_replay_suppressed": True,
                    },
                ).to_dict()
                process.result = outcome
                if process.mailbox is not None:
                    process.mailbox.close(outcome["error"]["message"])

            try:
                # Close this execution's account in the same durable terminal
                # checkpoint. release_process retains resumable pause leases
                # and never refunds calls or output already consumed.
                if process.task_budget is not None:
                    released = process.task_budget.release_process(process.process_id, status=process.status.value)
                    if released is not None:
                        process.budget_lease = released
                _save_session_checkpoint(daemon_ctx, process, record_asset_versions=True)
                asset_deliveries = ((process.result or {}).get("metadata") or {}).get("asset_deliveries")
                if asset_deliveries:
                    outcome["metadata"]["asset_deliveries"] = asset_deliveries
                # The supported in-memory runner has no durable barrier. Mark
                # its completed turn only after normal closeout reaches here.
                if (daemon_ctx or {}).get("session_store") is None and process.status.value in TERMINAL:
                    process.lifecycle_finalized = True
            except Exception as storage_exc:
                # The user must see a terminal error even when the durable
                # barrier itself cannot be written.  Do not fabricate an
                # agent_complete record in SQLite; absence of that barrier is
                # what makes the process conservatively recoverable.
                from backend.core.loop.asset_maintenance import AssetMaintenanceError
                from backend.core.loop.outcome import TaskOutcome
                transition(process, ProcessStatus.FAILED)
                outcome = TaskOutcome.failed(
                    task_id=task_id,
                    process_id=process.process_id,
                    process_status=process.status.value,
                    code=storage_exc.code if isinstance(storage_exc, AssetMaintenanceError) else "SESSION_CHECKPOINT_FAILED",
                    message=str(storage_exc),
                    retryable=False,
                    steps_used=process.steps_used,
                    llm_used=process.steps_used > 0,
                    metadata={
                        "durable_terminal_barrier": False,
                        "automatic_replay_suppressed": True,
                    },
                ).to_dict()
                process.result = outcome
                evq.put({
                    "event": "storage_health",
                    "storage": {
                        "level": "blocked",
                        "reasons": ["session_checkpoint_failed"],
                        "message": str(storage_exc),
                    },
                })
            for pending_event in delta_coalescer.flush():
                _persist_stream_event(pending_event)
            if (
                process.actor_kind == "supervisor"
                and process.status == ProcessStatus.COMPLETED
            ):
                for child in apm._subtree(process.process_id)[1:]:
                    if getattr(child, "worktree", {}).get("promoted"):
                        try:
                            apm.dispose_process_worktree(child, keep_ref=False)
                        except Exception as cleanup_exc:
                            evq.put({
                                "event": "worktree_cleanup_failed",
                                "process_id": child.process_id,
                                "reason": str(cleanup_exc),
                            })
            return _emit_stream_event, outcome

        def _run_task_thread():
            deadline_stop = threading.Event()
            deadline_thread = None
            process.lifecycle_finalized = False
            completion = None
            try:
                if process.task_budget is not None:
                    def _enforce_deadline():
                        # Re-read the shared versioned allowance: never capture
                        # an obsolete 300s timeout before a valid extension.
                        while not deadline_stop.is_set():
                            for event in process.task_budget.drain_extensions():
                                event = {**event, "process_id": process.process_id}
                                try:
                                    event = trace.append(event)
                                except Exception as exc:
                                    event["trace_error"] = str(exc)[:300]
                                evq.put(event)
                            remaining = process.task_budget.remaining_seconds()
                            if remaining <= 0:
                                apm.kill(process.process_id, reason="task_deadline")
                                break
                            deadline_stop.wait(min(0.5, remaining))

                    deadline_thread = _DEADLINE_THREAD(
                        target=_enforce_deadline, daemon=True,
                        name=f"deadline-{process.process_id[:8]}",
                    )
                    deadline_thread.start()
                completion = _run_task_body()
            finally:
                deadline_stop.set()
                # Terminal finality belongs to the successful checkpoint; a
                # failed/unknown save must not become reliable in finally.
                # Nonterminal user/mechanism pauses retain their turn boundary.
                if process.status.value not in TERMINAL:
                    process.lifecycle_finalized = True
                process._run_lock.release()
                try:
                    apm.notify_state_changed(process.process_id)
                    # A completion response can immediately trigger a new user
                    # turn. Both delivery and reconciliation must agree that
                    # the previous execution has released shared session state.
                    if completion is not None:
                        emit_completion, outcome = completion
                        emit_completion({"event": "agent_complete",
                                         "actor_kind": process.actor_kind,
                                         "parent_id": process.parent_id,
                                         "task_id": task_id,
                                         "process_id": process.process_id,
                                         "session_id": process.session.session_id,
                                         "outcome": outcome})
                finally:
                    from .mechanism_control import resume_waiters
                    resume_waiters(session, project, daemon_ctx or {})

        try:
            thread_target = _run_task_thread
            if sys.platform == "darwin":
                from backend.core.macos_broker_client import bind_worker
                thread_target = bind_worker(_run_task_thread)
            task_thread = threading.Thread(
                target=thread_target, daemon=True,
                name=f"task-{process.process_id[:8]}",
            )
            apm.register_thread(process.process_id, task_thread)
            task_thread.start()
        except Exception:
            process._run_lock.release()
            raise
        emit({"event": "command_result", "cmd": "task",
               "result": {"status": "pending",
                          "task_id": task_id,
                          "process_id": process.process_id,
                          "session_id": process.session.session_id}})
        return

    emit({"event": "command_result", "cmd": "task",
          "error": f"Unknown task action: {action}"})


COMMAND_HANDLERS = {
    "fork_agent": _cmd_fork_agent,
    "dispatch_tool": _cmd_dispatch_tool,
    "llm_configure": _cmd_llm_configure,
    "llm_call": _cmd_llm_call,
    "status": _cmd_status,
    "scan": _cmd_scan,
    "formalize": _cmd_formalize,
    "sync": _cmd_sync,
    "push": _cmd_push,
    "trial": _cmd_trial,
    "session": _cmd_session,
    "round_complete": _cmd_round_complete,
    "reject": _cmd_reject,
    "cache_stats": _cmd_cache_stats,
    "trace": _cmd_trace,
    "loop_status": _cmd_loop_status,
    "task_result": _cmd_task_result,
    "task": _cmd_task,
}
from .mechanism_control import command as _cmd_mechanism
COMMAND_HANDLERS["mechanism"] = _cmd_mechanism


def _handle_command(cmd: dict, session: SyncSession, project: ProjectConfig,
                    daemon_ctx: dict = None,
                    on_shutdown: callable = None) -> None:
    """Dispatch a stdin command to the appropriate step method."""
    cmd_name = cmd.get("cmd", "")

    # v0.44: 注入 request_id 到所有 command_result 事件，使 JS sendCommand 能匹配响应
    request_id = cmd.get("request_id", "")
    command_claim = None
    storage = (daemon_ctx or {}).get("storage")

    def emit(ev: dict) -> None:
        if ev.get("event") == "command_result" and command_claim is not None:
            key, digest, _ = command_claim
            try:
                storage.complete_command(key, digest, {k: v for k, v in ev.items() if k != "request_id"})
            except StorageCommitUnknown:
                _emit_global({"event": "command_result", "cmd": cmd_name, "request_id": request_id,
                    "error": "STORAGE_COMMIT_UNKNOWN", "details": {
                        "command_id": key, "automatic_replay_suppressed": True}})
                return
            except Exception as exc:
                _emit_global({"event": "command_result", "cmd": cmd_name, "request_id": request_id,
                    "error": "COMMAND_RECEIPT_WRITE_FAILED", "details": {
                        "command_id": key, "automatic_replay_suppressed": True,
                        "error_type": type(exc).__name__}})
                return
        if ev.get("event") == "command_result" and request_id:
            ev = dict(ev)
            ev["request_id"] = request_id
        _emit_global(ev)

    if cmd_name == "shutdown":
        emit({"event": "shutdown_ack", "message": "Shutting down"})
        if on_shutdown:
            on_shutdown()
        return

    handler = COMMAND_HANDLERS.get(cmd_name)
    if handler is None:
        emit({"event": "command_result", "cmd": cmd_name,
              "error": f"Unknown command: {cmd_name}"})
        return

    try:
        from .command_admission import admit
        admitted = admit(storage, cmd)
        if admitted is not None:
            key, digest, claim = admitted
            if not claim["admitted"]:
                previous = claim.get("result")
                if previous is None:
                    previous = {"event": "command_result", "cmd": cmd_name,
                                "error": "COMMAND_PROCESS_DELETED" if claim.get("deleted") else "COMMAND_RECOVERY_REQUIRED", "details": {
                                    "command_id": key, "automatic_replay_suppressed": True}}
                emit(previous)
                return
            command_claim = admitted
        handler(cmd, session, project, daemon_ctx, emit)
    except StorageCommitUnknown:
        # Do not route through emit: it could attempt another receipt write.
        _emit_global({"event": "command_result", "cmd": cmd_name, "request_id": request_id,
            "error": "STORAGE_COMMIT_UNKNOWN", "details": {
                "command_id": str(cmd.get("command_id") or "")[:256],
                "automatic_replay_suppressed": True}})
    except StorageReferenceMissing as exc:
        payload = error_payload(
            "STORAGE_CAS_REFERENCE_MISSING",
            message=str(exc),
            details={"ref": exc.ref, "path": exc.path, "command": cmd_name},
            next_actions=[
                {"action": "inspect_storage_health"},
                {"action": "restore_verified_backup"},
                {"action": "continue_from_unaffected_checkpoint"},
            ],
        )
        emit({"event": "command_result", "cmd": cmd_name, **payload})
    except Exception as exc:
        # A malformed request or one damaged projection must not tear down the
        # project daemon and strand every other command.  The traceback remains
        # on stderr for diagnostics; the wire response is bounded and stable.
        traceback.print_exc()
        payload = error_payload(
            "DAEMON_COMMAND_FAILED",
            message=f"{type(exc).__name__}: {exc}",
            details={"command": cmd_name, "exception_type": type(exc).__name__},
            next_actions=[
                {"action": "inspect_daemon_diagnostics"},
                {"action": "retry_if_operation_is_safe"},
            ],
        )
        emit({"event": "command_result", "cmd": cmd_name, **payload})
