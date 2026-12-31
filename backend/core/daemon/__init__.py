"""Persistent Daemon Core — long-running process with file watch + trial poll + stdin commands.

Architecture:
    watcher (Thread-1) ──┐
    poller  (Thread-2) ──┼── event_queue ──► Main Loop (主线程) ──► stdout (JSON)
    reader  (Thread-3) ──┘

The main loop owns the SyncSession and dispatches events to step methods.
"""

from __future__ import annotations

import atexit
import os
import queue
import signal
import sys
import threading
import time
from contextlib import ExitStack, nullcontext
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from backend.core.config import Config, ProjectConfig


def _is_traced_runtime_event(event: dict) -> bool:
    """Recognize redacted Agent events without a per-event allowlist."""
    return (
        isinstance(event, dict)
        and bool(event.get("event"))
        and bool(event.get("trace_id"))
        and isinstance(event.get("seq"), int)
        and isinstance(event.get("schema_version"), int)
    )


def _publish_governance_snapshot(
    session, project, daemon_ctx: dict, apm,
    *, policy_results: dict | None = None,
) -> dict:
    """Refresh the one authoritative governance projection at a safe boundary."""
    from backend.core.loop.context_builder import (
        build_governance_context, build_policy_source_snapshot,
    )
    from backend.core.loop.governance_projection import GovernanceProjection

    fresh = build_governance_context(
        project.name,
        str(session.workspace_path),
        current_policy_results=policy_results,
        source_snapshot=build_policy_source_snapshot(session),
    )
    signals = fresh["signals"]
    daemon_ctx["governance_signals"] = signals
    daemon_ctx["governance_context"] = fresh
    if apm is not None:
        for process in list(apm._processes.values()):
            if process.status.value not in {
                "running", "waiting", "awaiting_user", "recovering",
                "resume_available",
            } or process.session is None:
                continue
            GovernanceProjection.publish(
                process,
                signals,
                base_brief=fresh["base_brief"],
                candidates=fresh.get("evidence_candidates"),
                evidence_sources=fresh.get("evidence_sources"),
                lessons=fresh.get("lessons"),
            )
    return fresh


def _start_usability_collector(storage, event_queue):
    """Optional measurement initialization must never prevent task admission."""
    try:
        from backend.core.usability import UsabilityCollector
        collector = UsabilityCollector(storage.paths.project_root, on_warning=event_queue.put)
        collector.start()
        return collector
    except Exception:
        event_queue.put({"event": "error", "code": "USABILITY_COLLECTION_START_FAILED",
            "message": "Background usage statistics could not start; task execution is unaffected."})
        return None


def run_daemon(
    cfg: Config,
    project: ProjectConfig,
    trial_interval: float = 300.0,
    debounce_sec: float = 2.0,
) -> None:
    """Run one registered project, optionally using its operator-selected grant."""
    with ExitStack() as project_scope:
        snapshot_commit = ""
        selection = project.macos_worktree
        if sys.platform == "darwin" and selection is not None:
            from backend.core.macos_daemon_project import bind_project
            try:
                snapshot_commit = project_scope.enter_context(bind_project(project))
            except (OSError, ValueError) as exc:
                from backend.core.daemon.emit import _emit_v2
                _emit_v2({
                    "event": "worktree_unavailable",
                    "severity": "warning",
                    "reason": str(exc),
                }, priority="immediate")
        _run_daemon(cfg, project, trial_interval, debounce_sec, snapshot_commit)


