"""AgentProcessManager — 进程树生命周期管理。

fork → wait → kill → reap。daemon 调用 fork；daemon loop 调 reap 回收孤儿。

SessionStore persists authoritative session state through SQLite + CAS.
"""

from __future__ import annotations

from backend.core.loop.lifecycle import TERMINAL, transition, execution_closeout, is_consumable_terminal

import hashlib
import json
import os
import sys
import threading
import time
from functools import wraps
from dataclasses import asdict
from backend.core.loop.capabilities import CapabilityLease
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING

from backend.core.loop.models import AgentProcess, ProcessStatus, RingLevel

if TYPE_CHECKING:
    from backend.core.loop.tools import ToolRegistry
    from backend.core.loop.session import AgentSession


def _serialized_admission(method):
    @wraps(method)
    def admit(self, *args, **kwargs):
        with self._state_condition:
            return method(self, *args, **kwargs)
    return admit


class ForkAdmissionError(RuntimeError):
    """A failed construction or an uncertain audit commit is not a runner."""

    def __init__(self, message, *, retained_process_ids=()):
        self.retained_process_ids = list(retained_process_ids)
        self.code = ("FORK_ADMISSION_COMMIT_UNKNOWN" if self.retained_process_ids
                     else "FORK_ADMISSION_FAILED")
        super().__init__(f"{self.code}: {message}")


class SessionExecutionActive(ValueError):
    code = 'SESSION_EXECUTION_ACTIVE'

    def __init__(self, process_id):
        self.process_id = process_id
        super().__init__(self.code)