def _run_daemon(
    cfg: Config, project: ProjectConfig, trial_interval: float,
    debounce_sec: float, snapshot_commit: str,
) -> None:
    """Main daemon loop — blocks until shutdown command or SIGTERM/SIGINT.

    Outputs line-delimited JSON events to stdout.
    """
    # Importing daemon.client in the Host must not initialize the project runtime.
    from backend.core.loop.execution_contract import NATIVE_PROCESS, data_broker
    from backend.core.prompt_templates import load_prompt
    from backend.core.sync_session import SyncSession, SessionStage
    from backend.core.daemon.watcher import WorkspaceWatcher
    from backend.core.daemon.poller import TrialPoller
    from backend.core.daemon.commands import CommandReader
    from backend.core.daemon.emit import _emit, _emit_v2, _flush_emit_buffer
    from backend.core.daemon.pidfile import _acquire_pid_file, _release_pid_file
    from backend.core.daemon.persist import _scan_incomplete_sessions
    from backend.core.daemon.cleanup import _cleanup_resources
    from backend.core.daemon.executors import (
        _exec_scan, _exec_status, _exec_formalize,
        _exec_recall_grep, _exec_recall_semantic, _exec_recall_rag,
        _exec_assemble_context, _exec_assemble_return_context,
        _exec_decompose_task,
    )
    from backend.core.daemon.dispatch import _handle_command
    from backend.core.policy import PolicyEngine, build_policy_message
    from backend.core.loop.manager import AgentProcessManager
    from backend.core.loop.agent_tool import AgentTool, ToolEffect, CancellationMode
    from backend.core.loop.tool_wrappers import (
        contract_detect_drift,
        contract_get_impact,
        contract_get_changed_symbols,
        lesson_search,
        lesson_discard,
        lesson_verify,
        lesson_promote,
        lesson_list,
        privacy_scan,
    )
    from backend.core.dispatch import ToolDispatcher
    from backend.core.tools.catalog import build_workspace_tools
    from backend.core.storage import StorageRuntime, assess_repository_scope

    if not _acquire_pid_file(project):
        _emit({"event": "error", "message": "Daemon already running for this project"})
        sys.exit(1)

    atexit.register(lambda: _release_pid_file(project))

    workspace_path = Path(project.workspace_path or Path.cwd()).resolve()
    if os.environ.get("GITGO_OBSERVER_CAPTURE_DIR"):
        from backend.core.observer.recording import capture
        # Start the optional writer at startup, before any model step or tool stream.
        capture("runtime_started", {"project": project.name, "workspace": str(workspace_path), "pid": os.getpid()})

    # Refuse catastrophic repository roots before any broad initial scan.  A
    # non-git directory is only a warning during the staged migration, but a
    # home/volume root is never an acceptable Agent workspace.
    scope = assess_repository_scope(workspace_path)
    if not scope.allowed:
        _emit_v2({
            "event": "repository_scope_blocked",
            "severity": "error",
            "workspace": str(scope.workspace),
            "git_root": str(scope.git_root or ""),
            "reasons": list(scope.reasons),
        }, priority="immediate")
        _release_pid_file(project)
        return
    if scope.severity == "warning":
        _emit_v2({
            "event": "repository_scope_warning",
            "severity": "warning",
            "workspace": str(scope.workspace),
            "reason": ",".join(scope.reasons),
        }, priority="immediate")

    # Session/task/message/receipt state is authoritative in SQLite.  Do not
    # fall back to JSONL when initialization or migration fails: that would
    # recreate two competing sources of truth.
    try:
        storage_runtime = StorageRuntime(workspace_path)
        from backend.core.history import HistoryManager
        HistoryManager.set_workspace(str(workspace_path), storage=storage_runtime)
        session = SyncSession(project, cfg)
        from backend.core.loop.manager import SessionStore
        session_store = SessionStore(
            str(session.workspace_path), storage=storage_runtime,
        )
    except Exception as exc:
        _emit_v2({
            "event": "storage_health",
            "storage": {
                "level": "blocked",
                "reasons": ["authoritative_session_storage_failed"],
                "message": str(exc),
            },
        }, priority="immediate")
        try:
            storage_runtime.close()
        except Exception:
            pass
        _release_pid_file(project)
        return

    # Wire progress to JSON stream
    session.on_progress = lambda c, t, m: _emit({
        "event": "progress", "current": c, "total": t, "message": m,
    })
    session.on_log = lambda m: _emit({"event": "log", "message": m})

    def _on_stage_changed(stage: SessionStage) -> None:
        _emit({"event": "state_changed", "stage": stage.name})

    session.on_stage_changed = _on_stage_changed

    # File hash cache — avoids re-hashing unchanged files every scan
    from backend.core.cache import FileHashCache
    hash_cache = FileHashCache(Path(session.workspace_path) / ".gitgo")

    # Initial scan + trial check
    session.step_scan(hash_cache=hash_cache)
    session.step_load_commits()
    session.step_check_trial()

    from backend.core.history import HistoryManager
    HistoryManager.set_workspace(
        str(session.workspace_path), storage=storage_runtime,
    )
    from backend.core.knowledge.lesson import LessonManager
    LessonManager.bind_storage(
        Path(session.workspace_path), storage_runtime,
    )

    # Agent process manager. Git repositories receive a host-owned worktree
    # controller rooted in the external project state directory; non-Git
    # workspaces keep the existing bounded shared-workspace mode.
    worktree_manager = None
    try:
        from backend.core.loop.worktree import AgentWorktreeManager
        if scope.git_root is not None:
            worktree_manager = AgentWorktreeManager(
                session.workspace_path, storage_runtime,
            )
    except Exception as exc:
        _emit_v2({
            "event": "worktree_unavailable",
            "severity": "warning",
            "reason": str(exc),
        }, priority="immediate")
    from backend.core.application.process_presentation import ProcessPresentation
    if worktree_manager is not None:
        from backend.core.sandbox_access import WorktreeAccessService
        worktree_manager.sandbox_access = WorktreeAccessService(worktree_manager)
    apm = AgentProcessManager(worktree_manager=worktree_manager,
                              project_snapshot_commit=snapshot_commit,
                              presentation=ProcessPresentation(storage_runtime))
    # Runtime services share the same authoritative project storage.  Binding
    # it once on the manager keeps tool spill, checkpoints and DAG state on one
    # path without reopening SQLite from isolated helper code.
    apm.storage = storage_runtime
    apm.session_store = session_store
    from backend.core.storage.runtime_events import FactDispatcher
    fact_dispatcher = FactDispatcher(
        storage_runtime, "daemon.ui",
        lambda fact: _emit({"event": "runtime_fact", "process_id": fact["process_id"],
            "task_id": fact["task_id"], "fact": {key: value for key, value in fact.items() if key != "payload"}}),
        lambda failure: _emit_v2(failure, priority="immediate"),
    )
    from backend.core.messaging import project_fact_to_trace
    fact_trace_dispatcher = FactDispatcher(
        storage_runtime, "daemon.trace",
        lambda fact: project_fact_to_trace(storage_runtime, fact),
        lambda failure: _emit_v2(failure, priority="immediate"),
    )

    # Context bundle for executors + _handle_command — populated incrementally.
    # executors only need apm/hash_cache at bind time; dispatcher/evq added later.
    daemon_ctx = {
        "apm": apm,
        "hash_cache": hash_cache,
        "llm": None,  # set via config or stdin command
        "session_store": session_store,
        "storage": storage_runtime,
        "recovery_available": [],
        "recovery_candidates": [],
        "btw_tasks": {},
        "btw_tasks_lock": threading.RLock(),
    }

    # v0.38: AgentTool 定义 —— 替代裸 dict[str, Callable]
    _WRITE_TOOLS = {"formalize", "write", "edit", "push", "sync",
                    "bash", "delete", "rm", "mv", "cp", "mkdir"}

    from backend.core.tools.governance_service import build_formalize_tool

    tool_executors = {
        "scan": AgentTool(
            execution_contract=data_broker("host.daemon.scan"),
            name="scan",
            description="扫描项目工作区，检测文件变更和 git 状态。当需要了解项目当前状态、检查哪些文件被修改时使用。",
            parameters={"type": "object", "properties": {"files": {"type": "array", "items": {"type": "string"}, "description": "可选，指定要扫描的文件列表"}}, "required": []},
            execute=partial(_exec_scan, daemon_ctx, session, project),
            read_only=True,
        ),
        "status": AgentTool(
            execution_contract=data_broker("host.daemon.status"),
            name="status",
            immediate_interface=True,
            description="获取工作区语义化状态摘要（文件变更、合同漂移、治理信号）。",
            parameters={"type": "object", "properties": {"semantic": {"type": "boolean", "description": "是否返回语义化摘要"}}, "required": []},
            execute=partial(_exec_status, daemon_ctx, session, project),
            read_only=True,
        ),
        "formalize": build_formalize_tool(session),
        "recall_grep": AgentTool(
            execution_contract=data_broker("host.daemon.recall_grep"),
            name="recall_grep",
            description=load_prompt("tools/recall_grep"),
            parameters={"type": "object", "properties": {"query": {"type": "string", "description": "搜索关键词"}, "top_k": {"type": "integer"}, "agent_context": {"type": "string"}}, "required": ["query"]},
            execute=partial(_exec_recall_grep, daemon_ctx, session, project),
            read_only=True,
        ),
        "recall_semantic": AgentTool(
            execution_contract=data_broker("host.daemon.recall_semantic"),
            name="recall_semantic",
            description=load_prompt("tools/recall_semantic"),
            parameters={"type": "object", "properties": {"query": {"type": "string"}, "top_k": {"type": "integer"}, "agent_context": {"type": "string"}}, "required": ["query"]},
            execute=partial(_exec_recall_semantic, daemon_ctx, session, project),
            read_only=True,
        ),
        "recall_rag": AgentTool(
            execution_contract=data_broker("host.daemon.recall_rag"),
            name="recall_rag",
            description=load_prompt("tools/recall_rag"),
            parameters={"type": "object", "properties": {"query": {"type": "string"}, "agent_context": {"type": "string"}}, "required": ["query"]},
            execute=partial(_exec_recall_rag, daemon_ctx, session, project),
            read_only=True,
        ),
    }

    tool_executors.update({
        "assemble_context": AgentTool(
            execution_contract=data_broker("host.daemon.assemble_context"),
            name="assemble_context",
            description="汇编上下文：从 policy signals + recall + dependency graph 三层收集相关上下文。需要 task 和 files 参数。",
            parameters={"type": "object", "properties": {"task": {"type": "string"}, "files": {"type": "array", "items": {"type": "string"}}}, "required": ["task"]},
            execute=partial(_exec_assemble_context, daemon_ctx, session, project),
            read_only=True,
        ),
        "assemble_return_context": AgentTool(
            execution_contract=data_broker("host.daemon.assemble_return_context"),
            name="assemble_return_context",
            description="构建 B Agent 返回给 A Agent 的上下文转录。需要 process_id 参数。",
            parameters={"type": "object", "properties": {"process_id": {"type": "string"}}, "required": ["process_id"]},
            execute=partial(_exec_assemble_return_context, daemon_ctx, session, project),
            read_only=True,
        ),
        "decompose_task": AgentTool(
            execution_contract=data_broker("host.daemon.decompose_task"),
            name="decompose_task",
            description=(
                "将当前复杂任务分析并建议拆分为多个子任务。"
                "分解成本高（每个子 slot 消耗独立 max_steps 预算），只在必要时使用。"
                "仅当任务涉及多个文件且有交叉依赖时考虑。返回建议的子任务列表。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "task": {"type": "string", "description": "当前任务描述"},
                    "files": {"type": "array", "items": {"type": "string"}, "description": "涉及的文件列表"},
                    "reason": {"type": "string", "description": "为什么建议拆分"},
                },
                "required": ["task", "files"],
            },
            execute=partial(_exec_decompose_task, daemon_ctx, session, project),
            read_only=True,
        ),

    })

    # Bind the canonical development tool set to this daemon workspace.  These
    # names are additive; legacy daemon/governance tools keep their contracts.
    tool_executors.update(build_workspace_tools(session.workspace_path))
    from backend.core.tools.publish_service import build_publish_tools
    tool_executors.update(build_publish_tools(project))

    from backend.core.daemon.policy_helpers import bind_project_tool_context
    def _bind_private_workspace(tool: AgentTool) -> None:
        bind_project_tool_context(tool, session.workspace_path, project.name)

    workspace_bound_existing = {
        "contract_detect_drift", "contract_get_impact", "contract_get_changed_symbols",
        "privacy_scan", "memory_snapshot", "memory_restore", "run_test",
    }

    from backend.core.tools.memory_service import build_memory_tools
    from backend.core.tools.contract_service import build_contract_tools

    # ── v0.45: 差异化后端工具 ──
    tool_executors.update({
        **build_contract_tools(session.workspace_path),
        "lesson_search": AgentTool(
            execution_contract=data_broker("knowledge.lesson_search"),
            name="lesson_search",
            description=load_prompt("tools/lesson_search"),
            parameters={
                "type": "object",
                "properties": {
                    "workspace_path": {"type": "string", "description": "工作区路径"},
                    "query": {"type": "string", "description": "搜索关键词"},
                    "project_name": {"type": "string", "description": "项目名，可选"},
                    "tech_stack": {"type": "string", "description": "技术栈标签，可选"},
                },
                "required": ["workspace_path", "query"],
            },
            execute=lesson_search,
            read_only=True,
        ),
        "lesson_discard": AgentTool(
            execution_contract=data_broker("knowledge.lesson_discard"),
            name="lesson_discard",
            description="删除一条经验教训（从 pending 或 instance 中移除）。用于清理过时或错误的 lesson。",
            parameters={
                "type": "object",
                "properties": {
                    "workspace_path": {"type": "string", "description": "工作区路径"},
                    "lesson_id": {"type": "string", "description": "要删除的 lesson ID"},
                    "project_name": {"type": "string", "description": "项目名，可选"},
                },
                "required": ["workspace_path", "lesson_id"],
            },
            execute=lesson_discard,
            read_only=False,
            resources=["filesystem:*"],
        ),
        "lesson_verify": AgentTool(
            execution_contract=data_broker("knowledge.lesson_verify"),
            name="lesson_verify",
            description="确认一条经验教训（从 pending 提升为正式，或增加 verified_count）。需要 Ring 0 权限。",
            parameters={
                "type": "object",
                "properties": {
                    "workspace_path": {"type": "string", "description": "工作区路径"},
                    "lesson_id": {"type": "string", "description": "要确认的 lesson ID"},
                    "project_name": {"type": "string", "description": "项目名，可选"},
                },
                "required": ["workspace_path", "lesson_id"],
            },
            execute=lesson_verify,
            read_only=False,
            resources=["filesystem:*"],
        ),
        **build_memory_tools(session),
        "lesson_promote": AgentTool(
            execution_contract=data_broker("knowledge.lesson_promote"),
            name="lesson_promote",
            description="将一条实例层经验教训提升为抽象层（跨项目复用）。需要 Ring 0 权限。",
            parameters={
                "type": "object",
                "properties": {
                    "workspace_path": {"type": "string", "description": "工作区路径"},
                    "lesson_id": {"type": "string", "description": "要提升的 lesson ID"},
                    "project_name": {"type": "string", "description": "项目名，可选"},
                    "tech_stack": {"type": "string", "description": "技术栈标签，可选"},
                },
                "required": ["workspace_path", "lesson_id"],
            },
            execute=lesson_promote,
            read_only=False,
            resources=["filesystem:*"],
        ),
        "lesson_list": AgentTool(
            execution_contract=data_broker("knowledge.lesson_list"),
            name="lesson_list",
            description=load_prompt("tools/lesson_list"),
            parameters={
                "type": "object",
                "properties": {
                    "workspace_path": {"type": "string", "description": "工作区路径"},
                    "project_name": {"type": "string", "description": "项目名，可选（为空时返回全部抽象层 lessons）"},
                },
                "required": ["workspace_path"],
            },
            execute=lesson_list,
            read_only=True,
        ),
    })

    # Bind current project facts after every definition is assembled. Native
    # handlers and supervised services retain their own execution declaration.
    for name in workspace_bound_existing:
        tool = tool_executors.get(name)
        if tool is None:
            continue
        _bind_private_workspace(tool)

    # Knowledge metadata belongs to the canonical state service, never to a
    # native helper that would need access to the Host's private database.
    for name in ("lesson_search", "lesson_discard", "lesson_verify", "lesson_promote", "lesson_list"):
        _bind_private_workspace(tool_executors[name])

    from backend.core.loop.gate import RingGate
    dispatcher = ToolDispatcher(
        RingGate(), tool_executors,
        history_writer=HistoryManager.add_operation,
    )

    # Event queue — created before wiring into daemon_ctx
    evq: queue.Queue = queue.Queue()
    daemon_ctx["dispatcher"] = dispatcher
    daemon_ctx["evq"] = evq
    from .mechanism_control import resume_waiters
    apm.on_process_idle = lambda process: resume_waiters(session, project, daemon_ctx)

    storage_runtime.set_health_listener(lambda event: evq.put(event))

    # Rebuild durable process trees only after the canonical tool catalog and
    # event queue exist. Recovery restores no self-execution lease and starts no
    # model/tool work; every candidate waits for an explicit user action.
    try:
        from backend.core.loop.recovery import restore_incomplete_processes
        recovery_candidates = restore_incomplete_processes(
            session_store, apm, session.workspace_path,
        )
    except Exception as exc:
        _emit_v2({
            "event": "session_recovery_failed",
            "severity": "error",
            "error": str(exc),
        }, priority="immediate")
        storage_runtime.close()
        _release_pid_file(project)
        return
    daemon_ctx["recovery_candidates"] = recovery_candidates
    daemon_ctx["recovery_available"] = [
        item["process_id"] for item in recovery_candidates
    ]
    if recovery_candidates:
        _emit_v2({
            "event": "sessions_recovery_available",
            "count": len(recovery_candidates),
            "process_ids": list(daemon_ctx["recovery_available"]),
            "sessions": recovery_candidates,
        }, priority="immediate")

    # Startup is a protocol barrier: clients cannot send work until they see it.
    # A normal-priority event may remain in the micro-batch forever while the
    # daemon is idle, causing the client to time out and only observe this event
    # during shutdown when the buffer is finally flushed.
    _emit_v2({
        "event": "daemon_started",
        "project": project.name,
        "pid": os.getpid(),
        "status": session.status_dict(semantic=True),
    }, priority="immediate")

    # Background threads
    usability = _start_usability_collector(storage_runtime, evq)
    daemon_ctx["usability"] = usability
    from backend.core.architecture_monitor import ArchitectureMonitor
    architecture = ArchitectureMonitor(session.workspace_path, evq.put, storage=storage_runtime)
    architecture.start()
    # The watcher and the scanner must share one exclusion policy.  Using only
    # project.force_exclude here omitted host-private paths such as .gitgo/;
    # every checkpoint/tool receipt then dirtied the workspace and recursively
    # triggered a full scan on the daemon's command loop.
    from backend.core.operations import get_exclude_patterns
    exclude = get_exclude_patterns(
        project, Path(session.workspace_path), file_adapter=session.ws_adapter,
    )
    watcher = WorkspaceWatcher(
        workspace_path=session.workspace_path,
        exclude_patterns=exclude,
        on_dirty=lambda changed=None: evq.put({"event": "workspace_dirty", "changed_files": changed or []}),
        debounce_sec=debounce_sec,
    )

    poller = TrialPoller(evq, interval_sec=trial_interval)
    reader = CommandReader(evq)

    watcher_thread = threading.Thread(target=watcher.start, daemon=True, name="watcher")
    poller_thread = threading.Thread(target=poller.run, daemon=True, name="poller")
    reader_thread = threading.Thread(target=reader.run, daemon=True, name="reader")

    # Graceful shutdown handler
    _shutdown_flag = threading.Event()

    def _handle_shutdown():
        if _shutdown_flag.is_set():
            return
        _shutdown_flag.set()
        evq.put({"event": "shutdown"})

    signal.signal(signal.SIGTERM, lambda *_: _handle_shutdown())
    signal.signal(signal.SIGINT, lambda *_: _handle_shutdown())

    watcher_thread.start()
    poller_thread.start()
    reader_thread.start()

    try:
        while not _shutdown_flag.is_set():
            fact_dispatcher.drain()
            fact_trace_dispatcher.drain()
            try:
                ev = evq.get(timeout=1.0)
            except queue.Empty:
                continue

            event_type = ev.get("event", "")

            # Reap orphaned agent processes each cycle
            apm.reap()

            if event_type == "workspace_dirty":
                # ── Debounce ──
                now = time.time()
                last_check = getattr(run_daemon, '_last_policy_check', 0.0)
                if now - last_check < debounce_sec:
                    continue
                run_daemon._last_policy_check = now
                _emit({
                    "event": "workspace_dirty",
                    "project": project.name,
                    "changed_files": list(ev.get("changed_files", []) or []),
                })
                _emit({"event": "operation_started", "op": "scan"})
                # 文件变更 → drift_cache 失效（内存 + 持久化）
                if "drift_cache" in daemon_ctx:
                    daemon_ctx["drift_cache"]["dirty"] = True
                HistoryManager.add_operation(
                    project.name, "drift_cache", "success",
                    {"alerts": [], "dirty": True},
                    correlation_id=session._correlation_id,
                )
                try:
                    # Invalidate cache entries for changed files
                    changed = ev.get("changed_files", [])
                    for f in changed:
                        hash_cache.invalidate(f)
                    # Incremental scan if watchdog provides changed files
                    if changed:
                        session.step_scan_files(changed, hash_cache=hash_cache)
                    else:
                        session.step_scan(hash_cache=hash_cache)
                    session.step_load_commits()

                    # ── Policy Engine 三步检查 ──
                    from backend.core.history import HistoryManager

                    from backend.core.fact import derive_facts
                    derive_facts(project.name)

                    engine = PolicyEngine(changed_files=list(changed or []))
                    results = engine.run(session, project)
                    gov_warnings = sum(len(v) for v in results.values())

                    for l in results.get("lesson_triggers", []):
                        _emit_v2({"event": "lesson_matched", "lesson_id": l["lesson_id"],
                               "severity": l["severity"], "rule": l["rule"]},
                              priority="immediate")
                    for d in results.get("contract_drift", []):
                        _emit_v2({"event": "governance_drift", "rule": d.get("rule", "contract"),
                               "level": "warning", "message": d.get("message", "")},
                              priority="immediate")
                        HistoryManager.add_operation(
                            project.name, "governance_drift", "warning",
                            {"rule": d.get("rule", "contract"), "message": d.get("message", "")},
                            correlation_id=session._correlation_id)
                    for w in results.get("identity_integrity", []):
                        _emit_v2({"event": "governance_drift", "rule": w.get("rule", "integrity"),
                               "level": w.get("level", "warning"), "message": w.get("message", "")},
                              priority="immediate")
                        HistoryManager.add_operation(
                            project.name, "governance_drift", w.get("level", "warning"),
                            {"rule": w.get("rule", "integrity"), "message": w.get("message", "")},
                            correlation_id=session._correlation_id)

                    HistoryManager.add_operation(
                        project.name, "policy_check_result",
                        "warning" if gov_warnings else "success",
                        results, correlation_id=session._correlation_id)
                    msg = build_policy_message(results)
                    if msg:
                        _emit_v2({"event": "policy_results",
                               "governance_warnings": gov_warnings, "message": msg},
                              priority="immediate")

                    # ── Signal Normalization (四源) + Drift Cache ──
                    ws_path = str(session.workspace_path)
                    daemon_ctx["last_policy_results"] = results
                    fresh_governance = _publish_governance_snapshot(
                        session, project, daemon_ctx, apm,
                        policy_results=results,
                    )
                    signals = fresh_governance["signals"]

                    # Drift cache: PolicyEngine 产出 → Gate 可直接复用
                    # 写入 HistoryManager 使 Gate 可通过历史记录读取（系统维护，非 LLM 维护）
                    drift_alerts = results.get("contract_drift", [])
                    daemon_ctx["drift_cache"] = {
                        "alerts": drift_alerts,
                        "dirty": False,
                    }
                    import json as _json
                    HistoryManager.add_operation(
                        project.name, "drift_cache", "success",
                        {"alerts": [
                            {k: v for k, v in a.items() if k != "message"}
                            for a in drift_alerts
                        ], "dirty": False},
                        correlation_id=session._correlation_id,
                    )

                    if signals:
                        block_count = sum(1 for s in signals if s.category.value == "block")
                        _emit_v2({
                            "event": "governance_signals",
                            "total": len(signals),
                            "block_count": block_count,
                            "sources": list(set(s.source for s in signals)),
                        }, priority="immediate")

                    _emit({
                        "event": "operation_complete", "op": "scan",
                        "status": "success",
                        "status_dict": session.status_dict(semantic=True),
                        "governance_warnings": gov_warnings,
                    })
                except Exception as exc:
                    _emit({"event": "operation_complete", "op": "scan",
                           "status": "failed", "error": str(exc)})

            elif event_type == "trial_check":
                _emit({"event": "operation_started", "op": "trial_check"})
                try:
                    incoming = session.step_check_trial()
                    _emit({
                        "event": "operation_complete", "op": "trial_check",
                        "status": "success",
                        "new_count": len(incoming),
                        "status_dict": session.status_dict(semantic=True),
                    })
                except Exception as exc:
                    _emit({"event": "operation_complete", "op": "trial_check",
                           "status": "failed", "error": str(exc)})

            elif event_type == "stdin_command":
                _handle_command(ev["cmd"], session, project, daemon_ctx,
                                on_shutdown=_handle_shutdown)

            elif event_type == "llm_response":
                # Forward LLM response from background thread directly to stdout
                _emit(ev)

            # ── v0.44: 流式事件 + agent_complete 修复 ──
            elif event_type in ("text_delta", "reasoning_delta", "progress_summary",
                                "toolcall_start", "toolcall_delta",
                                "toolcall_done", "tool_progress", "tool_context_prepared",
                                "stream_recovery", "agent_started",
                                "agent_terminal", "decision_required",
                                "tool_result", "provider_request_started",
                                "provider_route_activated", "provider_route_selected", "provider_route_failed", "provider_route_skipped",
                                "provider_response_completed",
                                "provider_response_incomplete", "provider_usage",
                                "governance_snapshot", "context_window_action",
                                "context_compaction_completed", "completion_gate",
                                "task_bundle_delegated", "storage_health",
                                "repository_scope_warning", "architecture_warning",
                                "session_recovery_resumed",
                                "session_recovery_discarded",
                                "session_recovery_blocked",
                                "coordination_event",
                                "coordination_event_resolved",
                                "coordination_observation_failed"):
                _emit_v2(ev)  # priority="normal" — 微批
            elif event_type == "experience_pending_changed":
                _emit_v2(ev, priority="immediate")
            elif event_type == "agent_complete":
                _emit_v2(ev, priority="immediate")  # 修复：之前无分支→静默丢弃
                # Session is durable across tasks (4A). Process checkpoints are
                # retained until an explicit retention policy reaps them.

            elif event_type == "shutdown":
                _handle_shutdown()

            elif event_type == "error":
                _emit(ev)

            # TraceJournal is the trust boundary for Agent runtime events: it
            # redacts credentials and adds a monotonic envelope.  Forward that
            # envelope generically so new semantic events cannot disappear
            # merely because a second daemon allowlist was not updated.
            elif _is_traced_runtime_event(ev):
                _emit_v2(ev)

            # v0.44: 每轮末尾 flush 微批 buffer，防止空闲时事件滞留
            _flush_emit_buffer()

    finally:
        watcher.stop()
        poller.stop()
        reader.stop()
        # BTW sidecars are intentionally outside the durable A/B process DAG,
        # but they still own cancellable provider/tool work. Quiesce them before
        # storage and process resources close.
        btw_lock = daemon_ctx.get("btw_tasks_lock")
        with btw_lock if btw_lock is not None else nullcontext():
            btw_entries = list(daemon_ctx.get("btw_tasks", {}).values())
        for entry in btw_entries:
            entry.get("cancel_event", threading.Event()).set()
            sidecar_process = entry.get("process")
            if sidecar_process is not None:
                sidecar_process.cancel_requested = True
                sidecar_process.cancellation_reason = "daemon_shutdown"
        # Quiesce real task threads while authoritative storage is still open.
        # Recovery-only candidates have no thread and remain durable for the
        # next explicit resume/discard decision; they must not be auto-run or
        # silently converted to cancellation during an ordinary daemon stop.
        live_thread_ids = [
            process_id for process_id, thread in apm._threads.items()
            if thread.is_alive()
        ]
        live_roots = []
        for process_id in live_thread_ids:
            process = apm.get(process_id)
            if process is None:
                continue
            root = process
            while root.parent_id and apm.get(root.parent_id) is not None:
                root = apm.get(root.parent_id)
            if root.process_id not in live_roots:
                live_roots.append(root.process_id)
        for process_id in live_roots:
            apm.kill(process_id, reason="daemon_shutdown")
        shutdown_deadline = time.monotonic() + max(
            1.0, min(float(os.getenv("GITGO_DAEMON_SHUTDOWN_GRACE_SECONDS", "15")), 60.0)
        )
        for entry in btw_entries:
            thread = entry.get("thread")
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=max(0.0, shutdown_deadline - time.monotonic()))
        for process_id in live_thread_ids:
            thread = apm._threads.get(process_id)
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=max(0.0, shutdown_deadline - time.monotonic()))
        storage_writers_alive = [
            process_id for process_id in live_thread_ids
            if (thread := apm._threads.get(process_id)) is not None and thread.is_alive()
        ]
        if storage_writers_alive:
            _emit_v2({
                "event": "storage_health",
                "storage": {
                    "level": "warning",
                    "reasons": ["daemon_shutdown_grace_exhausted"],
                    "message": (
                        "Task threads did not quiesce before shutdown; the OS will "
                        "close SQLite handles at process exit to avoid a close/write race."
                    ),
                    "process_ids": storage_writers_alive,
                },
            }, priority="immediate")
        hash_cache.flush()
        architecture.stop()
        if usability is not None:
            usability.stop()
        if storage_runtime is not None and not storage_writers_alive:
            storage_runtime.close()
        _release_pid_file(project)
        # v0.45: cleanup temp resources on shutdown
        if not storage_writers_alive:
            _cleanup_resources(str(session.workspace_path))
        _emit({"event": "daemon_stopped", "project": project.name})
        if os.environ.get("GITGO_OBSERVER_CAPTURE_DIR"):
            from backend.core.observer.recording import capture, close_process_recorder
            capture("runtime_stopped", {"project": project.name})
            close_process_recorder()