class AgentProcessManager:
    """进程树管理器。daemon 之上的调度层。"""

    # 集成点：daemon 在启动时创建实例，workspace_dirty 处理前调 fork，
    # 定期调 reap 回收孤儿
    MAX_FORK_DEPTH = 2

    def __init__(self, max_concurrency: int = 4, *, worktree_manager=None, presentation=None,
                 project_snapshot_commit: str = ""):
        self.presentation = presentation
        self._processes: dict[str, AgentProcess] = {}
        self._sessions: dict[str, "AgentSession"] = {}
        self._slots = threading.BoundedSemaphore(max(1, max_concurrency))
        # A subprocess keeps its execution slot while awaiting helpers.
        self._subagent_slots = threading.BoundedSemaphore(max(5, max_concurrency))
        self._resource_condition = threading.Condition()
        # process_id -> (resources, mode).  Read-only workers may share the
        # same source paths; writers and snapshot reviewers remain exclusive.
        self._resource_claims: dict[str, tuple[set[str], str]] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._continuations: dict[str, tuple] = {}
        self._resume_queued: set[str] = set()
        self._continuation_lock = threading.RLock()
        self.on_process_idle = None
        self._state_condition = threading.Condition()
        self._state_version = 0
        self.worktree_manager = worktree_manager
        self.project_snapshot_commit = project_snapshot_commit
        self._worktree_lock = threading.RLock()

    @_serialized_admission
    def fork(self, parent_id: str | None, role: str,
             tool_registry: "ToolRegistry", max_steps: int,
             ring_level: RingLevel,
             context_snapshot: dict | None = None,
             task_description: str = "",
             task_id: str = "",
             workspace_path: str = "",
             provider_id: str = "",
             model_id: str = "",
             actor_kind: str = "worker",
             capability_profile_id: str = "text.only",
             capability_lease=None,
             task_kind: str = "answer",
             required_test_ids: list[str] | None = None,
             depends_on: list[str] | None = None,
             task_budget_limits: dict | None = None,
             runtime_preferences: dict | None = None,
             child_budget_request: dict | None = None,
             session_id: str = "",
             session: "AgentSession | None" = None,
             adopted_root_origin: dict | None = None) -> AgentProcess:
        """创建子进程。parent_id=None 时为 A 级 Agent (ring 0)。

        B 级（parent_id 非 None）初始为 WAITING，agent_step 真正启动时转 RUNNING，
        让 dashboard 能显示真实的 "pending" 状态。"""
        # Fork depth ≤ 2 检查
        if parent_id is not None:
            parent = self._processes.get(parent_id)
            if parent and (parent.role == "subagent" or (parent.parent_id is not None and not (
                    role == "subagent" and parent.actor_kind in {"worker", "reviewer"}
                    and (owner := self.get(parent.parent_id)) is not None
                    and owner.actor_kind == "supervisor" and not owner.parent_id))):
                raise ValueError(
                    f"Fork depth exceeds {self.MAX_FORK_DEPTH}. "
                    "Only a project subprocess can launch a nested temporary helper."
                )

        dependencies = list(dict.fromkeys(
            str(item) for item in (depends_on or []) if str(item)
        ))
        self._validate_dependencies(parent_id, dependencies)

        # B 级 Agent 的 context_snapshot 不能包含 contract 原文或完整 lessons
        if ring_level == RingLevel.RING_3 and context_snapshot:
            forbidden = {"contract_yaml", "lessons_full", "contract_raw"}
            if forbidden & set(context_snapshot.keys()):
                raise ValueError(
                    "B-level agent context must not contain raw contract "
                    "or full lessons. Use governance_brief summaries instead."
                )

        from backend.core.loop.runtime import AgentRuntimeFactory, RuntimeSpec

        if session is None and session_id:
            session = self._sessions.get(session_id)
            if session is None:
                raise ValueError(f"Session not found: {session_id}")

        if session is not None:
            self.validate_session_continuation(session)

        parent = self._processes.get(parent_id) if parent_id else None
        retained = (getattr(parent, "recovery", None) or {}).get("fork_admission_unknown_process_ids", [])
        if retained:
            raise ForkAdmissionError("Inspect the retained admission before allocating more work.",
                                     retained_process_ids=retained)
        if parent is not None and child_budget_request and child_budget_request.get("steps") is not None:
            max_steps = max(1, min(max_steps, int(child_budget_request["steps"])))
        context_snapshot = dict(context_snapshot or {})
        if parent is not None and "relationship_policy" not in context_snapshot:
            from backend.core.loop.coordination import relationship_policy
            relation = relationship_policy(
                owner_process_id=parent.process_id,
                depends_on=dependencies,
                continuation_process_id=(parent_id if session is not None else ""),
                required_for_parent_completion=bool(
                    dict(context_snapshot.get("task_contract") or {}).get(
                        "required_for_parent_completion", True,
                    )
                ),
                capability_profile_id=capability_profile_id,
                task_kind=task_kind,
            )
            context_snapshot["relationship_policy"] = relation
            contract_snapshot = dict(context_snapshot.get("task_contract") or {})
            contract_snapshot.setdefault("relationship_policy", relation)
            context_snapshot["task_contract"] = contract_snapshot
        budget_source = None
        if adopted_root_origin is not None:
            from .discussion_adoption import root_budget_source
            budget_source = root_budget_source(self, adopted_root_origin, task_id=task_id,
                session=session, parent_id=parent_id, actor_kind=actor_kind)
        if budget_source is not None:
            task_budget = budget_source.task_budget
            # Older root runners finalize without releasing the root account.
            # The validated terminal barrier allows closing it exactly once;
            # consumed calls/tokens remain charged and the lease never reopens.
            budget_source.budget_lease = task_budget.release_process(
                budget_source.process_id, status=budget_source.status.value)
            task_budget.reserve_agent()
        elif parent is not None and parent.task_budget is not None:
            task_budget = parent.task_budget
            task_budget.reserve_agent()
        else:
            from backend.core.loop.budget import TaskTreeBudget
            task_budget = TaskTreeBudget.create(
                task_id or parent_id or "unscoped-task", task_budget_limits,
            )

        process = None
        def discard_unpublished():
            # No caller can start this identity before fork publishes it. Keep
            # earlier leases/usage intact and remove only this factory receipt.
            released = None
            if process is not None:
                released = task_budget.release_process(process.process_id, status="cancelled")
                with process.session._mechanism_lock:
                    process.session.host_ledger[:] = [entry for entry in process.session.host_ledger
                        if not (entry.get("event") == "runtime_admission"
                                and entry.get("process_id") == process.process_id)]
            if not (released or {}).get("temporary"):
                task_budget.cancel_agent_reservation()

        try:
            # A child binds the task mechanism instance; never copy an effective
            # mode that could become stale while its parent keeps running.
            preferences = dict(runtime_preferences if runtime_preferences is not None
                               else getattr(parent, "runtime_preferences", {}))
            if parent is not None:
                from .mechanisms import owner
                preferences.pop("mechanisms", None)
                preferences.pop("manual_unit_ticket", None)
                # A child keeps its existing admitted escrow; it cannot mint
                # another root's 600-step schedule by inheriting preferences.
                preferences.pop('execution_step_schedule', None)
                preferences.pop("subagent_batches", None)
                preferences.pop("asset_execution", None)
                preferences["mechanism_owner_id"] = owner(parent).process_id
            process = AgentRuntimeFactory.create(
                RuntimeSpec(
                    role=role,
                    ring_level=ring_level,
                    tool_registry=tool_registry,
                    max_steps=max_steps,
                    parent_id=parent_id,
                    context_snapshot=context_snapshot,
                    task_description=task_description,
                    task_id=task_id,
                    workspace_path=workspace_path,
                    provider_id=provider_id,
                    model_id=model_id,
                    actor_kind=actor_kind,
                    capability_profile_id=capability_profile_id,
                    capability_lease=capability_lease,
                    task_kind=task_kind,
                    required_test_ids=tuple(required_test_ids or []),
                    task_budget=task_budget,
                    runtime_preferences=preferences,
                ),
                session=session,
            )
            process.budget_lease = task_budget.register_process(
                process.process_id,
                parent_id=parent_id,
                actor_kind=actor_kind,
                max_steps=max_steps,
                request=child_budget_request,
                temporary=role == "subagent",
            )
            if preferences.get('execution_step_schedule'):
                process.budget_lease = task_budget.configure_step_schedule(
                    process.process_id, preferences['execution_step_schedule'])
        except Exception:
            discard_unpublished()
            raise
        process.depends_on = dependencies
        process.workspace_root = (
            str(Path(workspace_path).resolve()) if workspace_path else ""
        )
        process._manager = self
        from backend.core.storage import StorageCommitUnknown
        try:
            # Ordinary forks keep pre-publication History and its failure
            # protection. Adopted root History waits for dispatch's complete
            # admission checkpoint, before any execution starts.
            if workspace_path and budget_source is None:
                history_workspace = (str(self.worktree_manager.repo_root)
                    if role == "subagent" and parent is not None and parent.parent_id
                    and self.worktree_manager is not None else workspace_path)
                self._record_fork_history(process, history_workspace)
        except StorageCommitUnknown as exc:
            # The history write may exist. Retain a visible, non-runnable
            # identity and its escrow; never claim that this admission rolled
            # back or retire the predecessor's obligation.
            from .lifecycle import block_uncertain_checkpoint
            block_uncertain_checkpoint(process)
            process.result = {"status": "failed", "code": "FORK_ADMISSION_COMMIT_UNKNOWN",
                "error": str(exc), "execution_state": "not_started",
                "metadata": {"automatic_replay_suppressed": True}}
            self._processes[process.process_id] = process
            self._sessions[process.session.session_id] = process.session
            if parent is not None:
                contract = dict((process.context_snapshot or {}).get("task_contract") or {})
                contract.update(task_kind=process.task_kind, allowed_tools=tool_registry.list_all(),
                    budget_lease=dict(process.budget_lease), admission_commit="unknown")
                parent.register_child_contract(process.process_id, contract)
                block_uncertain_checkpoint(parent)
                parent.recovery["fork_admission_unknown_process_ids"] = [process.process_id]
            self.notify_state_changed(process.process_id)
            raise ForkAdmissionError(str(exc), retained_process_ids=[process.process_id]) from exc
        except Exception as exc:
            discard_unpublished()
            raise ForkAdmissionError(str(exc)) from exc

        self._processes[process.process_id] = process
        self._sessions[process.session.session_id] = process.session
        if budget_source is not None:
            from .discussion_adoption import record_continuation
            record_continuation(process, budget_source)
            task_budget.resume_from_user()

        if parent is not None and not process.session.display_name:
            with parent.session._context_memo_lock:
                parent.session.worker_sequence += 1
                process.session.display_name = f"B{parent.session.worker_sequence}"
        return process

    def validate_session_continuation(self, session) -> None:
        """One validation shared by direct admission and complete DAG preflight."""
        terminal = {ProcessStatus.COMPLETED, ProcessStatus.FAILED,
                    ProcessStatus.TIMED_OUT, ProcessStatus.CANCELLED, ProcessStatus.KILLED,
                    ProcessStatus.ORPHANED}
        for process in self._processes.values():
            if process.session.session_id != session.session_id:
                continue
            # The runner may still be delivering its completion notice after
            # releasing the execution lock. That thread no longer owns a turn.
            if process.status not in terminal or process._run_lock.locked():
                raise SessionExecutionActive(process.process_id)

    @staticmethod
    def _record_fork_history(process, workspace_path):
        from backend.core.history import HistoryManager
        HistoryManager.set_workspace(workspace_path)
        HistoryManager.add_operation(
            'system', 'agent_forked', 'success',
            {'process_id': process.process_id, 'role': process.role,
             'ring_level': process.ring_level.value, 'parent_id': process.parent_id},
            correlation_id=process.process_id)

    def start(self, process_id: str, target, *, resources: list[str] | None = None,
              resource_mode: str = "exclusive", on_terminal=None, resume_target=None) -> None:
        """Run a child asynchronously under concurrency and resource bounds.

        ``shared`` claims can overlap each other.  ``exclusive`` claims conflict
        with either mode, giving development workers and reviewers stable
        workspace semantics without serialising independent read-only audits.
        """
        process = self._processes.get(process_id)
        if process is None:
            raise ValueError(f"Process not found: {process_id}")
        if process_id in self._threads and self._threads[process_id].is_alive():
            raise ValueError(f"Process already started: {process_id}")
        claims = set(resources or [])
        resource_mode = str(resource_mode).strip().lower()
        if resource_mode not in {"shared", "exclusive"}:
            raise ValueError("resource_mode must be shared or exclusive")
        if not process._run_lock.acquire(blocking=False):
            raise ValueError(f"Process execution active: {process_id}")
        if resume_target is not None:
            self._continuations[process_id] = (resume_target, list(claims), resource_mode, on_terminal)

        def run() -> None:
            process.lifecycle_finalized = False
            try:
                dependency_error = self._wait_for_dependencies(process)
                if dependency_error:
                    cancelled = process.cancellation_event.is_set()
                    transition(process, ProcessStatus.CANCELLED if cancelled else ProcessStatus.FAILED)
                    process.result = {
                        "process_id": process.process_id,
                        "status": "cancelled" if cancelled else "failed",
                        "error": dependency_error,
                        "code": "TASK_CANCELLED" if cancelled else "UPSTREAM_DEPENDENCY_FAILED",
                    }
                    return
                with (self._subagent_slots if process.role == "subagent" else self._slots):
                    if not self._acquire_resources(process, claims, resource_mode):
                        transition(process, ProcessStatus.CANCELLED)
                        process.result = {"process_id": process.process_id, "status": "cancelled",
                                          "error": "cancelled while waiting for resources", "code": "TASK_CANCELLED"}
                        return
                    result = target()
                    if (isinstance(result, dict) and not (
                            result.get("status") == "awaiting_user"
                            and process.status != ProcessStatus.AWAITING_USER)):
                        # A durable answer can arrive while the old child is
                        # retiring access. It owns the next state already.
                        process.result = result
            except Exception as exc:
                transition(process, ProcessStatus.FAILED)
                process.result = {"process_id": process.process_id, "status": "failed", "error": str(exc)}
            finally:
                try:
                    self._release_resources(process.process_id)
                    while True:
                        with process._coordination_lock:
                            if process.status == ProcessStatus.CANCELLING:
                                self._mark_cancelled(process)
                            self._release_terminal_budget(process)
                        # A cancellation can arrive while a parked outcome is
                        # being checkpointed. Publish a second, cancelled state
                        # if it arrived before this execution became idle.
                        if on_terminal is not None:
                            on_terminal()
                        with process._coordination_lock:
                            if process.status != ProcessStatus.CANCELLING:
                                process.lifecycle_finalized = True
                                break
                except Exception as exc:
                    process.lifecycle_finalized = False
                    transition(process, ProcessStatus.FAILED)
                    self._release_terminal_budget(process)
                    process.result = {"process_id": process.process_id, "status": "failed",
                        "code": "SESSION_CHECKPOINT_FAILED", "error": str(exc),
                        "metadata": {"durable_terminal_barrier": False, "automatic_replay_suppressed": True}}
                finally:
                    try:
                        if process.parent_id and process.lifecycle_finalized and process.status.value in TERMINAL:
                            owner = self.get(process.parent_id)
                            if owner is not None:
                                from .assignment_handoff import preserve_closed_scope
                                try:
                                    preserve_closed_scope(self, owner, process)
                                except Exception as exc:
                                    process.runtime_preferences["draft_preservation_error"] = {
                                        "code": getattr(exc, "code", "ASSIGNMENT_HANDOFF_DRAFT_UNAVAILABLE"),
                                        "message": str(exc)}
                        self.notify_state_changed(process.process_id)
                    finally:
                        process._run_lock.release()
                    if process.status.value in TERMINAL:
                        with self._continuation_lock:
                            self._continuations.pop(process_id, None)
                    if self.on_process_idle is not None:
                        try:
                            self.on_process_idle(process)
                        except Exception as exc:
                            process.runtime_preferences["mechanism_resume_blocked"] = str(exc)
                            self.notify_state_changed(process.process_id)

        thread_target = run
        if sys.platform == "darwin":
            from backend.core.macos_broker_client import bind_worker
            thread_target = bind_worker(run)
        thread = threading.Thread(
            target=thread_target, name=f"gitgo-agent-{process_id[:8]}", daemon=True,
        )
        self._threads[process_id] = thread
        try:
            thread.start()
        except Exception:
            process._run_lock.release()
            raise

    def has_continuation(self, process_id: str) -> bool:
        """A live runner descriptor is scheduling data, never restored authority."""
        return process_id in self._continuations

    def resume_child(self, process_id: str, instruction: str = "") -> None:
        """Re-enter the original lifecycle after its cleanup/checkpoint finishes."""
        process = self._processes.get(process_id)
        descriptor = self._continuations.get(process_id)
        if process is None or not process.parent_id or descriptor is None:
            raise ValueError("CHILD_CONTINUATION_UNAVAILABLE")
        with self._continuation_lock:
            if process_id in self._resume_queued:
                return
            self._resume_queued.add(process_id)
            previous = self._threads.get(process_id)

        def resume():
            queued = True
            try:
                if previous is not None:
                    previous.join()
                if process.cancellation_event.is_set() or process.status != ProcessStatus.RUNNING:
                    return
                target, resources, mode, terminal = descriptor
                with self._continuation_lock:
                    self._resume_queued.discard(process_id)
                    queued = False
                    process.runtime_preferences.pop("mechanism_resume_blocked", None)
                    self.start(process_id, lambda: target(instruction), resources=resources,
                               resource_mode=mode, on_terminal=terminal, resume_target=target)
            except Exception as exc:
                process.runtime_preferences["mechanism_resume_blocked"] = str(exc)
                self.notify_state_changed(process_id)
            finally:
                if queued:
                    with self._continuation_lock:
                        self._resume_queued.discard(process_id)

        try:
            thread_target = resume
            if sys.platform == "darwin":
                from backend.core.macos_broker_client import bind_worker
                thread_target = bind_worker(resume)
            threading.Thread(target=thread_target, name=f"gitgo-resume-{process_id[:8]}", daemon=True).start()
        except Exception:
            with self._continuation_lock:
                self._resume_queued.discard(process_id)
            raise

    def register_thread(self, process_id: str, thread: threading.Thread) -> None:
        """Register a root task thread so recursive cancellation can await it."""
        self._threads[process_id] = thread

    def is_executing(self, process_id: str) -> bool:
        """Observe owned execution, separately from a persisted lifecycle label."""
        thread = self._threads.get(process_id)
        return bool(thread is not None and thread.is_alive())

    def register_restored(self, process: AgentProcess) -> None:
        """Publish a checkpoint-rebuilt process without creating new authority."""
        if process.process_id in self._processes:
            raise ValueError(f"Process already registered: {process.process_id}")
        # Historical process checkpoints can address one continuing session.
        # Keep one live session object (and one mechanism fence) for that identity.
        existing_session = self._sessions.get(process.session.session_id)
        if existing_session is not None:
            process.session = existing_session
        from backend.core.loop.runtime import AgentRuntimeFactory
        AgentRuntimeFactory.assert_valid(process)
        if process.task_budget is not None:
            process.budget_lease = dict(
                process.task_budget.snapshot()
                .get("process_leases", {})
                .get(process.process_id, {})
            )
        self._processes[process.process_id] = process
        self._sessions[process.session.session_id] = process.session
        process._manager = self
        self.notify_state_changed(process.process_id)

    def children_of(self, parent_id: str) -> list[AgentProcess]:
        return sorted(
            (item for item in self._processes.values() if item.parent_id == parent_id),
            key=lambda item: item.created_at,
        )

    def list_processes(self) -> list[AgentProcess]:
        with self._state_condition:
            return list(self._processes.values())

    @staticmethod
    def owns_child(supervisor: AgentProcess, child: AgentProcess | None) -> bool:
        """Accept direct or explicitly inherited same-session child authority."""
        if child is None:
            return False
        if child.parent_id == supervisor.process_id:
            return True
        child_ids, contracts, _reviews = supervisor.coordination_snapshot()
        return child.process_id in child_ids and child.process_id in contracts

    def inherit_terminal_coordination(
        self, successor: AgentProcess, predecessor: AgentProcess,
    ) -> None:
        """Carry the predecessor's direct B outcomes into a same-session root.

        Historical children remain discoverable through the project process index
        and may be adopted explicitly by contract.  Re-copying already inherited
        children on every public turn makes ownership grow transitively without
        bound and pollutes the new task's completion and presentation state.
        """
        if successor.parent_id is not None or predecessor.parent_id is not None:
            raise ValueError("coordination inheritance is root-to-root only")
        if successor.session.session_id != predecessor.session.session_id:
            raise ValueError("coordination inheritance requires the same session")
        child_ids, contracts, reviews = predecessor.coordination_snapshot()
        direct_child_ids = [
            child_id for child_id in child_ids
            if not (contracts.get(child_id) or {}).get("subagent_owner_contract") and (
                (self.get(child_id) is not None
                 and self.get(child_id).parent_id == predecessor.process_id)
                or not dict(contracts.get(child_id) or {}).get("inherited_from_process_id")
            )
        ]
        with successor._coordination_lock:
            successor.child_ids = list(dict.fromkeys(
                [*successor.child_ids, *direct_child_ids]
            ))
            successor.delegated_contracts.update({
                child_id: {**contract,
                    "inherited_from_process_id": predecessor.process_id,
                    "historical_required": bool(contract.get("required_for_parent_completion", True)),
                    "required_for_parent_completion": False}
                for child_id, contract in contracts.items()
                if child_id in direct_child_ids
            })
            successor.child_reviews.update({
                child_id: review for child_id, review in reviews.items()
                if child_id in direct_child_ids
            })
        successor.runtime_preferences["predecessor_process_id"] = predecessor.process_id

    def downstream_of(self, process_id: str) -> list[AgentProcess]:
        return sorted(
            (item for item in self._processes.values() if process_id in item.depends_on),
            key=lambda item: item.created_at,
        )

    def _validate_dependencies(
        self, parent_id: str | None, dependencies: list[str],
    ) -> None:
        if dependencies and parent_id is None:
            raise ValueError("root supervisors cannot declare sibling dependencies")
        for upstream_id in dependencies:
            upstream = self._processes.get(upstream_id)
            if upstream is None:
                raise ValueError(f"dependency process not found: {upstream_id}")
            if upstream.parent_id != parent_id:
                raise ValueError("DAG dependencies must share one supervisor owner")

    def resolve_retained_dependencies(self, owner: AgentProcess, dependencies: list[str]) -> list[str]:
        """Resolve existing obligations through Host-admitted remaining-work successors.

        This changes execution references, not the logical dependency. A new
        follow-up is unrelated work and cannot substitute for its predecessor.
        Readiness still belongs to _wait_for_dependencies and worktree sealing.
        """
        _, contracts, _ = owner.coordination_snapshot()
        resolved = []
        for dependency_id in dependencies:
            current_id = dependency_id
            seen = set()
            while True:
                if current_id in seen:
                    raise ValueError("CONTINUATION_DEPENDENCY_INVALID: supersession cycle")
                seen.add(current_id)
                current = self.get(current_id)
                contract = contracts.get(current_id)
                if not self.owns_child(owner, current) or contract is None:
                    raise ValueError("CONTINUATION_DEPENDENCY_INVALID: retained dependency must remain owned")
                next_id = contract.get("superseded_by")
                if not next_id:
                    break
                successor = self.get(next_id)
                next_contract = contracts.get(next_id) or {}
                provenance = next_contract.get("continuation") or {}
                if (not self.owns_child(owner, successor)
                        or next_contract.get("supersedes_process_id") != current_id
                        or provenance.get("source_process_id") != current_id
                        or provenance.get("source_task_id") != (current.active_task_id or current_id)):
                    raise ValueError("CONTINUATION_DEPENDENCY_INVALID: successor lacks matching owned Host provenance")
                if provenance.get("mode") != "remaining" or provenance.get("retained_obligations") is not True:
                    break  # A follow-up does not retire this dependency's original result.
                if not is_consumable_terminal(current, self):
                    raise ValueError("CONTINUATION_DEPENDENCY_CLOSEOUT_PENDING: predecessor has not reliably closed")
                current_id = next_id
            if current_id not in resolved:
                resolved.append(current_id)
        return resolved

    def _wait_for_dependencies(self, process: AgentProcess) -> str:
        """Wait at a Host boundary without consuming an Agent concurrency slot."""
        if not process.depends_on:
            return ""
        from .assignment_handoff import dependency_handoff
        from .coordination import coordination_block_reason
        active = {
            ProcessStatus.RUNNING, ProcessStatus.WAITING,
            ProcessStatus.AWAITING_USER, ProcessStatus.CANCELLING,
            ProcessStatus.RESUME_AVAILABLE,
            ProcessStatus.RECOVERY_REVIEW_REQUIRED, ProcessStatus.RECOVERING,
        }
        owner = self._processes.get(process.parent_id or "")
        while True:
            with self._state_condition:
                state_version = self._state_version
            if process.cancellation_event.is_set():
                return "cancelled while waiting for upstream dependencies"
            # The owner's version approval may be mid-checkpoint. The scheduler
            # notification lock must be available while that checkpoint settles.
            try:
                pinned = [dependency_handoff(self, owner, item) for item in process.depends_on]
            except ValueError as exc:
                return str(exc)
            ready = not any(item and item.get("pending") for item in pinned)
            if ready:
                dependency_ids = [follow["process_id"] if follow else pid
                                  for pid, follow in zip(process.depends_on, pinned)
                                  if not follow or not follow.get("returned")]
                upstream = [self._processes.get(pid) for pid in dependency_ids]
                missing = [pid for pid, item in zip(dependency_ids, upstream) if item is None]
                if missing:
                    return "upstream dependency disappeared: " + ", ".join(missing)
                failed_closeout = [
                    item.process_id for item in upstream if item is not None
                    and execution_closeout(item, self)["closeout_state"] == "failed"
                ]
                if failed_closeout:
                    return "upstream dependency closeout failed: " + ", ".join(failed_closeout)
                ready = all(item.status not in active and is_consumable_terminal(item, self)
                            for item in upstream)
                if ready:
                    failed = [item.process_id for item in upstream if item.status != ProcessStatus.COMPLETED]
                    if failed:
                        return "upstream dependency did not complete: " + ", ".join(failed)
                    ready = not coordination_block_reason(process)
            with self._state_condition:
                if self._state_version != state_version:
                    continue
                if not ready:
                    self._state_condition.wait(timeout=0.5)
                    continue
                return ""

    def wait_for_interface_decision(self, process: AgentProcess) -> None:
        """Park at a provider-safe boundary; reuse the task deadline and wake source.

        A pending proposal is neither rejected work nor permission to seal it.
        The owner decides; cancellation and task budget remain authoritative.
        """
        from .coordination import pending_source_interface_decisions
        from .llm import StreamCancelledError
        if not pending_source_interface_decisions(process):
            return
        transition(process, ProcessStatus.WAITING)
        self.notify_state_changed(process.process_id)
        try:
            with self._state_condition:
                while pending_source_interface_decisions(process):
                    if process.cancellation_event.is_set():
                        raise StreamCancelledError("cancelled while awaiting interface decision")
                    if process.task_budget is not None:
                        process.task_budget.check_deadline()
                    self._state_condition.wait(timeout=0.25)
        finally:
            if process.status == ProcessStatus.WAITING:
                transition(process, ProcessStatus.RUNNING)
            self.notify_state_changed(process.process_id)

    def dependency_order(self, process_ids: list[str], *, owner=None) -> list[AgentProcess]:
        """Return deterministic topological order or reject an invalid graph."""
        selected = set(process_ids)
        nodes = {item: self._processes.get(item) for item in selected}
        missing = sorted(item for item, value in nodes.items() if value is None)
        if missing:
            raise ValueError("process not found: " + ", ".join(missing))
        edges = {}
        for item, node in nodes.items():
            deps = list(node.depends_on)
            if owner is not None:
                from .assignment_handoff import dependency_handoff
                resolved = []
                for dep in deps:
                    handoff = dependency_handoff(self, owner, dep)
                    if handoff and handoff.get("pending"):
                        raise ValueError("ASSIGNMENT_HANDOFF_DELIVERY_PENDING: upstream version needs durable acceptance")
                    if not handoff or not handoff.get("returned"):
                        resolved.append(handoff["process_id"] if handoff else dep)
                deps = resolved
            edges[item] = set(deps) & selected
        indegree = {item: len(deps) for item, deps in edges.items()}
        ready = sorted(item for item, degree in indegree.items() if degree == 0)
        ordered: list[AgentProcess] = []
        while ready:
            current = ready.pop(0)
            ordered.append(nodes[current])
            for downstream in sorted(selected):
                if current not in edges[downstream]:
                    continue
                indegree[downstream] -= 1
                if indegree[downstream] == 0:
                    ready.append(downstream)
                    ready.sort()
        if len(ordered) != len(selected):
            raise ValueError("DAG contains a cycle")
        return ordered

    def dependency_closure(self, process: AgentProcess) -> list[AgentProcess]:
        from .assignment_handoff import dependency_handoff
        selected: set[str] = set()
        stack = list(process.depends_on)
        owner = self._processes.get(process.parent_id or "")
        while stack:
            process_id = stack.pop()
            handoff = dependency_handoff(self, owner, process_id)
            if handoff:
                if handoff.get("pending"):
                    raise ValueError("ASSIGNMENT_HANDOFF_DELIVERY_PENDING: upstream version needs durable acceptance")
                if handoff.get("returned"):
                    continue
                process_id = handoff["process_id"]
            if process_id in selected:
                continue
            upstream = self._processes.get(process_id)
            if upstream is None:
                raise ValueError(f"dependency process not found: {process_id}")
            selected.add(process_id)
            stack.extend(upstream.depends_on)
        return self.dependency_order(list(selected), owner=owner) if selected else []

    def returned_dependency_outcomes(self, process: AgentProcess, upstream: list[AgentProcess]) -> list[dict]:
        from .assignment_handoff import dependency_handoff
        owner = self._processes.get(process.parent_id or "")
        outcomes = []
        dependencies = dict.fromkeys(dependency for node in [*upstream, process] for dependency in node.depends_on)
        for dependency_id in dependencies:
            handoff = dependency_handoff(self, owner, dependency_id) or {}
            if result := handoff.get("returned"):
                outcomes.append({
                    "process_id": handoff["process_id"],
                    "source_process_id": dependency_id,
                    "task_id": owner.active_task_id,
                    "status": "accepted",
                    "result_commit": result["commit"],
                    "draft_id": result["draft_id"],
                })
        return outcomes

    def accepted_workspace_basis(self, owner: AgentProcess) -> dict:
        """Resolve the immutable workspace already promoted for the current task."""
        if self.worktree_manager is None:
            return {}
        from .promotion import read_promotion
        from .worktree import WorktreeError

        _, record = read_promotion(self.worktree_manager, owner.active_task_id or owner.process_id)
        if not record:
            return {}
        snapshot = record.get("snapshot_commit")
        commit = record.get("result_commit")
        if record.get("state") != "committed" or not snapshot or not commit:
            raise WorktreeError("Reconcile the pending workspace promotion before using it for follow-up work.")
        return {"snapshot_commit": snapshot, "result_commit": commit} if commit != snapshot else {}

    def materialize_process_worktree(
        self, process: AgentProcess, *, review_target_id: str = "",
        continue_process_id: str = "",
    ) -> str:
        """Attach a deterministic isolated checkout after DAG admission."""
        if self.worktree_manager is None:
            return process.worktree_path or process.workspace_root
        from backend.core.loop.worktree import WorktreeError, WorktreeLease

        with self._worktree_lock:
            owner = self._processes.get(process.parent_id or "")
            if owner is None:
                raise WorktreeError("isolated child has no supervisor owner")
            if review_target_id:
                target = self._processes.get(review_target_id)
                commit = str((target.worktree if target else {}).get("result_commit") or "")
                if not commit:
                    raise WorktreeError("review target has no sealed worktree result")
                lease = self.worktree_manager.create(
                    process_id=process.process_id,
                    task_id=process.active_task_id,
                    mode="review",
                    review_commit=commit,
                    context_refs=dict(
                        process.read_context_snapshot()[0].get("context_refs", {}) or {}
                    ),
                )
            else:
                snapshot = str((owner.worktree or {}).get("snapshot_commit") or "")
                nested_helper = process.role == "subagent" and bool(owner.parent_id)
                if nested_helper and (not owner.worktree.get("isolated") or owner.worktree.get("state") != "leased"
                        or owner.worktree_path != owner.worktree.get("path")):
                    raise WorktreeError("A nested patch requires the subprocess's live isolated checkout.")
                upstream = self.dependency_closure(process)
                commits = [item["result_commit"] for item in self.returned_dependency_outcomes(process, upstream)]
                commits.extend(
                    str((item.worktree or {}).get("own_commit") or "")
                    for item in upstream
                )
                previous = self._processes.get(continue_process_id) if continue_process_id else None
                if (owner.delegated_contracts.get(continue_process_id) or {}).get("returned_assignment"):
                    raise WorktreeError("ASSIGNMENT_HANDOFF_STALE: the supervisor owns the remaining assignment")
                if continue_process_id and (
                    not self.owns_child(owner, previous) or previous.session is not process.session
                    or previous.status not in {ProcessStatus.FAILED, ProcessStatus.TIMED_OUT, ProcessStatus.CANCELLED}
                    or (self._threads.get(previous.process_id) and self._threads[previous.process_id].is_alive())
                ):
                    raise WorktreeError("CONTINUATION_EXECUTION_ACTIVE: retained work requires an owned, finished execution of this session")
                assignment = owner.delegated_contracts.get(process.process_id) or {}
                accepted_basis = assignment.get("accepted_workspace_basis") or {}
                base_snapshot = snapshot or self.project_snapshot_commit
                if accepted_basis and (accepted_basis["snapshot_commit"] != base_snapshot or commits):
                    raise WorktreeError("The pinned accepted workspace version does not match the task snapshot or dependencies.")
                draft = assignment.get("assignment_draft")
                continuation = assignment.get("continuation") or {}
                targets = None
                if previous and continuation.get("scope_change_id"):
                    prior = owner.delegated_contracts.get(previous.process_id) or {}
                    prior_lineage = prior.get("continuation") or {}
                    if (prior.get("superseded_by") != process.process_id or
                            not is_consumable_terminal(previous, self) or
                            any(continuation.get(key) != prior_lineage.get(key) for key in ("draft_id", "scope_change_id")) or
                            assignment.get("target_files") != prior.get("target_files")):
                        raise WorktreeError("ASSIGNMENT_HANDOFF_BASIS_CHANGED: the resumed execution lost its retained scope")
                    targets = list(assignment["target_files"])
                elif previous and previous.worktree.get("state") == "scope_blocked":
                    from .asset_maintenance import AssetMaintenance, asset_retry_scope

                    prior = owner.delegated_contracts.get(previous.process_id) or {}
                    binding = process.runtime_preferences.get("asset_execution")
                    targets = asset_retry_scope(previous, binding, prior)
                    if (not targets or assignment.get("target_files") != targets
                            or prior.get("superseded_by") != process.process_id
                            or continuation.get("mode") != "remaining"
                            or not is_consumable_terminal(previous, self)):
                        raise WorktreeError("CONTINUATION_SCOPE_MISMATCH: the previous asset scope could not be retained")
                    assets = AssetMaintenance(self.worktree_manager.storage)
                    _, records = assets.load()
                    assets.require_binding(assets.asset(records, binding["asset_id"]), process, binding)
                if draft:
                    from .assignment_handoff import verify_reassignment
                    with owner._context_lock, owner._coordination_lock:
                        verify_reassignment(self, owner, process, draft)
                lease = self.worktree_manager.create(
                    process_id=process.process_id,
                    task_id=process.active_task_id,
                    snapshot_commit="" if nested_helper else base_snapshot,
                    upstream_commits=[item for item in commits if item],
                    accepted_commit=accepted_basis.get("result_commit", ""),
                    mode="write",
                    resume_from=WorktreeLease.from_dict(previous.worktree) if previous else None,
                    assignment_draft=draft,
                    **({"snapshot_source": Path(owner.worktree_path)} if nested_helper else {}),
                    **({"continuation_target_files": targets} if targets is not None else {}),
                    context_refs=dict(
                        process.read_context_snapshot()[0].get("context_refs", {}) or {}
                    ),
                )
                if not snapshot and not nested_helper:
                    owner.worktree = {
                        **dict(owner.worktree or {}),
                        "snapshot_commit": lease.snapshot_commit,
                        "base_commit": lease.base_commit,
                        "state": "task_snapshot",
                        "isolated": False,
                    }
            process.worktree = lease.to_dict()
            process.worktree_path = lease.path
            return lease.path

    def resume_process_worktree(self, process: AgentProcess) -> str:
        """Validate and reuse this parked execution's lease without resnapshotting."""
        from backend.core.loop.worktree import WorktreeError, WorktreeLease
        manager = self.worktree_manager
        if manager is None:
            raise WorktreeError("worktree runtime is unavailable")
        with self._worktree_lock:
            state = manager.storage.load_worktree_state(process.process_id)
            lease = WorktreeLease.from_dict(state or {}) if state else None
            previous = process.worktree or {}
            if (lease is None or lease.state not in {"leased", "review_ready"}
                    or lease.process_id != process.process_id
                    or previous.get("task_id") != process.active_task_id
                    or (lease.task_id is not None and lease.task_id != process.active_task_id)
                    or Path(lease.root_workspace).resolve() != manager.repo_root.resolve()
                    or Path(lease.path).resolve() != manager._target_path(manager._safe_id(process.process_id)).resolve()
                    or any(state.get(key) != previous.get(key)
                            for key in ("worktree_id", "process_id", "path", "mode", "snapshot_commit", "base_commit"))
                    or (state.get("accepted_commit") or "") != (previous.get("accepted_commit") or "")):
                raise WorktreeError("parked worktree lease is missing or changed")
            if not manager.verify(lease).get("valid"):
                raise WorktreeError("parked worktree is no longer valid")
            # The worktrees table deliberately leaves its task FK null when
            # creation precedes the first session checkpoint. The same live
            # process and its original lease still own the stable task id.
            lease.task_id = process.active_task_id
            # The macOS verifier pins the repository and its worktree metadata
            # directly. The generic Git command backend is unavailable there.
            if not lease.macos_binding:
                common = manager._git_text(Path(lease.path), "rev-parse", "--git-common-dir")
                expected = manager._git_text(manager.repo_root, "rev-parse", "--git-common-dir")
                if ((Path(lease.path) / common).resolve()
                        != (manager.repo_root / expected).resolve()):
                    raise WorktreeError("parked worktree belongs to a different repository")
            process.worktree = lease.to_dict()
            process.worktree_path = lease.path
            return lease.path

    def seal_process_worktree(self, process: AgentProcess) -> dict:
        if self.worktree_manager is None or not process.worktree.get("isolated"):
            return dict(process.worktree or {})
        if process.worktree.get("mode") != "write":
            return dict(process.worktree)
        from backend.core.loop.worktree import WorktreeLease

        with self._worktree_lock:
            try:
                from .validation_evidence import pinned_inputs
                lease = WorktreeLease.from_dict(process.worktree)
                lease.input_dependencies = pinned_inputs(process)
                owner = self.get(process.parent_id) if process.parent_id else None
                contract = (owner.delegated_contracts.get(process.process_id) or {}) if owner else {}
                bounded = (process.role == "subagent" or process.runtime_preferences.get("asset_execution")
                           or (contract.get("continuation") or {}).get("scope_change_id"))
                targets = contract["target_files"] if bounded else None
                lease = self.worktree_manager.seal(lease, target_files=targets) if targets is not None else (
                    self.worktree_manager.seal(lease))
            except Exception:
                # seal() persists privacy_blocked/failed before raising.  Keep
                # the live DTO aligned with that authoritative row so the
                # terminal event and Dashboard cannot continue to show leased.
                durable = self.worktree_manager.storage.load_worktree_state(
                    process.process_id
                )
                if durable:
                    process.worktree = dict(durable)
                raise
            process.worktree = lease.to_dict()
            return dict(process.worktree)

    def read_sealed_artifact(
        self, supervisor: AgentProcess, process_id: str, path: str, *,
        sha256: str = "", offset: int = 0, max_chars: int = 24000, expected_commit: str = "",
    ) -> dict:
        """Read an owned child's immutable result without exposing worktree paths."""
        if self.worktree_manager is None:
            raise ValueError("isolated worktree runtime is unavailable")
        child = self._processes.get(process_id)
        if not self.owns_child(supervisor, child):
            raise PermissionError("artifact process must be an owned child task")
        worktree = dict(child.worktree or {})
        if worktree.get("state") not in {"sealed", "disposed"}:
            raise ValueError("child result is not sealed")
        commit = str(worktree.get("result_commit") or "")
        if not commit:
            raise ValueError("child result commit is missing")
        if expected_commit and expected_commit != commit:
            from .assignment_handoff import AssignmentHandoffError
            raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_VERSION_CHANGED", "Select the current sealed result.")
        return {
            "process_id": child.process_id,
            **self.worktree_manager.read_artifact(
                commit, path, sha256=sha256, offset=offset,
                max_chars=max_chars,
            ),
        }

    def dispose_process_worktree(
        self, process: AgentProcess, *, keep_ref: bool = True,
    ) -> dict:
        if self.worktree_manager is None or not process.worktree.get("path"):
            return dict(process.worktree or {})
        from backend.core.loop.worktree import WorktreeLease

        with self._worktree_lock:
            lease = self.worktree_manager.dispose(
                WorktreeLease.from_dict(process.worktree), keep_ref=keep_ref,
            )
            process.worktree = lease.to_dict()
            return dict(process.worktree)

    def promote_process_results(
        self, supervisor: AgentProcess, process_ids: list[str], *, file_service_args: dict | None = None,
    ) -> dict:
        """Promote an approved DAG closure into the user's working repository."""
        if self.worktree_manager is None:
            raise ValueError("isolated worktree runtime is unavailable")
        selected: set[str] = set()
        for process_id in process_ids:
            child = self._processes.get(process_id)
            if not self.owns_child(supervisor, child):
                raise ValueError("promotion may reference only owned child tasks")
            selected.add(process_id)
            selected.update(item.process_id for item in self.dependency_closure(child))
        ordered = self.dependency_order(list(selected), owner=supervisor)
        from backend.core.loop.worktree import WorktreeLease
        from .assignment_handoff import (
            AssignmentHandoffError, current_versioned_review, recorded_scope_change, requires_versioned_review, subagent_scope_digest,
        )
        code_nodes = []
        evidence_nodes = []
        for item in ordered:
            if recorded_scope_change(supervisor, item.process_id):
                raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_SCOPE_RETIRED",
                                             "Only the successor can deliver the still-authorized work.")
            if item.status != ProcessStatus.COMPLETED:
                raise ValueError(f"process is not completed: {item.process_id}")
            if not is_consumable_terminal(item, self):
                raise ValueError(f"process closeout is not finalized: {item.process_id}")
            review = (supervisor.child_reviews or {}).get(item.process_id, {})
            if review.get("verdict") != "approved":
                raise AssignmentHandoffError(
                    "CHILD_REVIEW_REQUIRED",
                    "Inspect and explicitly approve the child's current result before applying its changes.",
                    details={"process_id": item.process_id},
                )
            if item.role == "subagent":
                if item.worktree.get("promoted"):
                    raise AssignmentHandoffError("SUBAGENT_RESULT_ALREADY_APPLIED", "Use the existing delivery receipt.")
                if supervisor.cancellation_event.is_set():
                    raise AssignmentHandoffError("SUBAGENT_CANCELLED", "The parent task was cancelled.")
                if (supervisor.delegated_contracts.get(item.process_id) or {}).get("subagent_owner_contract") != subagent_scope_digest(supervisor):
                    raise AssignmentHandoffError("SUBAGENT_RESULT_STALE", "The helper's parent scope changed.")
            if (requires_versioned_review(supervisor, item)
                    and not current_versioned_review(supervisor, item, review)):
                raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_VERSION_CHANGED",
                                             "Review the current sealed result and assignment before delivery.")
            worktree = dict(item.worktree or {})
            if not worktree.get("isolated") and not worktree.get("worktree_id"):
                # Answer/plan/governance dependencies contribute reviewed
                # evidence, not an invented code checkout. Never waive sealing
                # for a code worker or an actual workspace mutation.
                writes = any(receipt.get("succeeded") and receipt.get("effect") == "workspace_write"
                             for receipt in item.tool_receipts)
                if writes or (item.task_kind == "action" and item.capability_profile_id == "development.workspace"):
                    raise ValueError(f"workspace-changing process has no sealed result: {item.process_id}")
                evidence_nodes.append(item)
                continue
            if not WorktreeLease.from_dict(worktree).has_promotable_result:
                raise ValueError(f"process has no sealed result: {item.process_id}")
            code_nodes.append(item)
        snapshots = {str(item.worktree.get("snapshot_commit") or "") for item in code_nodes}
        snapshots.discard("")
        if len(snapshots) != 1:
            raise ValueError("promotion nodes do not share one task snapshot")
        commits = [str(item.worktree.get("own_commit") or "") for item in code_nodes]
        from contextlib import nullcontext
        from .asset_maintenance import AssetMaintenance, AssetMaintenanceError
        asset_nodes = [item for item in code_nodes if item.runtime_preferences.get("asset_execution")]
        if asset_nodes and len(code_nodes) != 1:
            raise AssetMaintenanceError("ASSET_DELIVERY_REQUIRED", "Apply the maintained asset in its own delivery.")
        assets = AssetMaintenance(self.worktree_manager.storage) if asset_nodes else None
        with self._worktree_lock, (assets.fence() if assets else nullcontext()):
            from .assignment_handoff import verify_returned_inputs
            for item in code_nodes:
                verify_returned_inputs(self, supervisor, item)
            snapshot, _ = supervisor.read_context_snapshot()
            service_args = {"_lesson_context": {"project_name": str(snapshot.get("project_name") or ""),
                "state_home": str(self.worktree_manager.storage.paths.state_home),
                "task_id": str(supervisor.active_task_id or supervisor.process_id), "process_id": supervisor.process_id,
                "session_id": supervisor.session.session_id,
                "feedback_in_provider_input": __import__("backend.core.knowledge.feedback", fromlist=["exposed_ids"]).exposed_ids(supervisor)},
                **(file_service_args or {})}
            promotion_args = dict(
                file_service_args=service_args,
                snapshot_commit=next(iter(snapshots)),
                ordered_commits=[item for item in commits if item],
                promotion_id=supervisor.active_task_id or supervisor.process_id,
                input_dependencies=[{**dependency, "process_id": item.process_id}
                                    for item in code_nodes
                                    for dependency in (item.worktree.get("input_dependencies") or [])
                                    if dependency["path"] not in item.worktree.get("changed_files", [])],
                artifact_paths=[path for item in code_nodes
                                for path in supervisor.delegated_contracts.get(item.process_id, {}).get("target_files", [])],
            )
            result = (assets.promote(asset_nodes[0], self.worktree_manager, **promotion_args)
                      if assets else self.worktree_manager.promote(**promotion_args))
            try:
                from backend.core.dependency_graph import (
                    build_dependency_graph, dependency_graph_affected_by,
                )
                if dependency_graph_affected_by(result.get("changed_files", [])):
                    graph = build_dependency_graph(self.worktree_manager.repo_root)
                    result["dependency_graph"] = {
                        "updated": True,
                        "nodes": len(getattr(graph, "file_fingerprints", {}) or {}),
                        "edges": len(getattr(graph, "edges", {}) or {}),
                    }
                else:
                    result["dependency_graph"] = {
                        "updated": True,
                        "rebuild_required": False,
                        "reason": "no_graph_relevant_changes",
                    }
            except Exception as exc:
                # Code promotion has already completed. Keep this
                # separate, explicit governance health signal instead of
                # pretending the dependency graph was refreshed.
                result["dependency_graph"] = {
                    "updated": False,
                    "error": str(exc),
                }
            from backend.core.loop.worktree import WorktreeLease
            for item in code_nodes:
                if item.worktree.get("promoted"):
                    continue
                lease = self.worktree_manager.mark_promoted(
                    WorktreeLease.from_dict(item.worktree), result_commit=result["result_commit"],
                )
                item.worktree = lease.to_dict()
            return {**result, "process_ids": [item.process_id for item in code_nodes],
                    "verified_dependency_ids": [item.process_id for item in evidence_nodes]}

    def send_instruction(self, process_id: str, content: str, *, durable=False, message_id="", coordination=False) -> dict:
        process = self._processes.get(process_id)
        if process is None or process.mailbox is None:
            return {"accepted": False, "error": "process not found"}
        enqueue = (process.mailbox.enqueue_coordination_update if coordination else process.mailbox.enqueue_instruction)
        if durable:
            store = getattr(self, "session_store", None)
            if store is None:
                return {"accepted": False, "error": "FEEDBACK_PERSISTENCE_UNAVAILABLE",
                        "effect_state": "not_committed"}
            from .mechanism_lifecycle import fence
            from backend.core.storage import StorageCommitUnknown
            message, previous = None, None
            try:
                with fence(process), process.session._mechanism_lock, process._coordination_lock, process.mailbox.admission():
                    previous = process.mailbox.get(message_id) if message_id else None
                    if (process.recovery or {}).get("checkpoint_commit") == "unknown":
                        return {"accepted": False, "error": "FEEDBACK_RECOVERY_REQUIRED",
                                "automatic_replay_suppressed": True}
                    if previous is None and process.status not in {ProcessStatus.RUNNING, ProcessStatus.WAITING, ProcessStatus.AWAITING_USER}:
                        return {"accepted": False, "error": "PROCESS_NOT_RUNNING:" + process.status.value}
                    try:
                        message = enqueue(content, message_id=message_id)
                        if previous is None:
                            store.save_process_checkpoint(process)
                        # A known Host identity is already in the recipient's
                        # durable mailbox. Do not turn a replay into another
                        # write, or report that old delivery failed if storage
                        # happens to be unavailable while returning its receipt.
                    except Exception as exc:
                        if message is not None and previous is None and not isinstance(exc, StorageCommitUnknown):
                            process.mailbox.retract_uncommitted(message.message_id)
                        raise
                    return {"accepted": message.status in {"accepted", "applied"},
                            **message.to_dict(), "persistence": "checkpoint"}
            except StorageCommitUnknown as exc:
                return {"accepted": False, "error": str(exc), "code": "FEEDBACK_COMMIT_UNKNOWN",
                        "message_id": message.message_id if message else message_id,
                        "effect_state": "ambiguous", "automatic_replay_suppressed": True}
            except (ValueError, RuntimeError, OSError) as exc:
                return {"accepted": False, "error": str(exc), "effect_state": "not_committed"}
        try:
            message = enqueue(content)
        except Exception as exc:
            return {"accepted": False, "error": str(exc)}
        return {"accepted": True, **message.to_dict()}

    def _acquire_resources(self, process: AgentProcess, claims: set[str],
                           mode: str = "exclusive") -> bool:
        with self._resource_condition:
            if process.cancellation_event.is_set():
                return False
            while self._claims_conflict(claims, mode):
                if process.cancellation_event.wait(0.1):
                    return False
                self._resource_condition.wait(timeout=0.1)
            if process.cancellation_event.is_set():
                return False
            self._resource_claims[process.process_id] = (claims, mode)
            return True

    def _release_resources(self, process_id: str) -> None:
        with self._resource_condition:
            self._resource_claims.pop(process_id, None)
            self._resource_condition.notify_all()

    def _claims_conflict(self, claims: set[str], mode: str = "exclusive") -> bool:
        if not claims:
            return False
        from backend.core.loop.tool_execution import _resources_conflict
        return any(
            _resources_conflict(claims, active_claims)
            and (mode == "exclusive" or active_mode == "exclusive")
            for active_claims, active_mode in self._resource_claims.values()
        )

    def wait(self, process_id: str,
             timeout: float | None = None,
             cancel_event=None) -> dict | None:
        """Block on a state notification until one process becomes terminal."""
        process = self._processes.get(process_id)
        if not process:
            return None
        self.wait_many(
            [process_id], timeout=timeout, cancel_event=cancel_event,
            return_when="all_terminal",
        )
        return process.result

    def notify_state_changed(self, process_id: str = "") -> int:
        """Publish a scheduler state transition and wake all interested waiters."""
        with self._state_condition:
            self._state_version += 1
            version = self._state_version
            self._state_condition.notify_all()
            return version

    def wait_many(
        self,
        process_ids: list[str],
        *,
        timeout: float | None = None,
        cancel_event=None,
        return_when: str = "all_terminal",
        interrupt_check=None,
    ) -> dict:
        """Wait concurrently for a set of processes without polling each child.

        ``return_when`` is either ``all_terminal`` or ``any_terminal``.  The
        returned state version lets callers distinguish a real wake-up from a
        timeout and build an event-driven projection. An optional read-only
        interrupt check can return control for an owner action without declaring
        any child terminal or changing its coordination decision.
        """
        if return_when not in {"all_terminal", "any_terminal"}:
            raise ValueError("return_when must be all_terminal or any_terminal")
        ids = list(dict.fromkeys(str(item) for item in process_ids if str(item)))
        deadline = None if timeout is None else time.monotonic() + max(0.0, timeout)

        def snapshot() -> dict[str, dict]:
            result: dict[str, dict] = {}
            for process_id in ids:
                process = self._processes.get(process_id)
                result[process_id] = {
                    "status": process.status.value if process else "not_found",
                    "result": process.result if process else None,
                    **(execution_closeout(process, self) if process else
                       {"lifecycle_finalized": True, "closeout_state": "finalized"}),
                }
            return result

        def ready(states: dict[str, dict]) -> bool:
            terminal = [
                item["status"] not in {
                    "running", "waiting", "cancelling", "awaiting_user",
                    "resume_available", "recovery_review_required", "recovering",
                } and item["closeout_state"] in {"finalized", "failed"}
                for item in states.values()
            ]
            return (all(terminal) if return_when == "all_terminal" else any(terminal))

        with self._state_condition:
            initial_version = self._state_version
            states = snapshot()
            interruption = interrupt_check() if interrupt_check is not None else None
            while ids and not ready(states) and not interruption:
                if cancel_event is not None and cancel_event.is_set():
                    break
                remaining = None if deadline is None else deadline - time.monotonic()
                if remaining is not None and remaining <= 0:
                    break
                self._state_condition.wait(
                    timeout=min(remaining, 0.5) if remaining is not None else 0.5,
                )
                states = snapshot()
                interruption = interrupt_check() if interrupt_check is not None else None
            return {
                "processes": states,
                "interruption": interruption,
                "all_terminal": bool(states) and all(
                    item["status"] not in {
                        "running", "waiting", "cancelling", "awaiting_user",
                        "resume_available", "recovery_review_required", "recovering",
                    } and item["closeout_state"] in {"finalized", "failed"}
                    for item in states.values()
                ),
                "state_version": self._state_version,
                "state_changed": self._state_version != initial_version,
            }

    @staticmethod
    def _mark_cancelled(process: AgentProcess) -> None:
        transition(process, ProcessStatus.CANCELLED)
        # A parked question owns a real usage checkpoint. Replacing it with
        # the cancellation must not zero its charges or re-publish the question.
        previous = process.result if isinstance(process.result, dict) else {}
        if not process.active_task_id or previous.get("task_id") != process.active_task_id:
            previous = {}
        budget = process.task_budget.snapshot() if process.task_budget is not None else None
        start = int(getattr(process, "_turn_tool_receipts_start", 0) or 0)
        tools = len(process.tool_receipts[start:])
        if previous.get("status") in {"awaiting_user", "cancelled"}:
            tools = previous.get("tool_calls_executed", tools)
        process.result = {
            "process_id": process.process_id, "task_id": process.active_task_id,
            "status": "cancelled", "error": process.cancellation_reason,
            "tool_calls_executed": tools,
            "metadata": {
                "task_kind": process.task_kind, "task_tree_budget": budget,
                "trace_id": (budget or {}).get("task_id") or process.active_task_id,
            },
        }
        # A timer stopped at the earlier question does not time cancellation.
        if previous.get("status") == "cancelled" and "duration_ms" in previous:
            process.result["duration_ms"] = previous["duration_ms"]

    @staticmethod
    def _release_terminal_budget(process: AgentProcess) -> None:
        if process.task_budget is not None:
            released = process.task_budget.release_process(process.process_id, status=process.status.value)
            if released is not None:
                process.budget_lease = released

    def kill(self, process_id: str, *, reason: str = "user_cancelled",
             wait_timeout: float = 0.0) -> dict:
        """Cancel a process and every live descendant in its task subtree."""
        process = self._processes.get(process_id)
        if process is None:
            return {"requested": False, "status": "not_found", "process_ids": []}

        targets = self._cancellation_closure(process_id)
        requested: list[str] = []
        cancelled_parked: list[str] = []
        already_cancelling: list[str] = []
        terminal_before: list[str] = []
        for target in reversed(targets):
            with target._coordination_lock:
                previous_status = target.status
                if previous_status == ProcessStatus.CANCELLING:
                    already_cancelling.append(target.process_id)
                    continue
                if previous_status not in (
                    ProcessStatus.RUNNING, ProcessStatus.WAITING, ProcessStatus.AWAITING_USER,
                    ProcessStatus.RESUME_AVAILABLE, ProcessStatus.RECOVERY_REVIEW_REQUIRED, ProcessStatus.RECOVERING,
                ):
                    terminal_before.append(target.process_id)
                    continue
                target.cancel_requested = True
                target.cancellation_reason = reason
                target.cancellation_event.set()
                pending = target.pending_decision
                if isinstance(pending, dict) and target.session is not None:
                    target.session.host_ledger.append({
                        "event": "user_decision_cancelled",
                        "decision_id": str(pending.get("decision_id") or ""),
                        "process_id": target.process_id,
                        "task_id": target.active_task_id,
                        "reason": reason,
                        "created_at": datetime.now(timezone.utc).isoformat(),
                    })
                    target.pending_decision = None
                thread = self._threads.get(target.process_id)
                parked = previous_status in {
                    ProcessStatus.AWAITING_USER, ProcessStatus.RESUME_AVAILABLE,
                    ProcessStatus.RECOVERY_REVIEW_REQUIRED,
                } and (target.lifecycle_finalized or thread is None or not thread.is_alive())
                if parked:
                    target.lifecycle_finalized = False
                    self._mark_cancelled(target)
                    self._release_terminal_budget(target)
                else:
                    transition(target, ProcessStatus.CANCELLING)
                requested.append(target.process_id)
            if parked:
                try:
                    store = getattr(self, "session_store", None)
                    if store is not None:
                        store.save_process_checkpoint(target, lifecycle_finalized=True)
                    target.lifecycle_finalized = True
                    cancelled_parked.append(target.process_id)
                except (ValueError, RuntimeError, OSError) as exc:
                    target.result.update(code="SESSION_CHECKPOINT_FAILED",
                                         error=str(exc), metadata={"durable_terminal_barrier": False})
            self.notify_state_changed(target.process_id)

        if requested:
            from backend.core.history import HistoryManager
            HistoryManager.add_operation(
                "system", "agent_tree_cancel_requested", "pending",
                {"root_process_id": process_id, "process_ids": requested,
                 "reason": reason}, correlation_id=process_id,
                storage=getattr(getattr(self, "session_store", None), "_storage", None),
            )

        deadline = time.time() + max(0.0, wait_timeout)
        if wait_timeout > 0:
            for target in targets:
                thread = self._threads.get(target.process_id)
                if thread is None or thread is threading.current_thread():
                    continue
                thread.join(timeout=max(0.0, deadline - time.time()))

        still_running = [
            target.process_id for target in targets
            if target.status in (
                ProcessStatus.RUNNING, ProcessStatus.WAITING, ProcessStatus.CANCELLING,
                ProcessStatus.AWAITING_USER,
                ProcessStatus.RESUME_AVAILABLE,
                ProcessStatus.RECOVERY_REVIEW_REQUIRED,
                ProcessStatus.RECOVERING,
            )
        ]
        return {
            "requested": bool(requested),
            "status": process.status.value,
            "process_ids": requested,
            "already_cancelling": already_cancelling,
            "cancelled_parked": cancelled_parked,
            "terminal_before_request": terminal_before,
            "still_running": still_running,
            "tree_terminal": not still_running,
        }

    def _subtree(self, process_id: str) -> list[AgentProcess]:
        root = self._processes.get(process_id)
        if root is None:
            return []
        ordered: list[AgentProcess] = []
        stack = [root]
        while stack:
            item = stack.pop()
            ordered.append(item)
            stack.extend(self.children_of(item.process_id))
        return ordered

    def _cancellation_closure(self, process_id: str) -> list[AgentProcess]:
        """Ownership descendants plus every DAG consumer of a cancelled node."""
        root = self._processes.get(process_id)
        if root is None:
            return []
        ordered: list[AgentProcess] = []
        seen: set[str] = set()
        stack = [root]
        while stack:
            item = stack.pop()
            if item.process_id in seen:
                continue
            seen.add(item.process_id)
            ordered.append(item)
            stack.extend(self.children_of(item.process_id))
            stack.extend(self.downstream_of(item.process_id))
        return ordered

    def reap(self) -> list[AgentProcess]:
        """回收孤儿进程——父进程已死但本身还在的进程。"""
        active_ids = {p.process_id for p in self._processes.values()
                      if p.status in (
                          ProcessStatus.RUNNING,
                          ProcessStatus.WAITING,
                          ProcessStatus.CANCELLING,
                          ProcessStatus.AWAITING_USER,
                          ProcessStatus.RESUME_AVAILABLE,
                          ProcessStatus.RECOVERY_REVIEW_REQUIRED,
                          ProcessStatus.RECOVERING,
                      )}
        orphans = []
        for p in self._processes.values():
            if (
                p.parent_id and p.parent_id not in active_ids
                and not bool(p.runtime_preferences.get("user_direct_continuation"))
                and p.status in (
                    ProcessStatus.RUNNING, ProcessStatus.WAITING,
                    ProcessStatus.CANCELLING, ProcessStatus.AWAITING_USER,
                    ProcessStatus.RESUME_AVAILABLE,
                    ProcessStatus.RECOVERY_REVIEW_REQUIRED,
                    ProcessStatus.RECOVERING,
                )
            ):
                orphans.append(p)
                self.kill(p.process_id, reason="parent_terminal")
                from backend.core.history import HistoryManager
                HistoryManager.add_operation(
                    "system", "orphan_cancel_requested", "pending",
                    {"process_id": p.process_id, "role": p.role,
                     "parent_id": p.parent_id},
                    correlation_id=p.process_id,
                    storage=getattr(getattr(self, "session_store", None), "_storage", None),
                )
        return orphans

    def get(self, process_id: str) -> AgentProcess | None:
        return self._processes.get(process_id)

    def get_session(self, session_id: str):
        return self._sessions.get(session_id)


# ── Durable Session Persistence (SQLite + CAS) ────────────────

class SessionStore:
    """Typed facade for the authoritative SQLite session store.

    Legacy JSONL/checkpoint files are imported once and then moved to a dated,
    read-only recovery archive.  New writes never go to both backends.
    """

    LEGACY_SESSIONS_DIR = ".gitgo/sessions"
    MAX_EVENTS_WITHOUT_CHECKPOINT = 500
    MAX_JSONL_LINES = MAX_EVENTS_WITHOUT_CHECKPOINT  # compatibility constant
    _METADATA_FIELDS = (
        "context_epoch", "model_context_limit", "context_memo", "host_ledger", "display_name", "worker_sequence",
        "provider_usage", "cache_telemetry", "context_inventory", "epoch_archive",
        "steering_sequence", "compiled_prompt_hash", "compiled_prompt_sections", "stable_prefix_hash",
        "last_cache_intent_key", "last_cache_context_epoch",
        "provider_tool_order", "provider_context_cache", "provider_context_seed",
        "active_provider_route",
        "manual_compact_requested",
        "force_compact_requested", "context_abort_requested",
        "compaction_failure_count", "last_compaction_error",
        "pending_compaction_decision",
        "mechanism_instances", "mechanism_activation_blocked", "authority_sequence",
    )

    def __init__(
        self,
        workspace_path: str,
        *,
        storage=None,
        state_home: str | Path | None = None,
        migrate_legacy: bool = True,
    ):
        from backend.core.storage import StorageRuntime

        self._ws = Path(workspace_path).resolve()
        self._legacy_dir = self._ws / self.LEGACY_SESSIONS_DIR
        self._owns_storage = storage is None
        self._storage = storage or StorageRuntime(self._ws, state_home=state_home)
        if migrate_legacy:
            self._migrate_legacy_once()

    @staticmethod
    def _session_metadata(session: "AgentSession") -> dict:
        metadata = {
            key: getattr(session, key)
            for key in SessionStore._METADATA_FIELDS
        }
        from .provider_context import durable_cache
        metadata['provider_context_cache'] = durable_cache(session.provider_context_cache)
        return metadata

    def save_checkpoint(self, process_id: str, session: "AgentSession") -> str:
        """Persist a compatibility checkpoint without process/task metadata."""
        return self._storage.save_agent_checkpoint({
            "process_id": process_id,
            "session_id": session.session_id,
            "checkpoint_at": datetime.now(timezone.utc).isoformat(),
            "status": "running",
            "messages": list(session.messages),
            "provider_state": dict(session.provider_state),
            "session_metadata": self._session_metadata(session),
        })

    def process_revision(self, process_id: str) -> int:
        return self._storage.process_revision(process_id)

    def save_process_checkpoint(self, process: AgentProcess, *, lifecycle_finalized: bool | None = None,
                                record_asset_versions: bool = False) -> str:
        lock = getattr(process, "_checkpoint_lock", None)
        if lock is None:
            lock = threading.RLock()
            process._checkpoint_lock = lock
        from backend.core.storage import StorageCommitUnknown
        try:
            with process.session._mechanism_lock, lock:
                restored_source = getattr(process.session, "_restored_checkpoint_source", None)
                if restored_source is not None and restored_source[0] == process.process_id:
                    process.durable_revision = restored_source[1]
                    del process.session._restored_checkpoint_source
                ref = self._save_process_checkpoint(process, lifecycle_finalized=lifecycle_finalized,
                                                    record_asset_versions=record_asset_versions)
                process.durable_revision = ref.revision
                return ref
        except StorageCommitUnknown:
            # Release the checkpoint lock before acquiring the lifecycle lock.
            from .lifecycle import block_uncertain_checkpoint
            block_uncertain_checkpoint(process)
            raise

    def _save_process_checkpoint(self, process: AgentProcess, *, lifecycle_finalized: bool | None = None,
                                 record_asset_versions: bool = False) -> str:
        """Persist process, task, messages and receipts in one SQLite commit."""
        session = process.session
        if session is None:
            raise ValueError("process has no session")
        child_ids, delegated_contracts, child_reviews = process.coordination_snapshot()
        mailbox_state = (
            process.mailbox.durable_snapshot()
            if process.mailbox is not None else None
        )
        budget_state = (
            process.task_budget.snapshot()
            if process.task_budget is not None else None
        )
        snapshot = {
            "process_id": process.process_id,
            "expected_revision": int(getattr(process, "durable_revision", 0)),
            "causation_id": str((getattr(process, "runtime_preferences", {}) or {}).get("runtime_command_id") or ""),
            "session_id": session.session_id,
            "checkpoint_at": datetime.now(timezone.utc).isoformat(),
            "status": process.status.value,
            "messages": list(session.messages),
            "provider_state": dict(session.provider_state),
            "session_metadata": self._session_metadata(session),
            "task_id": process.active_task_id,
            "task_description": process.task_description,
            "instruction_headings": (process.instruction_headings[1]
                if process.instruction_headings and process.instruction_headings[0] == process.active_task_id
                else []),
            "task_kind": process.task_kind,
            "required_test_ids": list(process.required_test_ids),
            "role": process.role,
            "actor_kind": process.actor_kind,
            "capability_profile_id": process.capability_profile_id,
            "parent_id": process.parent_id,
            "depends_on": list(getattr(process, "depends_on", []) or []),
            "steps_used": process.steps_used,
            "max_steps": process.max_steps,
            "created_at": process.created_at,
            "tool_receipts": list(process.tool_receipts),
            "result": process.result,
            "runtime_state": {
                "estimated_tokens": session.estimate_tokens(),
                "lifecycle_finalized": (bool(getattr(process, "lifecycle_finalized", False))
                                        if lifecycle_finalized is None else lifecycle_finalized),
                "context": session.context_view(auto_compact=bool(
                    getattr(process, "runtime_preferences", {}).get("auto_compact", True)
                )),
                "cache_summary": session.cache_summary(),
                "pending_decision": process.pending_decision,
                # Checkpoint writers also accept legacy/recovered process-like
                # objects created before permission suspension existed.
                "pending_tool_batch": getattr(process, "pending_tool_batch", None),
                "approval_grants": list(getattr(process, "approval_grants", []) or []),
                "capability_lease_source": (asdict(process.capability_lease)
                    if isinstance(getattr(process, "capability_lease", None), CapabilityLease) else None),
                "mailbox": mailbox_state,
                "task_budget": budget_state,
                "context_snapshot": process.context_snapshot,
                "context_version": process.context_version,
                "child_ids": child_ids,
                "delegated_contracts": delegated_contracts,
                "child_reviews": child_reviews,
                "completion_rejections": list(process.completion_rejections),
                "governance_resolutions": dict(
                    getattr(process, "governance_resolutions", {}) or {}
                ),
                "completion_claim": process.completion_claim,
                "review_claim": process.review_claim,
                "review_approvals": list(process.review_approvals),
                "review_required": bool(getattr(process, "review_required", False)),
                "review_target_id": getattr(process, "review_target_id", ""),
                "successful_actions": process.successful_actions,
                "task_constraints": list(process.task_constraints),
                "worktree_path": process.worktree_path,
                "workspace_root": getattr(process, "workspace_root", ""),
                "worktree": dict(getattr(process, "worktree", {}) or {}),
                "provider_id": process.provider_id,
                "model_id": process.model_id,
                "runtime_preferences": dict(
                    getattr(process, "runtime_preferences", {}) or {}
                ),
                "issued_tool_names": (process.tool_registry.list_all()
                    if process.tool_registry is not None else []),
                "ring_level": getattr(
                    getattr(process, "ring_level", None), "value", 0,
                ),
                "child_sequence": getattr(process, "_child_sequence", 0),
                "cancel_requested": bool(getattr(process, "cancel_requested", False)),
                "cancellation_reason": getattr(process, "cancellation_reason", ""),
                "dynamic_tool_specs": {
                    name: dict(tool.composite_spec or {})
                    for name, tool in getattr(process, "dynamic_tools", {}).items()
                    if getattr(tool, "composite_spec", None)
                },
                "recovery": getattr(process, "recovery", None),
            },
        }
        if (record_asset_versions and snapshot["runtime_state"]["lifecycle_finalized"]
                and snapshot["status"] == "completed" and (snapshot["result"] or {}).get("status") == "completed"
                and process.actor_kind == "supervisor" and not process.parent_id):
            from .asset_maintenance import AssetMaintenance
            with AssetMaintenance(self._storage).workspace_delivery(process) as stage:
                if stage is not None:
                    expected, encoded, deliveries = stage
                    result = {**process.result, "metadata": {**process.result.get("metadata", {}),
                                                          "asset_deliveries": deliveries}}
                    ref = self._storage.save_agent_checkpoint({**snapshot, "result": result},
                                                             asset_revision=(expected, encoded))
                    process.result = result
                    return ref
        return self._storage.save_agent_checkpoint(snapshot)

    def checkpoint_before_user_turn(
        self, process: AgentProcess, *, turn_id: str, turn_preview: str,
    ) -> dict:
        """Retain the exact provider-valid state before one canonical user turn."""
        self.save_process_checkpoint(process)
        state = self.load_process_state(process.process_id)
        if state is None:
            raise RuntimeError("SESSION_UNDO_CHECKPOINT_SOURCE_MISSING")
        state = dict(state)
        state["current_process_id"] = process.process_id
        state["turn_preview"] = str(turn_preview or "")[:500]
        child_ids, _contracts, _reviews = process.coordination_snapshot()
        state["effects_before_turn"] = {
            "receipt_count": len(process.tool_receipts),
            "child_process_ids": list(child_ids),
            "worktree_state": str((process.worktree or {}).get("state") or ""),
        }
        return self._storage.create_session_lineage_checkpoint(
            state,
            session_id=process.session.session_id,
            process_id=process.process_id,
            turn_id=turn_id,
        )

    def preview_undo(self, process_id: str) -> dict:
        state = self.load_process_state(process_id)
        if state is None:
            raise ValueError(f"PROCESS_NOT_FOUND:{process_id}")
        session_id = str((state.get("session") or {}).get("session_id") or "")
        return self._storage.preview_session_undo(session_id)

    def undo(self, process_id: str, checkpoint_id: str) -> tuple[dict, "AgentSession", dict]:
        """Restore only the conversation branch; never claim side-effect rollback."""
        state = self.load_process_state(process_id)
        if state is None:
            raise ValueError(f"PROCESS_NOT_FOUND:{process_id}")
        session_id = str((state.get("session") or {}).get("session_id") or "")
        committed = self._storage.commit_session_undo(session_id, checkpoint_id)
        target = dict(committed.pop("snapshot"))
        from backend.core.loop.session import AgentSession
        restored = AgentSession.from_durable_state(dict(target.get("session") or {}))
        # The latest root remains the continuation anchor.  Reusing the old
        # checkpoint's process row would resurrect a terminal execution object
        # and make daemon recovery confuse a history rewind with task resume.
        target_process_id = process_id
        target_process_state = state
        restored_ref = self.save_restored_session_checkpoint(
            target_process_id, restored, target_process_state,
        )
        restored._restored_checkpoint_source = (target_process_id, restored_ref.revision)
        return {**committed, "process_id": target_process_id}, restored, target

    def append_event(
        self, process_id: str, event_type: str, data: dict | None = None,
    ) -> None:
        self._storage.append_session_event(process_id, event_type, data or {})

    def load_session(self, process_id: str) -> list[dict] | None:
        state = self.load_session_state(process_id)
        if state is None:
            return None
        messages = list(state.get("messages", []))
        return messages if messages else None

    def load_session_state(self, process_id: str) -> dict | None:
        return self._storage.load_agent_session_state(process_id)

    def load_process_state(self, process_id: str) -> dict | None:
        return self._storage.load_agent_process_state(process_id)

    def read_discussion_state(self, process_id: str) -> dict | None:
        return self._storage.read_discussion_state(process_id)

    def deleted_process_ids(self) -> set[str]:
        return self._storage.read_deleted_process_ids()

    def load_latest_root_process_state(self) -> dict | None:
        return self._storage.load_latest_root_process_state()

    def save_restored_session_checkpoint(
        self, process_id: str, session: "AgentSession", state: dict,
    ) -> str:
        """Replace only a restored session payload while preserving task truth."""
        raw = dict(state.get("process") or {})
        task = dict(state.get("task") or {})
        contract = dict(task.get("contract") or {})
        return self._storage.save_agent_checkpoint({
            "process_id": process_id,
            "expected_revision": int(raw.get("state_revision", 0)),
            "session_id": session.session_id,
            "checkpoint_at": datetime.now(timezone.utc).isoformat(),
            "status": str(raw.get("status") or "completed"),
            "messages": list(session.messages),
            "provider_state": dict(session.provider_state),
            "session_metadata": self._session_metadata(session),
            "task_id": str(raw.get("task_id") or task.get("task_id") or ""),
            "task_description": str(contract.get("task_description") or ""),
            "task_kind": str(contract.get("task_kind") or "answer"),
            "required_test_ids": list(contract.get("required_test_ids") or []),
            "role": str(raw.get("role") or "supervisor"),
            "actor_kind": str(raw.get("actor_kind") or "supervisor"),
            "capability_profile_id": str(raw.get("capability_profile_id") or "supervisor.control"),
            "parent_id": raw.get("parent_process_id"),
            "depends_on": [
                str(item.get("depends_on_process_id"))
                for item in (state.get("dependencies") or [])
                if item.get("depends_on_process_id")
            ],
            "steps_used": int(raw.get("steps_used", 0) or 0),
            "max_steps": int(raw.get("max_steps", 0) or 0),
            "created_at": str(raw.get("created_at") or ""),
            "tool_receipts": list(state.get("receipts") or []),
            "result": task.get("outcome"),
            "runtime_state": dict(state.get("runtime_state") or {}),
        })

    def load_worktree_state(self, process_id: str) -> dict | None:
        return self._storage.load_worktree_state(process_id)

    def list_worktree_states(self, *, active_only: bool = False) -> list[dict]:
        return self._storage.list_worktree_states(active_only=active_only)

    def delete_session(self, process_id: str) -> None:
        self._storage.delete_process_session(process_id)

    def list_incomplete(self) -> list[str]:
        return self._storage.list_incomplete_processes()

    def list_process_links(self) -> list[dict]:
        return self._storage.list_agent_process_links()

    def should_checkpoint(self, process_id: str) -> bool:
        return (
            self._storage.session_events_since_checkpoint(process_id)
            >= self.MAX_EVENTS_WITHOUT_CHECKPOINT
        )

    def storage_counts(self) -> dict[str, int]:
        return self._storage.session_storage_counts()

    @property
    def storage_paths(self):
        return self._storage.paths

    def close(self) -> None:
        if self._owns_storage:
            self._storage.close()

    def _legacy_process_ids(self) -> list[str]:
        if not self._legacy_dir.is_dir():
            return []
        ids: set[str] = set()
        for entry in self._legacy_dir.iterdir():
            if entry.name.endswith(".jsonl"):
                ids.add(entry.name[:-6])
            elif entry.name.endswith(".checkpoint.json"):
                ids.add(entry.name[:-16])
        return sorted(ids)

    def _read_legacy_events(self, process_id: str) -> list[dict]:
        path = self._legacy_dir / f"{process_id}.jsonl"
        events: list[dict] = []
        if not path.exists():
            return events
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(entry, dict) and entry.get("event"):
                events.append(entry)
        return events

    def _read_legacy_checkpoint(self, process_id: str) -> dict | None:
        path = self._legacy_dir / f"{process_id}.checkpoint.json"
        if not path.exists():
            return None
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        return dict(loaded) if isinstance(loaded, dict) else None

    @staticmethod
    def _replay_legacy_state(checkpoint: dict | None, events: list[dict]) -> dict | None:
        checkpoint = dict(checkpoint or {})
        messages = list(checkpoint.get("messages") or [])
        for entry in events:
            event_type = str(entry.get("event", ""))
            data = dict(entry.get("data") or {})
            if event_type == "message_append" and isinstance(data.get("message"), dict):
                messages.append(dict(data["message"]))
            elif event_type == "message_pop":
                count = max(0, int(data.get("count", 1) or 1))
                if count:
                    del messages[max(0, len(messages) - count):]
        provider_state = dict(checkpoint.get("provider_state") or {})
        if not messages and not provider_state:
            return None
        return {
            "session_id": str(checkpoint.get("session_id") or ""),
            "messages": messages,
            "provider_state": provider_state,
            "session_metadata": {
                key: checkpoint.get(key)
                for key in SessionStore._METADATA_FIELDS
                if key in checkpoint
            },
            "checkpoint_at": str(checkpoint.get("checkpoint_at") or ""),
        }

    def _migrate_legacy_once(self) -> None:
        marker = self._storage.get_state_ref("migration", "session_jsonl_v1")
        if marker:
            return
        process_ids = self._legacy_process_ids()
        for process_id in process_ids:
            events = self._read_legacy_events(process_id)
            for sequence, entry in enumerate(events, start=1):
                canonical = json.dumps(
                    entry, ensure_ascii=False, sort_keys=True, separators=(",", ":")
                )
                import_id = "legacy:" + hashlib.sha256(
                    f"{process_id}:{sequence}:{canonical}".encode("utf-8")
                ).hexdigest()
                self._storage.append_session_event(
                    process_id,
                    str(entry.get("event")),
                    dict(entry.get("data") or {}),
                    occurred_at=str(entry.get("ts") or "") or None,
                    sequence=sequence,
                    event_id=import_id,
                )
            state = self._replay_legacy_state(
                self._read_legacy_checkpoint(process_id), events
            )
            if state is not None:
                session_id = state["session_id"] or f"legacy-session:{process_id}"
                self._storage.save_agent_checkpoint({
                    "process_id": process_id,
                    "session_id": session_id,
                    "checkpoint_at": state["checkpoint_at"] or datetime.now().isoformat(),
                    "status": "imported",
                    "messages": state["messages"],
                    "provider_state": state["provider_state"],
                    "session_metadata": state["session_metadata"],
                })

        if process_ids and self._legacy_dir.exists():
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            archive = self._legacy_dir.with_name(f"sessions.legacy-imported-{stamp}")
            suffix = 0
            while archive.exists():
                suffix += 1
                archive = self._legacy_dir.with_name(
                    f"sessions.legacy-imported-{stamp}-{suffix}"
                )
            os.replace(self._legacy_dir, archive)
        self._storage.put_state_ref(
            "migration", "session_jsonl_v1", "completed:" + datetime.now().isoformat()
        )
