"""Gitgo native Dashboard host.

The host is the single process-level owner for Dashboard communication.  It
exposes a versioned JSON-lines protocol, routes transport-neutral application
operations, and lazily supervises one daemon runtime per project.
"""

from __future__ import annotations

import os
import sys
import time

# Measure imports as well as service construction. A stalled import cannot
# report its duration later, so emit the entry point immediately on opt-in.
_HOST_ENTRY = time.monotonic()


def _startup_mark(phase: str) -> None:
    if os.environ.get("GITGO_STARTUP_TIMING") != "1":
        return
    try:
        print(f"[gitgo-startup] pid={os.getpid()} at_ms={time.time_ns() // 1_000_000} "
              f"elapsed_ms={round((time.monotonic() - _HOST_ENTRY) * 1000)} phase=host.{phase}",
              file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass  # A closed diagnostic pipe cannot own the protocol lifecycle.


_startup_mark("entry")

import hashlib
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from backend.core.application import ApplicationServices, OperationError
from backend.core.daemon.client import DaemonClient, DaemonCommandError
from backend.core.protocol_io import dump_protocol_json, write_utf8_line
from backend.core.unicode_safety import normalize_unicode_text, unicode_integrity_error


PROTOCOL_VERSION = 1
from backend.version import __version__ as HOST_VERSION

_startup_mark("imports.ready")


@dataclass(frozen=True)
class RuntimeLimits:
    max_agent_steps: int = 150
    max_daemon_start_seconds: int = 120
    max_task_seconds: int = 300
    max_task_hard_seconds: int = 0  # explicit RuntimeLimits retains fixed-budget compatibility
    max_tree_agents: int = 8
    max_provider_calls: int = 800
    max_output_tokens: int = 131_072

    @classmethod
    def from_environment(cls) -> "RuntimeLimits":
        return cls(
            max_agent_steps=max(1, min(int(os.getenv("GITGO_MAX_AGENT_STEPS", "150")), 600)),
            max_daemon_start_seconds=max(
                10, min(int(os.getenv("GITGO_MAX_DAEMON_START_SECONDS", "120")), 600)
            ),
            max_task_seconds=max(10, min(int(os.getenv("GITGO_MAX_TASK_SECONDS", "300")), 3600)),
            max_task_hard_seconds=max(10, min(int(os.getenv("GITGO_MAX_TASK_HARD_SECONDS", "1800")), 86_400)),
            max_tree_agents=max(1, min(int(os.getenv("GITGO_MAX_TREE_AGENTS", "8")), 64)),
            max_provider_calls=max(
                1, min(int(os.getenv("GITGO_MAX_PROVIDER_CALLS", "800")), 10_000)
            ),
            max_output_tokens=max(
                256, min(int(os.getenv("GITGO_MAX_OUTPUT_TOKENS", "131072")), 10_000_000)
            ),
        )


class NativeHost:
    """Owns native request correlation and per-project daemon lifecycles."""

    def __init__(self, *, stdin=None, stdout=None, daemon_factory=DaemonClient):
        from backend.core.frontend_origin import frontend_origin
        self.frontend_origin = frontend_origin()
        self.stdin = stdin or sys.stdin
        self.stdout = stdout or sys.stdout
        self._daemon_factory = daemon_factory
        self._daemons: dict[str, DaemonClient] = {}
        self._daemon_starting: dict[str, tuple[DaemonClient, threading.Event]] = {}
        self._daemon_start_errors: dict[str, str] = {}
        self._daemon_lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._task_requests: dict[str, tuple[str, str]] = {}
        self._active_processes: dict[str, tuple[str, str]] = {}
        self._admission_requests: dict[str, tuple[str, str]] = {}
        self._cancelled_requests: set[str] = set()
        self._update_requests: dict[str, str] = {}
        from backend.core.application.request_memo import RequestMemo
        self._request_memo = RequestMemo()
        self._btw_requests: dict[str, tuple[str, str, bool]] = {}
        self._active_btw: dict[str, tuple[str, str]] = {}
        self._sessions: dict[str, str] = {}
        self._conversation_processes: dict[str, str] = {}
        self._root_admissions: set[str] = set()
        self._stopping = threading.Event()
        self._pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="native-host")
        self._summary_pool = ThreadPoolExecutor(
            max_workers=8, thread_name_prefix="project-summary",
        )
        self._intake_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="project-documents")
        self._intake_lock = threading.RLock()
        self._intake_due: dict[str, tuple[str, float]] = {}
        self._intake_active = False
        self._intake_errors: dict[str, str] = {}
        self._summary_lock = threading.RLock()
        self._summary_refresh_lock = threading.Lock()
        self._summary_cache: dict[str, dict] = {}
        self._summary_identities: dict[str, tuple[str, str]] = {}
        # A timed-out thread cannot be force-cancelled safely.  Keep at most
        # one outstanding summary read per project and reuse it on the next
        # poll; otherwise a slow SQLite/UNC/daemon read would enqueue another
        # copy every five seconds until the pool and Host request queue were
        # saturated.
        self._summary_inflight: dict[str, Any] = {}
        self._projection_lock = threading.RLock()
        self._asset_projections: dict[str, tuple[str, list[dict]]] = {}
        self._storage_projection_inflight: dict[tuple[str, str], Any] = {}
        self._storage_projection_errors: dict[tuple[str, str], str] = {}
        self._experience_pending_alarms: dict[tuple[str, str], str] = {}
        self.limits = RuntimeLimits.from_environment()
        self.services = ApplicationServices(daemon_online=self.daemon_online,
                                            prepare_deletion=self._prepare_deletion,
                                            on_experience_pending=self._experience_pending_event,
                                            stop_event=self._stopping)
        self._maintenance_thread = None
        self._config_fingerprint = self._read_config_fingerprint()
        self._observer = None
        if os.environ.get("GITGO_OBSERVER_DEFER_START") != "1":
            self._start_observer()

    def _start_observer(self):
        with self._daemon_lock:
            return self._start_observer_locked()

    def _start_observer_locked(self):
        if self._observer is not None:
            return {"enabled": True, "instance_id": self._observer.instance}
        observer_directory = os.environ.get("GITGO_OBSERVER_DIR", "")
        if observer_directory:
            from pathlib import Path
            from backend.core.observer.bridge import ObserverBridge
            plan = os.environ.get("GITGO_OBSERVER_TRIAL_PLAN", "")
            self._observer = ObserverBridge(self, Path(observer_directory),
                                            plan_path=Path(plan) if plan else None)
        return {"enabled": self._observer is not None}

    @staticmethod
    def _read_config_fingerprint() -> tuple[int, int] | None:
        from backend.core.config import ConfigManager
        try:
            stat = ConfigManager.default_path().stat()
            return stat.st_mtime_ns, stat.st_size
        except OSError:
            return None

    def _prepare_deletion(self, project: str) -> None:
        from backend.core.application.deletion import blocked, TERMINAL
        with self._daemon_lock:
            if project in self._root_admissions or any(p == project for p, _ in self._active_btw.values()):
                raise blocked("Project has an active request; deletion never cancels it implicitly")
            client = self._daemons.get(project)
            if client and client.is_running():
                status = client.send_command({"cmd": "loop_status"}, timeout=10)
                processes = status.get("processes")
                if not isinstance(processes, dict) or any(p.get("status") not in TERMINAL for p in processes.values()):
                    raise blocked("Runtime is active or its status could not be verified")
                client.stop()
                self._daemons.pop(project, None)
            self._sessions.pop(project, None)
            self._conversation_processes.pop(project, None)

    def _maintenance_loop(self) -> None:
        import errno
        from backend.core.storage import is_storage_contention

        def retryable(exc):
            if is_storage_contention(exc):
                return True
            if isinstance(exc, OSError):
                return (getattr(exc, "winerror", None) in (32, 33, 121)
                        or exc.errno in (errno.EBUSY, errno.EAGAIN, errno.EINTR, errno.ETIMEDOUT)
                        or (type(exc) is OSError and exc.errno is None))
            # Integrity failures, policy blocks and uncertain commits need recovery.
            return False

        # External editor saves have no process event. A metadata-only watch
        # publishes them through the same event bus as UI writes; deletion
        # maintenance keeps its original ten-second cadence.
        deletion_tick = 0
        experience_maintenance_blocked = False
        retry_delays = (1, 2, 4)  # ten-second maintenance periods
        retries = cooldown = 0
        while not self._stopping.wait(1):
            try:
                self._check_experience_pending_alarms()
                self._poll_project_documents()
                fingerprint = self._read_config_fingerprint()
                if fingerprint != self._config_fingerprint:
                    self._config_fingerprint = fingerprint
                    try:
                        from backend.core.config import ConfigManager
                        ConfigManager.load(strict=True)
                    except Exception as config_exc:
                        self._emit({"type": "event", "payload": {
                            "event": "config_error", "source": "filesystem",
                            "message": f"Configuration was not applied: {config_exc}",
                        }})
                    else:
                        self._emit({"type": "event", "payload": {
                            "event": "config_changed", "source": "filesystem",
                            "fingerprint": list(fingerprint) if fingerprint else None,
                        }})
                deletion_tick += 1
                if deletion_tick < 10:
                    continue
                deletion_tick = 0
                if cooldown:
                    cooldown -= 1
                elif not experience_maintenance_blocked:
                    try:
                        self.services.experience.maintain()
                    except Exception as exc:
                        code = getattr(exc, "code", type(exc).__name__)
                        if retries < len(retry_delays) and retryable(exc):
                            delay = retry_delays[retries]
                            cooldown = delay - 1
                            retries += 1
                            self._emit({"type": "event", "payload": {"event": "experience_maintenance_retry",
                                        "code": code, "retry": retries, "delay_seconds": delay * 10}})
                        else:
                            experience_maintenance_blocked = True
                            self._emit({"type": "event", "payload": {"event": "experience_maintenance_blocked",
                                        "code": code, "retries": retries}})
                    else:
                        if retries:
                            self._emit({"type": "event", "payload": {"event": "experience_maintenance_recovered",
                                        "retries": retries}})
                            retries = 0
                for change in self.services.maintain_project_lifecycle():
                    self._emit({"type": "event", "payload": {
                        "event": "project_lifecycle_changed", **change,
                    }})
                with self.services._write_lock:
                    results = self.services.deletion.run_due()
                for result in results:
                    self._emit({"type": "event", "payload": {
                        "event": "deletion_status", "plan_id": result["plan_id"],
                        "state": result["state"], "message": result.get("error") or "Deletion completed",
                    }})
            except Exception as exc:
                self._emit({"type": "event", "payload": {"event": "deletion_status",
                    "state": "blocked", "message": f"Deletion maintenance stopped: {exc}"}})
                return  # fail visible; never repeatedly hammer a broken store

    def daemon_online(self, project: str) -> bool:
        with self._daemon_lock:
            client = self._daemons.get(project)
            return bool(client and client.is_running())

    def _experience_pending_event(self, project: str, project_id: str) -> None:
        self._emit({"type": "event", "project": project, "payload": {
            "event": "experience_pending_changed", "project_id": project_id,
        }})

    def _track_project_documents(self, project: str, workspace: str, *, refresh=False) -> None:
        with self._intake_lock:
            prior = self._intake_due.get(project)
            if refresh or prior is None or prior[0] != workspace:
                self._intake_due[project] = (workspace, time.monotonic())
        self._poll_project_documents()

    def _poll_project_documents(self) -> None:
        with self._intake_lock:
            if self._intake_active or self._stopping.is_set() or not self._intake_due:
                return
            project, scheduled = min(self._intake_due.items(), key=lambda item: item[1][1])
            workspace, due = scheduled
            if due > time.monotonic():
                return
            self._intake_active = True
            job = self._intake_pool.submit(self.services.experience.scan_project_documents, project, workspace)

            def complete(future):
                failure = ""
                try:
                    delay = future.result()
                except Exception as exc:
                    delay = 60
                    failure = getattr(exc, "code", type(exc).__name__)
                with self._intake_lock:
                    self._intake_active = False
                    previous = self._intake_errors.get(project)
                    if failure:
                        self._intake_errors[project] = failure
                    else:
                        self._intake_errors.pop(project, None)
                    if self._intake_due.get(project) == scheduled:
                        if delay is None:
                            self._intake_due.pop(project, None)
                        else:
                            self._intake_due[project] = (workspace, time.monotonic() + delay)
                if failure and failure != previous and not self._stopping.is_set():
                    self._emit({"type": "event", "project": project, "payload": {
                        "event": "experience_intake_blocked", "code": failure,
                    }})

            job.add_done_callback(complete)

    def _check_experience_pending_alarms(self) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._projection_lock:
            due = [key for key, deadline in self._experience_pending_alarms.items() if deadline <= now]
            for key in due:
                self._experience_pending_alarms.pop(key)
        for project, project_id in due:
            # The event invalidates the projection. The next read owns the expiration decision.
            self._experience_pending_event(project, project_id)

    def _emit(self, payload: dict, *, observe_body: bool = True) -> None:
        envelope = {"protocol_version": PROTOCOL_VERSION, **payload}
        line = dump_protocol_json(envelope, separators=(",", ":"))
        if self._observer is not None:
            observation = line if observe_body else dump_protocol_json({
                key: envelope[key] for key in ("protocol_version", "type", "request_id", "ok") if key in envelope
            } | {"body_omitted": True})
            self._observer.recorder.submit("host_protocol", observation, json_line=True)
            event = payload.get("payload") or {}
            if (self._observer.trial is not None and event.get("event") == "runtime_ack"
                    and event.get("stage") == "admitted"):
                self._observer.trial.admitted(str(payload.get("request_id") or ""), event)
        with self._write_lock:
            write_utf8_line(self.stdout, line)

    def _response(self, request_id: str, *, result: Any = None,
                  error: dict | None = None, observe_body: bool = True) -> None:
        payload = {"type": "response", "request_id": request_id,
                   "ok": error is None}
        if error is None:
            payload["result"] = result
        else:
            payload["error"] = error
        if observe_body:
            self._emit(payload)
        else:
            self._emit(payload, observe_body=False)

    def _get_daemon(self, project: str, *, start: bool) -> DaemonClient | None:
        owns_start = False
        with self._daemon_lock:
            client = self._daemons.get(project)
            if client is not None and client.is_running():
                return client
            if not start:
                return None
            starting = self._daemon_starting.get(project)
            if starting is None:
                client = self._daemon_factory(project)
                client.add_event_listener(
                    lambda event, project_name=project: self._on_daemon_event(project_name, event)
                )
                ready = threading.Event()
                self._daemon_starting[project] = (client, ready)
                self._daemon_start_errors.pop(project, None)
                owns_start = True
            else:
                client, ready = starting

        # Never hold the global daemon registry lock across cold startup.  UI
        # projections can report daemon_online=false/starting while one project
        # scans instead of timing out behind the 120-second readiness barrier.
        if not owns_start:
            if not ready.wait(timeout=self.limits.max_daemon_start_seconds):
                raise OperationError(
                    "DAEMON_START_FAILED",
                    f"Project '{project}' daemon startup is still pending",
                    details={"project": project, "state": "starting"},
                )
            with self._daemon_lock:
                running = self._daemons.get(project)
                failure = self._daemon_start_errors.get(project, "")
            if running is not None and running.is_running():
                return running
            raise OperationError(
                "DAEMON_START_FAILED",
                failure or f"Project '{project}' daemon did not become ready",
                details={"project": project},
            )

        try:
            # A cold project performs its initial workspace scan before it is
            # ready to accept commands. Keep that timeout separate from the
            # task deadline; progress is forwarded through the listener.
            _startup_mark("daemon.start")
            client.start(timeout=self.limits.max_daemon_start_seconds)
            _startup_mark("daemon.ready")
            with self._daemon_lock:
                self._daemons[project] = client
                self._daemon_start_errors.pop(project, None)
            return client
        except Exception as exc:
            _startup_mark("daemon.failed")
            diagnostic = client.diagnostic_tail() if hasattr(client, "diagnostic_tail") else ""
            message = f"Project '{project}' daemon failed to start: {exc}"
            with self._daemon_lock:
                self._daemon_start_errors[project] = message
            raise OperationError(
                "DAEMON_START_FAILED",
                message,
                details={"project": project, "diagnostic_tail": diagnostic},
            ) from exc
        finally:
            with self._daemon_lock:
                current = self._daemon_starting.get(project)
                if current is not None and current[0] is client:
                    self._daemon_starting.pop(project, None)
                    current[1].set()

    def _provider_switch(self, provider_id: str) -> dict:
        return self._provider_change("provider.switch", {"provider_id": provider_id})

    def _provider_change(self, operation: str, arguments: dict) -> dict:
        """Switch the global provider at a safe task boundary.

        Reject an in-flight switch and commit the selected configuration.
        Task/background admission revalidates its cached model client against
        that configuration. Watchers, sessions and public history stay live;
        changing a request route does not require a project-process restart.
        """
        with self._daemon_lock:
            if operation == "provider.route.select":
                idle = not (self._root_admissions or self._active_processes or self._active_btw)
                result = self.services.provider_route_select(
                    **{**arguments, "allow_route_change": idle},
                )
                event = ("provider_configuration_changed" if result["route_changed"]
                         else "provider_request_preferences_changed")
                self._emit({"type": "event", "project": "", "payload": {
                    "event": event, **result, "runtime_reload": False,
                }})
                return {**result, "runtime_reload": False, "retired_projects": []}
            if operation == "provider.switch":
                from backend.core.llm_config import LLMConfigManager
                config = LLMConfigManager.load()
                target = str(arguments.get("provider_id", ""))
                if target and target == config.get("active_provider"):
                    return {**self.services.provider_switch(target), "runtime_reload": False, "retired_projects": []}
            if operation == "provider.effort.select":
                # Effort changes only request preferences. Managed clients read
                # this same durable configuration at the next request boundary;
                # do not stop daemons or cancel the request already in flight.
                result = self.services.invoke(operation, arguments)
                self._emit({"type": "event", "project": "", "payload": {
                    "event": "provider_request_preferences_changed", **result,
                    "runtime_reload": False,
                }})
                return {**result, "runtime_reload": False, "retired_projects": []}
            if operation == "provider.save" and arguments.get("provider_id"):
                # Compile and compare the real candidate before committing.
                # A flag cannot authorize a changed route; the service checks
                # endpoint, credential, model and protocol identity itself.
                from backend.core.llm_config import LLMConfigManager
                try:
                    with LLMConfigManager._lock:
                        result = self.services.provider_save(**{**arguments, "preserve_runtime_route": True})
                except OperationError as exc:
                    if exc.code != "PROVIDER_ROUTE_CHANGE_REQUIRED":
                        raise
                else:
                    self._emit({"type": "event", "project": "", "payload": {
                        "event": "provider_request_preferences_changed", "operation": operation,
                        "provider_id": arguments["provider_id"], "runtime_reload": False,
                    }})
                    return {**result, "runtime_reload": False, "retired_projects": [], "effective_from": "next_model_request"}
            if self._root_admissions or self._active_processes or self._active_btw:
                raise OperationError(
                    "PROVIDER_SWITCH_BUSY",
                    "Wait for the active main process/sidecar to reach a safe boundary before switching provider.",
                    details={
                        "active_projects": sorted(self._root_admissions),
                        "active_requests": len(self._active_processes),
                        "active_sidecars": len(self._active_btw),
                    },
                )
            result = (self.services.provider_switch(str(arguments.get("provider_id", "")))
                      if operation == "provider.switch" else self.services.invoke(operation, arguments))
        self._emit({
            "type": "event", "project": "", "payload": {
                "event": "provider_switched" if operation == "provider.switch" else "provider_configuration_changed",
                "provider_id": str(arguments.get("provider_id", "")),
                "operation": operation,
                "runtime_reload": False,
                "effective_from": "next_task",
                "retired_projects": [],
            },
        })
        return {
            **result,
            "runtime_reload": False,
            "effective_from": "next_task",
            "retired_projects": [],
            "stop_errors": [],
        }

    def _on_daemon_event(self, project: str, event: dict) -> None:
        task_id = str(event.get("task_id") or event.get("process_id") or "")
        request_id = ""
        sidecar_id = str(event.get("sidecar_id") or "")
        receipt = event.get("result") or {}
        if event.get("event") == "command_result" and isinstance(receipt, dict) and receipt.get("accepted") is True:
            sidecar_id = sidecar_id or str(receipt.get("sidecar_id") or "")
        private_review = False
        btw_request = self._btw_requests.get(sidecar_id) if sidecar_id else None
        if btw_request is not None and btw_request[1] == project:
            request_id, _, private_review = btw_request
        if task_id:
            request_id = request_id or self._task_requests.get(task_id, ("", ""))[0]
        if (sidecar_id and not private_review and isinstance(receipt, dict) and receipt.get("accepted") is True
                and self._observer is not None and self._observer.trial is not None):
            self._observer.trial.admitted(request_id, receipt)
        message = {"type": "event", "project": project, "request_id": request_id, "payload": event}
        if private_review:
            self._emit(message, observe_body=False)
        else:
            self._emit(message)

    def _storage_projection(self, project: str, workspace: str):
        """Only the binding pool owns ready facades. A status poll never waits for an open."""
        from backend.core.storage import get_storage, peek_storage
        key = project, workspace
        try:
            ready = peek_storage(workspace, wait=False, touch=True)
        except (OSError, RuntimeError, ValueError) as exc:
            return None, str(exc), False
        with self._projection_lock:
            # Surface an open error once. A future poll may attempt a fresh
            # read, without caching a transient failure for the Host lifetime.
            error = self._storage_projection_errors.pop(key, "")
            if ready is not None:
                return ready, "", False
            if error:
                return None, error, False
            if key not in self._storage_projection_inflight:
                future = self._summary_pool.submit(get_storage, workspace)
                self._storage_projection_inflight[key] = future

                def completed(done) -> None:
                    try:
                        done.result()
                        failure = ""
                    except Exception as exc:
                        failure = str(exc) or type(exc).__name__
                    with self._projection_lock:
                        if self._storage_projection_inflight.get(key) is not done:
                            return
                        self._storage_projection_inflight.pop(key)
                        if failure:
                            self._storage_projection_errors[key] = failure
                    self._emit({"type": "event", "project": project, "payload": {
                        "event": "storage_health" if failure else "runtime_projection_ready",
                        "state_available": not failure,
                        "message": failure,
                    }})

                future.add_done_callback(completed)
            return None, "", True

    def _runtime_status(self, project: str) -> dict:
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        project_info = next(
            (item for item in self.services.project_list()
             if str(item.get("name", "")) == project),
            None,
        )
        if project_info is None or not project_info.get("workspace"):
            raise OperationError("PROJECT_NOT_FOUND", f"Project '{project}' was not found")
        empty_conversations = {
            "main_conversation": [], "agent_conversations": {},
            "conversation_process_id": "", "session_id": "",
        }
        durable = dict(empty_conversations)
        durable_processes: dict[str, dict] = {}
        storage_projection_errors: list[dict[str, str]] = []
        storage, projection_error, projection_pending = self._storage_projection(
            project, str(project_info["workspace"]),
        )
        if projection_error:
            storage_projection_errors.append({
                "surface": "storage_open", "message": projection_error,
            })

        def read_projection(surface: str, reader, fallback):
            if storage is None:
                return fallback
            try:
                return reader()
            except Exception as exc:
                storage_projection_errors.append({
                    "surface": surface, "message": str(exc),
                })
                return fallback

        if storage is not None:
            all_b_conversations = read_projection(
                "project_b_conversations", storage.read_project_b_conversations, {},
            )
            from backend.core.storage import StorageRuntime
            durable = read_projection(
                "latest_conversations",
                (lambda: storage.read_latest_conversations(agent_conversations=all_b_conversations))
                if isinstance(storage, StorageRuntime) else storage.read_latest_conversations,
                dict(empty_conversations),
            )
            durable["agent_conversations"] = {
                **all_b_conversations,
                **dict(durable.get("agent_conversations") or {}),
            }
            durable_processes = read_projection(
                "project_b_processes", storage.read_project_b_processes, {},
            )
            durable_root = read_projection(
                "latest_root_process", lambda: storage.read_latest_root_process(), None,
            )
            if isinstance(durable_root, dict) and durable_root.get("process_id"):
                durable_processes[str(durable_root["process_id"])] = durable_root
            from backend.core.loop.permission_broker import project_stored_permissions
            durable_processes = project_stored_permissions(durable_processes)
        if durable.get("session_id"):
            self._sessions[project] = str(durable["session_id"])
        if durable.get("conversation_process_id"):
            self._conversation_processes[project] = str(durable["conversation_process_id"])
        client = self._get_daemon(project, start=False)
        if client is None:
            result: dict = {"daemon_online": False, "processes": durable_processes,
                            "recent_tool_executed": [],
                            **durable}
        else:
            try:
                result = client.send_command({"cmd": "loop_status"})
                result["daemon_online"] = True
            except Exception as exc:
                storage_projection_errors.append({
                    "surface": "daemon_loop_status", "message": str(exc),
                })
                result = {
                    "daemon_online": True,
                    "processes": {},
                    "recent_tool_executed": [],
                }
            result["processes"] = {
                **durable_processes,
                **dict(result.get("processes") or {}),
            }
            # SQLite/CAS is the transcript authority.  The daemon status payload
            # supplies live process state only; its in-memory provider transcript
            # must never replace or duplicate the public conversation.
            if storage is not None:
                live_agent_conversations = dict(result.get("agent_conversations") or {})
                result.update(durable)
                result["agent_conversations"] = {
                    **live_agent_conversations,
                    **dict(durable.get("agent_conversations") or {}),
                }
        if storage is not None and isinstance(storage, StorageRuntime):
            from backend.core.loop.asset_maintenance import AssetMaintenance
            def asset_projection():
                service = AssetMaintenance(storage)
                ref = service.current_ref()
                cached = self._asset_projections.get(project)
                if cached is None or cached[0] != ref:
                    cached = ref, [service.summary(asset) for asset in service.read(ref).values()
                                   if not asset.get("retired")]
                    self._asset_projections[project] = cached
                return cached[1]
            records = []
            processes = result["processes"]
            for record in read_projection("asset_maintenance", asset_projection, []):
                owner = processes.get(record["process_id"], {})
                # Only an offered or accepted assignment can execute for this
                # asset. A historical process projection can outlive delivery.
                active = record["work_state"] in {"offered", "accepted"} and bool(owner.get("execution_active"))
                work_state = ("unaccepted" if record["work_state"] == "offered"
                              and owner.get("closeout_state") == "finalized" else record["work_state"])
                asset = {**record, "execution_active": active and work_state != "unaccepted", "work_state": work_state}
                records.append(asset)
                if owner:
                    processes[asset["process_id"]] = {
                        **owner, "maintained_assets": [*owner.get("maintained_assets", []), asset],
                    }
            result["asset_maintenance"] = records
        if storage_projection_errors:
            current_storage = dict(result.get("storage") or {})
            current_reasons = list(current_storage.get("reasons") or [])
            result["storage"] = {
                **current_storage,
                "level": "blocked",
                "reasons": list(dict.fromkeys([
                    *current_reasons, "storage_projection_failed",
                ])),
                "message": "; ".join(
                    f"{item['surface']}: {item['message']}"
                    for item in storage_projection_errors
                ),
                "projection_errors": storage_projection_errors,
            }
        elif projection_pending:
            result["storage"] = {
                "level": "initializing",
                "reasons": ["storage_projection_initializing"],
                "message": "Loading durable conversation and process state",
            }
        provider_state = self.services.provider_status()
        live_routes = {p["id"]: p for p in result.get("provider_routes", [])}
        result["providers"] = [
            {"id": provider["id"], "breaker_state": "unobserved",
             "failures": None, "available": provider.get("api_key_present", False) or provider.get("auth_mode") == "none",
             "health_supported": bool(provider_state["failover_enabled"]),
             **live_routes.get(provider["id"], {}),
             **({"available": False} if live_routes.get(provider["id"], {}).get("breaker_state") in {"open", "unavailable"}
                or live_routes.get(provider["id"], {}).get("probe_inflight") else {}),
             "health_scope": project}
            for provider in provider_state["providers"]
        ]
        result["active_provider"] = provider_state["active_provider"]
        return result

    @staticmethod
    def _counts_from_statuses(statuses) -> dict:
        values = []
        for value in statuses:
            if isinstance(value, dict):
                closeout = value.get("closeout_state")
                values.append("closing" if closeout == "pending" else
                              "closeout_failed" if closeout == "failed" else "" if value.get("status") in {"running", "cancelling"} and value.get("execution_active") is False
                              else str(value.get("status") or ""))
            else:
                values.append(str(value or ""))
        return {
            "active_process_count": sum(
                value in {"running", "cancelling"} for value in values
            ),
            "waiting_process_count": sum(
                value in {"waiting", "awaiting_user", "recovering", "resume_available",
                          "recovery_review_required", "orphaned", "blocked", "closing"}
                for value in values
            ),
            "finished_process_count": sum(
                value in {"completed", "failed", "timed_out", "cancelled", "killed", "closeout_failed"}
                for value in values
            ),
        }

    def _unavailable_summary(self, name: str, message: str, *, identity=None) -> dict:
        with self._summary_lock:
            previous = dict(self._summary_cache.get(name) or {}) if (
                identity is None or self._summary_identities.get(name) == identity
            ) else {}
        observed_at = str(previous.get("observed_at") or "")
        return {
            **{
                "active_process_count": 0, "waiting_process_count": 0,
                "finished_process_count": 0, "durable_status": "",
            },
            **previous,
            "daemon_online": False,
            "state_available": False,
            "summary_error": str(message)[:500],
            "last_known_at": observed_at,
            "stale": bool(previous),
        }

    def _durable_project_summary(
        self, item: dict, observed_at: float, *, live_error: str = "",
    ) -> tuple[str, dict, bool]:
        """Project-list fallback backed by the authoritative SQLite projection.

        A warm daemon is useful for fresher in-flight state, but it must not be
        a single point of failure for the project table.  A busy/restarting
        daemon can miss the short list deadline while its durable terminal or
        waiting state remains perfectly readable.  Preserve that fact and mark
        it stale instead of turning the whole project into ``Unavailable``.
        """
        name = str(item.get("name") or "")
        try:
            workspace = str(item.get("workspace") or "")
            if not workspace:
                raise ValueError("project workspace is not configured")
            from backend.core.storage import read_project_list_status
            latest = read_project_list_status(workspace)
            status = str((latest or {}).get("status") or "")
            return name, {
                "daemon_online": False,
                "state_available": True,
                "summary_error": str(live_error)[:500],
                "durable_status": status,
                **self._counts_from_statuses(
                    dict(latest["process_states"]).values() if latest and "process_states" in latest else
                    dict(latest["process_statuses"]).values()
                    if latest and "process_statuses" in latest else [status]),
                "count_scope": "all_executions",
                # Stored running labels do not prove that an executor is alive.
                "active_process_count": 0,
                "observed_at": observed_at,
                "last_known_at": str((latest or {}).get("updated_at") or ""),
                "stale": bool(live_error),
            }, True
        except Exception as exc:
            message = str(exc)
            if live_error:
                message = f"daemon: {str(live_error)[:240]}; storage: {message}"
            return name, self._unavailable_summary(name, message), False

    def _read_project_summary(self, item: dict) -> tuple[str, dict, bool]:
        """Read one independent projection without ever starting a daemon."""
        name = str(item.get("name") or "")
        observed_at = time.time()
        client = self._get_daemon(name, start=False)
        if client is None:
            return self._durable_project_summary(item, observed_at)
        try:
            status = client.send_command({"cmd": "loop_status"}, timeout=0.75)
            processes = dict(status.get("processes") or {})
            from backend.core.storage import read_project_list_status
            projection_error = ""
            try:
                durable = read_project_list_status(str(item.get("workspace") or "")) or {}
            except Exception as exc:
                # A damaged history must not hide still-running work. Explicitly
                # mark this as a partial count rather than claiming reconciliation.
                durable = {}
                projection_error = str(exc)[:500]
            statuses = {pid: {**(value if isinstance(value, dict) else {"status": value}),
                              "execution_active": False}
                        for pid, value in dict(durable.get("process_states")
                            or durable.get("process_statuses") or {}).items()}
            statuses.update(processes)
            return name, {
                "daemon_online": True, "state_available": True,
                "summary_error": projection_error, "durable_status": "",
                **self._counts_from_statuses(statuses.values()),
                "count_scope": "live_executions" if projection_error else "all_executions",
                "observed_at": observed_at, "last_known_at": "", "stale": bool(projection_error),
            }, True
        except Exception as exc:
            return self._durable_project_summary(
                item, observed_at, live_error=str(exc),
            )

    def _runtime_summaries(self, projects: list[dict] | None = None, *, defer_cold: bool = False) -> dict:
        """Return the project-list read model without putting warm data on RPC.

        A cached projection is returned immediately and refreshed in the
        background.  Only projects which have never produced a projection are
        allowed to consume the aggregate cold-start deadline.  Completion of a
        background refresh emits ``project_summary_updated`` when the semantic
        state changed, so the Dashboard remains event-driven without making a
        slow or temporarily unreachable daemon part of the list's critical
        path.
        """
        projects = list(projects if projects is not None else self.services.project_list())
        # A name can be reused after deletion or point at another workspace.
        # Retire its old read before even the coalesced response uses a cache.
        identities = {
            str(item.get("name") or ""): (
                str(item.get("project_id") or ""), str(item.get("workspace") or ""),
            ) for item in projects
        }
        with self._summary_lock:
            for name, identity in self._summary_identities.items():
                if identities.get(name) != identity:
                    self._summary_cache.pop(name, None)
                    self._summary_inflight.pop(name, None)
            self._summary_identities = identities
        started = time.perf_counter()
        # A little above one second covers first-open SQLite/schema setup on a
        # normal Windows disk while remaining one aggregate deadline. Twenty
        # slow daemons still cost 1.25s total, never 20 individual timeouts.
        deadline_seconds = 0 if defer_cold else 1.25
        if not self._summary_refresh_lock.acquire(blocking=False):
            summaries = {}
            for item in projects:
                name = str(item.get("name") or "")
                with self._summary_lock:
                    cached = (dict(self._summary_cache.get(name) or {})
                              if self._summary_identities.get(name) == identities[name] else {})
                summaries[name] = cached or ({"summary_pending": True} if defer_cold else self._unavailable_summary(
                    name, "project summary refresh is already running", identity=identities[name],
                ))
            return {"projects": summaries, "refresh_coalesced": True,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2)}
        try:
            def remember(future, name, identity) -> None:
                if future.cancelled():
                    return
                try:
                    name, summary, cacheable = future.result()
                except Exception as exc:
                    summary = self._unavailable_summary(name, str(exc), identity=identity)
                    cacheable = False
                semantic_keys = (
                    "daemon_online", "state_available", "summary_error",
                    "durable_status", "active_process_count",
                    "waiting_process_count", "finished_process_count", "stale",
                )
                with self._summary_lock:
                    if (self._summary_identities.get(name) != identity
                            or self._summary_inflight.get(name) is not future):
                        return
                    previous = dict(self._summary_cache.get(name) or {})
                    self._summary_inflight.pop(name, None)
                    # A failed refresh is a current observation too. Returning
                    # the previous healthy cache on the next poll would erase
                    # its error before any successful read established recovery.
                    if cacheable or summary.get("state_available") is False:
                        self._summary_cache[name] = dict(summary)
                # Cold/offline SQLite projections may finish after the bounded
                # overview response. Publish the completed read-model fact so
                # the Dashboard refreshes once, instead of waiting for a poll.
                changed = not previous or any(
                    previous.get(key) != summary.get(key) for key in semantic_keys
                )
                if changed:
                    self._emit({
                        "type": "event",
                        "payload": {
                            "event": "project_summary_updated",
                            "project": name,
                            "project_id": identity[0],
                            "state_available": bool(summary.get("state_available", False)),
                            # This is the same safe read-model projection the
                            # overview endpoint returns, not a second status
                            # channel. Consumers can update one row directly
                            # instead of querying the whole table again.
                            "summary": dict(summary),
                        },
                    })

            futures = {}
            cold_futures = {}
            summaries: dict[str, dict] = {}
            for item in projects:
                name = str(item.get("name") or "")
                with self._summary_lock:
                    if self._summary_identities.get(name) != identities[name]:
                        summaries[name] = self._unavailable_summary(
                            name, "project changed during summary refresh", identity=identities[name],
                        )
                        continue
                    cached = dict(self._summary_cache.get(name) or {})
                    future = self._summary_inflight.get(name)
                    if future is None or future.done():
                        future = self._summary_pool.submit(
                            self._read_project_summary, item,
                        )
                        self._summary_inflight[name] = future
                        future.add_done_callback(
                            lambda done, project_name=name, identity=identities[name]: remember(done, project_name, identity),
                        )
                futures[future] = name
                if cached:
                    summaries[name] = cached
                else:
                    cold_futures[future] = name

            # Warm projections never wait on a daemon.  For first display only,
            # share one small deadline across all missing projects.
            done, pending = wait(tuple(cold_futures), timeout=deadline_seconds)
            for future in done:
                name = cold_futures[future]
                try:
                    _name, summary, _cacheable = future.result()
                    summaries[name] = summary
                except Exception as exc:
                    summaries[name] = self._unavailable_summary(name, str(exc), identity=identities[name])
            for future in pending:
                name = cold_futures[future]
                summaries[name] = {"summary_pending": True} if defer_cold else self._unavailable_summary(
                    name, f"project summary exceeded the aggregate {deadline_seconds:g}s deadline",
                    identity=identities[name],
                )
            # A coalesced request may replace an owner while this request waits
            # for its cold read. Never join that old result to newer metadata.
            with self._summary_lock:
                for name in list(summaries):
                    if self._summary_identities.get(name) != identities[name]:
                        summaries[name] = self._unavailable_summary(
                            name, "project changed during summary refresh", identity=identities[name],
                        )
            return {
                "projects": summaries, "refresh_coalesced": False,
                "deadline_ms": int(deadline_seconds * 1000),
                "timed_out_projects": len(pending),
                "warm_projects": len(projects) - len(cold_futures),
                "duration_ms": round((time.perf_counter() - started) * 1000, 2),
            }
        finally:
            self._summary_refresh_lock.release()

    def _project_overview(self, *, defer_cold: bool = False) -> dict:
        """One native round trip for project metadata and status projection."""
        projects = self.services.project_list()
        summary_result = self._runtime_summaries(projects, defer_cold=True) if defer_cold else self._runtime_summaries(projects)
        summaries = dict(summary_result.get("projects") or {})
        return {
            **summary_result,
            "projects": [
                {**item, "runtime_summary": dict(
                    summaries.get(str(item.get("name") or "")) or {}
                )}
                for item in projects
            ],
        }

    def _runtime_trace(self, project: str, arguments: dict) -> dict:
        """Read a task trace through the native data plane (never MCP)."""
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        project_info = next(
            (item for item in (self.services.project_list() + self.services.project_list_archived())
             if str(item.get("name", "")) == project),
            None,
        )
        if project_info is None or not project_info.get("workspace"):
            raise OperationError("PROJECT_NOT_FOUND", f"Project '{project}' was not found")
        from backend.core.loop.trace import list_traces, read_trace, read_trace_detail
        from backend.core.storage import get_storage
        from pathlib import Path
        workspace = Path(str(project_info["workspace"])).resolve()
        action = str(arguments.get("action") or "read")
        if action == "detail":
            ref = str(arguments.get("ref", ""))
            view = arguments.get("view")
            if view in {"input_sources", "input_source", "input_tools"}:
                if view == "input_source" and "source_index" not in arguments:
                    raise OperationError("INVALID_ARGUMENTS", "source_index is required")
                from backend.core.loop.request_input import read_request_input_view
                try:
                    detail = read_request_input_view(lambda reference: read_trace_detail(workspace, reference), ref,
                        source_index=arguments.get("source_index") if view == "input_source" else None,
                        offset=arguments.get("offset", 0), tools=view == "input_tools")
                except ValueError as exc:
                    raise OperationError(str(exc), str(exc)) from exc
            elif view in {"record_sources", "record_source"}:
                if view == "record_source" and "source_index" not in arguments:
                    raise OperationError("INVALID_ARGUMENTS", "source_index is required")
                from backend.core.loop.trace_record import read_record_view
                try:
                    detail = read_record_view(lambda reference: read_trace_detail(workspace, reference), ref,
                        for_dashboard=arguments.get("presentation") == "tool",
                        **({"source_index": arguments.get("source_index"), "offset": arguments.get("offset", 0)}
                           if view == "record_source" else {}))
                except ValueError as exc:
                    raise OperationError(str(exc), str(exc)) from exc
            elif view:
                raise OperationError("INVALID_ARGUMENTS", "Unknown trace detail view")
            else:
                detail = read_trace_detail(workspace, ref)
            result = {"ref": ref, "detail": detail}
        elif action == "list":
            result = {"traces": list_traces(workspace, limit=100)}
        elif action in {"summary", "index", "block"}:
            trace_id = str(arguments.get("trace_id") or arguments.get("task_id") or "")
            if not trace_id:
                raise OperationError("INVALID_ARGUMENTS", "trace_id is required")
            from backend.core.loop.trace import TraceJournal
            try:
                with TraceJournal(workspace, trace_id) as journal:
                    if action == "summary":
                        result = journal.read_summary(process_id=str(arguments.get("process_id") or ""),
                                                      include_recent=arguments.get("include_recent", True) is not False)
                    elif action == "index":
                        result = journal.read_index(process_id=str(arguments.get("process_id") or ""),
                            after_seq=int(arguments.get("after_seq", -1)), limit=int(arguments.get("limit", 200)),
                            snapshot=arguments.get("snapshot"))
                    else:
                        result = journal.read_block(arguments.get("body_ref"),
                            after_seq=int(arguments["after_seq"]) if "after_seq" in arguments else None,
                            limit=int(arguments.get("limit", 500)))
            except ValueError as exc:
                message = str(exc)
                raise OperationError(message if message.startswith("TRACE_") else "INVALID_ARGUMENTS", message) from exc
        else:
            trace_id = str(arguments.get("trace_id") or arguments.get("task_id") or "")
            if not trace_id:
                raise OperationError("INVALID_ARGUMENTS", "trace_id is required")
            result = read_trace(
                workspace,
                trace_id,
                after_seq=int(arguments.get("after_seq", 0) or 0),
                limit=int(arguments.get("limit", 500) or 500),
                process_id=str(arguments.get("process_id") or ""),
                include_deltas=arguments.get("include_deltas", True) is not False,
            )
        return {"project": project, **result}

    def _runtime_usage(
        self, project: str = "", *, limit: int = 100, cursor: str = "", day_offset_minutes: int = 0,
    ) -> dict:
        """Read SQLite task usage without starting project daemons."""
        from backend.core.storage import get_storage, StorageBlocked, StorageReferenceMissing, StorageCorruptionDetected
        from pathlib import Path

        projects = self.services.project_list() + self.services.project_list_archived()
        if project:
            projects = [
                item for item in projects
                if str(item.get("name") or "") == project
            ]
            if not projects:
                raise OperationError("PROJECT_NOT_FOUND", f"Unknown project: {project}")

        aggregate = {
            "task_count": 0, "provider_calls": 0,
            "input_tokens": 0, "output_tokens": 0,
            "cache_read_tokens": 0, "cache_write_tokens": 0,
            "duration_ms": 0.0, "tool_calls": 0,
        }
        project_rows: list[dict] = []
        detail_tasks: list[dict] = []
        daily: dict[str, dict] = {}
        undated_tasks = 0
        detail_page: dict = {
            "limit": max(1, min(int(limit), 1000)), "cursor": "",
            "next_cursor": None, "has_more": False,
            "scope": "overview_has_no_task_page",
            "summary_scope": "all_configured_projects",
        }
        def read_usage(item):
            name = str(item.get("name") or "")
            workspace = str(item.get("workspace") or "")
            try:
                from .application.project_lifecycle import workspace_missing
                if workspace_missing(workspace):
                    raise ValueError(f"Workspace does not exist: {workspace}")
                store = get_storage(workspace)
                identity = str(getattr(getattr(store, "paths", None), "project_id", "") or Path(workspace).resolve())
                return name, store.read_task_usage(
                    limit=limit, cursor=cursor if project else "", day_offset_minutes=day_offset_minutes,
                ), "", identity
            except (OSError, ValueError, StorageBlocked, StorageReferenceMissing, StorageCorruptionDetected) as exc:
                return name, {}, str(exc), ""

        # Independent project reads share the existing bounded projection pool.
        futures = [self._summary_pool.submit(read_usage, item) for item in projects
                   if item.get("name") and item.get("workspace")]
        identities = {}
        for future in futures:
            name, usage, failure, identity = future.result()
            if failure:
                project_rows.append({"project": name, "error": failure})
                continue
            if identity in identities:
                project_rows.append({"project": name, "alias_of": identities[identity]})
                continue
            identities[identity] = name
            summary = dict(usage.get("summary") or {})
            for key in aggregate:
                aggregate[key] += summary.get(key, 0) or 0
            project_rows.append({"project": name, **summary})
            detail_tasks.extend({"project": name, **item} for item in usage.get("tasks", []))
            for day in usage.get("daily", []):
                bucket = daily.setdefault(day["date"], {"date": day["date"]})
                for key, value in day.items():
                    if key != "date":
                        bucket[key] = bucket.get(key, 0) + value
            undated_tasks += int(usage.get("undated_tasks", 0))
            if project:
                detail_page = dict(usage.get("page") or detail_page)
        if not project:
            detail_tasks.sort(key=lambda item: (str(item.get("updated_at") or ""), str(item.get("task_id") or "")), reverse=True)
            detail_tasks = detail_tasks[:max(1, min(int(limit), 1000))]
            detail_page["scope"] = "recent_root_tasks_across_projects"
            detail_page["has_more"] = int(aggregate["task_count"]) > len(detail_tasks)
        input_tokens = int(aggregate["input_tokens"])
        aggregate["cache_hit_ratio"] = (
            round(int(aggregate["cache_read_tokens"]) / input_tokens, 4)
            if input_tokens else 0.0
        )
        return {
            "scope": "project" if project else "overview",
            "project": project,
            "summary": aggregate,
            "projects": project_rows,
            "tasks": detail_tasks,
            "daily": [daily[day] for day in sorted(daily)],
            "day_offset_minutes": day_offset_minutes,
            "undated_tasks": undated_tasks,
            "cost_usd": None,
            "complete": not any(item.get("error") for item in project_rows),
            "page": detail_page,
        }

    def _runtime_chat(
        self, request_id: str, arguments: dict, *, action: str = "chat",
    ) -> dict:
        request_started_monotonic = time.monotonic()
        request_started_at = datetime.now(timezone.utc).isoformat()
        project = str(arguments.get("project", ""))
        # Ordinary chat/recovery owns the one-root admission lease.  A decision
        # is a control message for an already parked process inside that tree,
        # not a competing root task.  It must be allowed through while A is
        # awaiting B/user input; the daemon still verifies the exact
        # process_id + decision_id before resuming anything.
        owns_root_admission = action != "decision"
        if owns_root_admission:
            with self._daemon_lock:
                if project in self._root_admissions:
                    from backend.core.errors import error_payload
                    info = error_payload("SUPERVISOR_BUSY", next_actions=[
                        {"action": "wait_for_current_A_then_retry"},
                        {"action": "interrupt_current_A_with_confirmation"},
                    ])["error_info"]
                    raise OperationError("SUPERVISOR_BUSY", info["message"], details=info)
                self._root_admissions.add(project)
        try:
            return self._runtime_chat_admitted(
                request_id, arguments, action=action,
                request_started_monotonic=request_started_monotonic,
                request_started_at=request_started_at,
            )
        finally:
            with self._daemon_lock:
                if owns_root_admission:
                    self._root_admissions.discard(project)
                admission = self._admission_requests.pop(request_id, None)
                self._cancelled_requests.discard(request_id)
            if admission is not None:
                self._task_requests.pop(admission[1], None)
            self._active_processes.pop(request_id, None)

    def _runtime_chat_admitted(
        self, request_id: str, arguments: dict, *, action: str = "chat",
        request_started_monotonic: float | None = None,
        request_started_at: str = "",
    ) -> dict:
        request_started_monotonic = (
            request_started_monotonic
            if request_started_monotonic is not None else time.monotonic()
        )
        request_started_at = request_started_at or datetime.now(timezone.utc).isoformat()
        project = str(arguments.get("project", ""))
        raw_message = str(arguments.get("message", ""))
        integrity_error = unicode_integrity_error(raw_message)
        if integrity_error:
            raise OperationError(
                "INPUT_ENCODING_CORRUPTED",
                integrity_error + "; the prompt was not sent to the provider",
            )
        message = raw_message
        process_id = str(arguments.get("process_id", ""))
        if not project or (action != "resume" and not message):
            raise OperationError("INVALID_ARGUMENTS", "project and message are required")
        decision_id = str(arguments.get("decision_id", ""))
        session_mode = str(arguments.get("session_mode") or "continue")
        if session_mode not in {"continue", "fresh"}:
            raise OperationError(
                "INVALID_ARGUMENTS", "session_mode must be continue or fresh",
            )
        if session_mode == "fresh" and action != "chat":
            raise OperationError(
                "INVALID_ARGUMENTS", "session_mode=fresh is only valid for runtime.chat",
            )
        if action == "decision" and (
            not process_id or not decision_id or not str(arguments.get("task_id") or "")
        ):
            raise OperationError(
                "INVALID_ARGUMENTS",
                "runtime.decision requires task_id, process_id, and decision_id",
            )
        if action == "resume" and not process_id:
            raise OperationError(
                "INVALID_ARGUMENTS", "runtime.recovery.resume requires process_id",
            )
        supplied_digest = str(arguments.get("message_utf8_sha256") or "").lower()
        actual_digest = hashlib.sha256(message.encode("utf-8", "strict")).hexdigest()
        if supplied_digest and supplied_digest != actual_digest:
            raise OperationError(
                "INPUT_INTEGRITY_MISMATCH",
                "The prompt changed between the terminal and Native Host; it was not sent to the provider",
                details={"expected_sha256": supplied_digest, "actual_sha256": actual_digest},
            )

        project_info = next(
            (item for item in self.services.project_list()
             if str(item.get("name", "")) == project),
            None,
        )
        expected_project_id = str(arguments.get("expected_project_id") or "")
        expected_workspace = str(arguments.get("expected_workspace") or "")
        if (project_info is None or not project_info.get("workspace")) and (
            expected_project_id or expected_workspace
        ):
            raise OperationError("PROJECT_NOT_FOUND", f"Project '{project}' was not found")
        workspace = (
            os.path.normcase(os.path.realpath(str(project_info["workspace"])))
            if project_info and project_info.get("workspace") else ""
        )
        existing_paths = None
        if workspace:
            from backend.core.storage import resolve_existing_storage_paths
            try:
                existing_paths = resolve_existing_storage_paths(workspace)
            except (OSError, ValueError):
                existing_paths = None
        project_id = str(existing_paths.project_id if existing_paths is not None else "")
        if expected_project_id and expected_project_id != project_id:
            raise OperationError(
                "PROJECT_IDENTITY_MISMATCH",
                "The active Dashboard project no longer matches the Host project identity",
                details={"project": project, "expected_project_id": expected_project_id,
                         "actual_project_id": project_id},
            )
        if expected_workspace and os.path.normcase(os.path.realpath(expected_workspace)) != workspace:
            raise OperationError(
                "PROJECT_WORKSPACE_MISMATCH",
                "The active Dashboard workspace no longer matches the Host project workspace",
                details={"project": project, "expected_workspace": expected_workspace,
                         "actual_workspace": workspace},
            )
        if action == "chat" and project_info and project_info.get("workspace"):
            self._track_project_documents(project, str(project_info["workspace"]))

        task_id = str(arguments.get("task_id", "")) or str(uuid.uuid4())
        experience_binding = None
        if "experience_binding" in arguments:
            if action != "chat":
                raise OperationError("INVALID_ARGUMENTS", "An experience binding selects materials for a new task.")
            from backend.core.storage.models import ExperienceError
            try:
                experience_binding = self.services.experience.bind_task(
                    project, project_id, arguments["experience_binding"], task_id,
                )
            except ExperienceError as exc:
                raise OperationError(exc.code, str(exc), details=exc.details) from exc
        hard_seconds = max(self.limits.max_task_seconds, self.limits.max_task_hard_seconds)
        self._task_requests[task_id] = (request_id, project)
        with self._daemon_lock:
            self._admission_requests[request_id] = (project, task_id)
        # Transport acceptance is deliberately earlier than project recovery,
        # governance compilation and daemon process admission.  The Dashboard
        # can now distinguish a live accepted request from an unresponsive Host.
        self._emit({
            "type": "event", "project": project, "request_id": request_id,
            "payload": {
                "event": "runtime_ack", "stage": "accepted",
                "task_id": task_id, "process_id": "",
                "project_id": project_id, "workspace": workspace,
                "wait_timeout_seconds": hard_seconds + 30,
            },
        })
        if session_mode == "fresh":
            # Explicit fresh admission is used by isolated evaluations and can
            # later back a user-visible New Session command.  Never let an old
            # process owner, pending decision or B coordination leak into it.
            self._sessions.pop(project, None)
            self._conversation_processes.pop(project, None)
        if session_mode == "continue" and project not in self._sessions:
            if project_info and project_info.get("workspace"):
                from backend.core.storage import get_storage
                durable = get_storage(
                    str(project_info["workspace"])
                ).read_latest_conversations()
                if durable.get("session_id"):
                    self._sessions[project] = str(durable["session_id"])
                if durable.get("conversation_process_id"):
                    self._conversation_processes[project] = str(
                        durable["conversation_process_id"]
                    )
        client = self._get_daemon(project, start=True)
        assert client is not None
        from backend.core.application.chat_admission import classify_chat_admission
        admission = classify_chat_admission(
            message,
            explicit_task_kind=(
                str(arguments.get("task_kind") or "")
                if action == "chat" and not arguments.get("manual_delegation") else "supervisor"
            ),
        )
        max_steps = max(1, min(int(arguments.get("max_steps", self.limits.max_agent_steps)),
                               self.limits.max_agent_steps))
        host_config = self.services.config_get()
        command: dict[str, Any] = {
            "cmd": "task", "action": action, "task_id": task_id,
            "command_id": "native:" + (request_id or str(uuid.uuid4())),
            "instruction": message, "role": "supervisor",
            "actor_kind": "supervisor",
            "capability_profile_id": admission.capability_profile_id,
            "task_kind": admission.task_kind,
            "admission_reason": admission.reason,
            "max_steps": max_steps,
            "task_description": message[:200],
            "runtime_preferences": {
                "frontend_origin": dict(self.frontend_origin),
                "task_maintenance_enabled": True,
                "auto_compact": bool(host_config.get("auto_compact", True)),
                "agent_routing": host_config.get("agent_routing", "owner"),
                "web_search_mode": str(host_config.get("web_search_mode") or "auto"),
                "web_search_endpoint": str(host_config.get("web_search_endpoint") or ""),
                "web_search_engine": str(host_config.get("web_search_engine") or "duckduckgo"),
                # The daemon persists the authoritative outcome.  Carry the
                # Native Host admission boundary into that process so the
                # durable duration matches what the user actually waited for,
                # including cold daemon/session recovery before agent_step.
                "request_started_at_utc": request_started_at,
                # An explicit per-request/test ceiling is hard. Normal product
                # admission uses the user's four bounded additional segments.
                "execution_step_schedule": ([150, 250, 150, 50]
                    if 'max_steps' not in arguments and self.limits.max_agent_steps == 150 else []),
            },
            "task_budget": {
                "max_agents": self.limits.max_tree_agents,
                "max_provider_calls": self.limits.max_provider_calls,
                "max_output_tokens": self.limits.max_output_tokens,
                "max_seconds": hard_seconds,
                "initial_seconds": self.limits.max_task_seconds if hard_seconds > self.limits.max_task_seconds else 0,
            },
        }
        if experience_binding:
            command["runtime_preferences"]["experience_binding"] = experience_binding
        if "manual_delegation" in arguments:
            if not isinstance(arguments["manual_delegation"], bool) or action != "chat":
                raise OperationError("INVALID_ARGUMENTS", "manual_delegation is a chat-only boolean")
            if arguments["manual_delegation"]:
                command["manual_delegation"] = True
                command["task_kind"] = "supervisor"
                command["admission_reason"] = "explicit_manual_B_creation"
                command["runtime_preferences"]["agent_routing"] = "fresh"
        if action == "decision":
            command["process_id"] = process_id
            command["decision_id"] = decision_id
        elif action == "resume":
            command["process_id"] = process_id
            command["manually_verified"] = bool(arguments.get("manually_verified", False))
            command["verification_note"] = str(arguments.get("verification_note") or "")
        # Targeted decisions and recovery already identify their process/task.
        # The active conversation cursor must not select a different session.
        session_id = self._sessions.get(project) if session_mode == "continue" and action == "chat" else None
        if session_id:
            command["session_id"] = session_id
            command["conversation_process_id"] = self._conversation_processes.get(project, "")

        def on_ack(ack: dict) -> None:
            process_id = str(ack.get("process_id", ""))
            if process_id:
                self._active_processes[request_id] = (project, process_id)
            self._emit({"type": "event", "project": project,
                        "request_id": request_id,
                        "payload": {"event": "runtime_ack", "stage": "admitted", **ack,
                                    "project_id": project_id, "workspace": workspace,
                                    "wait_timeout_seconds": hard_seconds + 30}})
            if request_id in self._cancelled_requests and process_id:
                self._runtime_stop(
                    project, process_id, reason="cancelled_during_admission", wait_timeout=0,
                )

        try:
            if request_id in self._cancelled_requests:
                raise OperationError(
                    "REQUEST_CANCELLED", "Request was cancelled before daemon admission",
                )
            try:
                complete = client.send_task(
                    command, timeout=hard_seconds + 15, on_ack=on_ack,
                )
            except RuntimeError as exc:
                if session_id and "Session not found" in str(exc):
                    self._sessions.pop(project, None)
                    command.pop("session_id", None)
                    complete = client.send_task(
                        command, timeout=hard_seconds + 15, on_ack=on_ack,
                    )
                elif "timed out" in str(exc).lower():
                    active = self._active_processes.get(request_id)
                    cancellation = {}
                    if active is not None:
                        try:
                            cancellation = self._runtime_stop(
                                active[0], active[1], reason="native_host_timeout",
                                wait_timeout=10.0,
                            )
                        except Exception as cancel_exc:
                            # Preserve the primary task timeout.  A daemon whose
                            # event loop is occupied may also fail to acknowledge
                            # cancellation; that is diagnostic detail, not a
                            # replacement error that hides the original cause.
                            cancellation = {
                                "requested": False,
                                "error_code": "CANCELLATION_COMMAND_FAILED",
                                "message": str(cancel_exc),
                            }
                    if cancellation.get("tree_terminal") is True:
                        status = "The task tree reached a terminal state."
                    elif cancellation.get("tree_terminal") is False and (
                        cancellation.get("requested") or cancellation.get("already_cancelling")
                    ):
                        status = "Cancellation is still in progress."
                    elif active is None:
                        status = "No process admission was acknowledged. Cancellation is unconfirmed."
                    else:
                        status = "Cancellation is unconfirmed."
                    raise OperationError(
                        "AGENT_TASK_TIMEOUT",
                        f"Native Host task wait expired. {status}",
                        details={"cancellation": cancellation},
                    ) from exc
                elif isinstance(exc, DaemonCommandError):
                    raise OperationError(
                        exc.code, exc.message,
                        details={**exc.details, "error_info": exc.error_info},
                    ) from exc
                else:
                    raise
            outcome = complete.get("outcome")
            if not isinstance(outcome, dict):
                raise OperationError("INVALID_RUNTIME_OUTCOME", "Agent completion omitted outcome")
            new_session = str(complete.get("session_id", ""))
            if not outcome.get("task_id") or not outcome.get("process_id") or not new_session:
                raise OperationError(
                    "INVALID_RUNTIME_OUTCOME",
                    "Agent completion omitted task/process/session identity",
                )
            if action == "resume" and str(outcome.get("process_id")) != process_id:
                raise OperationError(
                    "INVALID_RUNTIME_OUTCOME",
                    "Recovery completion did not belong to the claimed process",
                )
            if outcome.get("status") == "completed" and not outcome.get("llm_used", False):
                raise OperationError(
                    "INVALID_RUNTIME_OUTCOME",
                    "A completed real Agent task must prove that the configured LLM was used",
                )
            # The daemon normally derives this from request_started_at_utc.
            # Keep a Host-side monotonic lower bound as a final guard against
            # wall-clock adjustment or an older daemon that omitted it.
            host_elapsed_ms = max(
                # Even an in-memory/test daemon completes a real admitted
                # request. Preserve a positive lower bound so the frontend
                # never renders a completed turn as zero-time work on coarse
                # Windows monotonic clocks.
                0.01, (time.monotonic() - request_started_monotonic) * 1000,
            )
            durable_ms = float(outcome.get("duration_ms", 0.0) or 0.0)
            outcome["duration_ms"] = max(durable_ms, host_elapsed_ms)
            timing = dict(dict(outcome.get("metadata") or {}).get("timing") or {})
            timing.update({
                "request_started_at": timing.get("request_started_at") or request_started_at,
                "host_request_started_at": request_started_at,
                "host_elapsed_ms": round(host_elapsed_ms, 3),
                "end_to_end_elapsed_ms": round(outcome["duration_ms"], 3),
            })
            timing.setdefault("agent_elapsed_ms", round(durable_ms, 3))
            outcome.setdefault("metadata", {})["timing"] = timing
            if new_session and action == "chat":
                self._sessions[project] = new_session
                self._conversation_processes[project] = str(
                    outcome.get("process_id", "")
                )
            return {"project": project, "task_id": outcome.get("task_id", task_id),
                    "process_id": outcome.get("process_id", ""),
                    "session_id": new_session, "response": outcome.get("response", ""),
                    "status": outcome.get("status", ""), "error": outcome.get("error"),
                    "steps_used": outcome.get("steps_used", 0),
                    "llm_used": bool(outcome.get("llm_used", False)), "outcome": outcome}
        finally:
            self._task_requests.pop(task_id, None)
            self._active_processes.pop(request_id, None)
            with self._daemon_lock:
                self._admission_requests.pop(request_id, None)
                self._cancelled_requests.discard(request_id)

    def _runtime_stop(self, project: str, process_id: str, *,
                      reason: str = "user_cancelled", wait_timeout: float = 0.0) -> dict:
        client = self._get_daemon(project, start=False)
        if client is None:
            raise OperationError("RUNTIME_OFFLINE", f"Project '{project}' runtime is offline")
        result = client.send_command({"cmd": "task", "action": "kill",
                                      "process_id": process_id,
                                      "reason": reason,
                                      "wait_timeout": wait_timeout})
        return {"project": project, "process_id": process_id, **result}

    def _runtime_undo(
        self, project: str, process_id: str = "", *,
        checkpoint_id: str = "", preview_only: bool,
    ) -> dict:
        """Preview or commit an immutable, session-only history rewind."""
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        with self._daemon_lock:
            active = (
                project in self._root_admissions
                or any(p == project for p, _ in self._active_processes.values())
            )
        if active:
            raise OperationError(
                "SESSION_UNDO_PROCESS_TREE_ACTIVE",
                "Stop or finish the active A/B tree before rewinding its session.",
            )
        client = self._get_daemon(project, start=True)
        assert client is not None
        command = {
            "cmd": "task",
            "action": "undo_preview" if preview_only else "undo",
            "process_id": process_id or self._conversation_processes.get(project, ""),
        }
        target_process_id = str(command["process_id"] or "")
        if not preview_only:
            if not checkpoint_id:
                raise OperationError(
                    "SESSION_UNDO_CONFIRMATION_REQUIRED",
                    "Preview the rewind and confirm its checkpoint_id first.",
                )
            command["checkpoint_id"] = checkpoint_id
        try:
            result = client.send_command(command, timeout=30)
        except RuntimeError as exc:
            code = str(exc).split(":", 1)[0] or "SESSION_UNDO_FAILED"
            raise OperationError(code, str(exc)) from exc
        if not preview_only:
            current_root = self._conversation_processes.get(project, "")
            updates_root_conversation = (
                not target_process_id or target_process_id == current_root
            )
            if updates_root_conversation and result.get("session_id"):
                self._sessions[project] = str(result["session_id"])
            if updates_root_conversation and result.get("process_id"):
                self._conversation_processes[project] = str(result["process_id"])
        return {"project": project, **result}

    def _runtime_advancement(self, arguments: dict) -> dict:
        project = str(arguments.get("project") or "")
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        client = self._get_daemon(project, start=True)
        result = client.send_command({
            "cmd": "mechanism", "process_id": str(arguments.get("process_id") or self._conversation_processes.get(project, "")),
            **({"mode": arguments["mode"], "expected_revision": arguments.get("expected_revision")}
               if "mode" in arguments else {}),
        }, timeout=30)
        if result.get("error"):
            raise OperationError("MECHANISM_CHANGE_FAILED", str(result["error"]))
        if result.get("process_id") and not arguments.get("process_id"):
            self._conversation_processes[project] = result["process_id"]
            if result.get("session_id"):
                self._sessions[project] = result["session_id"]
        return {"project": project, **result}

    def _runtime_mechanism(self, arguments: dict) -> dict:
        project = str(arguments.get("project") or "")
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        client = self._get_daemon(project, start=True)
        result = client.send_command({"cmd": "mechanism", "task_operation": arguments.get("action", "status"),
            "process_id": str(arguments.get("process_id") or ""),
            "task_id": str(arguments.get("task_id") or ""), "expected_revision": arguments.get("expected_revision"),
            **({'instance_id': str(arguments['instance_id'])} if arguments.get('instance_id') else {}),
            "contract": arguments.get("contract"),
            **({"execution_policy": arguments["execution_policy"]} if "execution_policy" in arguments else {})}, timeout=30)
        if result.get("error"):
            raise OperationError("TASK_MECHANISM_REJECTED", str(result["error"]))
        if arguments.get("action") == "execution_policy_export":
            return self.services.export_execution_policy(project, result["execution_policy"])
        return {"project": project, **result}

    def _runtime_compact(self, project: str, process_id: str = "", *,
                         decision_id: str = "", choice: str = "") -> dict:
        if not project:
            raise OperationError("INVALID_ARGUMENTS", "project is required")
        # A completed conversation may only exist in SQLite after a Dashboard or
        # Daemon restart.  Starting the project daemon here lets its compact
        # command restore that durable root session instead of making the UI
        # manufacture a throw-away live task first.
        client = self._get_daemon(project, start=True)
        assert client is not None
        result = client.send_command({
            "cmd": "task", "action": "compact", "process_id": process_id,
            **({"decision_id": decision_id, "choice": choice} if decision_id or choice else {}),
        }, timeout=135)
        return {"project": project, **result}

    def _publish_review(self, project, arguments, request_id):
        from backend.core.publish import watch_review
        from backend.core.publish.state import PublishError
        from backend.remote.publish_platform import PlatformError
        current = ApplicationServices._publish_project(project)
        try:
            token, evidence = watch_review.start(current, arguments["publish_review"])
            sidecar = token["id"]
            result = None
            self._btw_requests[sidecar] = (request_id, project)
            self._active_btw[request_id] = (project, sidecar)
            try:
                client = self._get_daemon(project, start=True)
                result = client.send_btw({"cmd": "task", "action": "btw", "sidecar_id": sidecar,
                    "question": watch_review.QUESTION, "process_ids": [], "history": [],
                    "publish_evidence": evidence}, timeout=135)
            finally:
                self._btw_requests.pop(sidecar, None)
                self._active_btw.pop(request_id, None)
                receipt = watch_review.finish(current, token, result)
            # No client-supplied opinion, adoption token or task authority.
            return {"project": project, **receipt}
        except (PublishError, PlatformError) as exc:
            raise OperationError(exc.code, "Read the saved follow-up before continuing") from exc

    def _runtime_btw(self, project: str, arguments: dict, request_id: str = "") -> dict:
        if "publish_review" in arguments:
            return self._publish_review(project, arguments, request_id)
        if not project or not str(arguments.get("question") or "").strip():
            raise OperationError(
                "INVALID_ARGUMENTS", "runtime.btw requires project and question",
            )
        review = arguments.get("experience_review")
        review_fields = {"project_id", "pending_id", "version", "context_id", "approved"}
        if review is not None and (not isinstance(review, dict)
                or not review_fields <= review.keys() <= review_fields | {"working_draft"}
                or review["approved"] is not True or arguments.get("lesson_proposal")
                or not all(isinstance(review[key], str) and review[key] for key in (
                    "project_id", "pending_id", "version", "context_id"))):
            raise OperationError("EXPERIENCE_EGRESS_DENIED", "Confirm sending the displayed experience context to the selected model.")
        client = self._get_daemon(project, start=True)
        assert client is not None
        process_ids = list(dict.fromkeys(
            str(item) for item in list(arguments.get("process_ids") or [])
            if str(item)
        ))[:64]
        process_id = str(
            arguments.get("process_id")
            or ("" if arguments.get("lesson_proposal") else self._conversation_processes.get(project, ""))
        )
        if review is not None:
            process_id, process_ids = "", []
        elif not process_ids and process_id:
            process_ids = [process_id]
        sidecar_id = str(arguments.get("sidecar_id") or uuid.uuid4())
        self._btw_requests[sidecar_id] = (request_id, project, review is not None)
        self._active_btw[request_id] = (project, sidecar_id)
        try:
            result = client.send_btw({
                "cmd": "task", "action": "btw",
                "question": str(arguments.get("question") or ""),
                "sidecar_id": sidecar_id,
                "history": list(arguments.get("history") or []),
                "process_id": process_id,
                "process_ids": process_ids,
                **({"experience_review": review} if review is not None else {}),
                **({"lesson_proposal": {
                    "proposal_id": str(arguments["lesson_proposal"].get("proposal_id") or ""),
                    "proposal_version": str(arguments["lesson_proposal"].get("proposal_version") or ""),
                    "candidate_index": arguments["lesson_proposal"].get("candidate_index", 0),
                    **({"draft": arguments["lesson_proposal"]["draft"]} if "draft" in arguments["lesson_proposal"] else {}),
                }} if isinstance(arguments.get("lesson_proposal"), dict) else {}),
            }, timeout=135)
            return {"project": project, **result}
        finally:
            self._btw_requests.pop(sidecar_id, None)
            self._active_btw.pop(request_id, None)

    def _runtime_btw_cancel(self, project: str, sidecar_id: str) -> dict:
        client = self._get_daemon(project, start=False)
        if client is None:
            return {"project": project, "sidecar_id": sidecar_id,
                    "cancelled": False, "reason": "runtime_offline"}
        result = client.send_command({
            "cmd": "task", "action": "btw_cancel", "sidecar_id": sidecar_id,
        }, timeout=10)
        return {"project": project, **result}

    def _runtime_btw_note(self, project: str, arguments: dict) -> dict:
        if not project or not str(arguments.get("note") or "").strip():
            raise OperationError(
                "INVALID_ARGUMENTS", "runtime.btw.note requires project and note",
            )
        client = self._get_daemon(project, start=True)
        assert client is not None
        result = client.send_command({
            "cmd": "task", "action": "btw_note",
            "note": str(arguments.get("note") or ""),
            "sidecar_id": str(arguments.get("sidecar_id") or ""),
        })
        return {"project": project, **result}

    def _runtime_btw_adopt(self, project: str, arguments: dict, request_id="") -> dict:
        if not project or arguments.get("mode", "boundary") not in {"boundary", "interrupt"}:
            raise OperationError("INVALID_ARGUMENTS", "BTW adoption requires a project and boundary/interrupt mode")
        client = self._get_daemon(project, start=True)
        if client is None:
            raise OperationError("RUNTIME_OFFLINE", "Target runtime is offline")
        process_id = str(arguments.get("process_id") or "")
        result = client.send_command({"cmd": "task", "action": "btw_adopt", "process_id": process_id,
            "task_id": str(arguments.get("task_id") or ""), "expected_revision": arguments.get("expected_revision"),
            "sidecar_id": str(arguments.get("sidecar_id") or ""), "discussion_ref": str(arguments.get("discussion_ref") or "")})
        if result.get("error"):
            raise OperationError("BTW_ADOPTION_REJECTED", str(result["error"]))
        if arguments.get("mode") == "interrupt" and result.get("status") == "pending":
            change = result["change"]
            # Adoption has already committed. A later closeout/admission error
            # must not make the caller mistake it for an unsaved request.
            saved = {"saved": True, "status": "pending"}
            for public, source in (("change_id", "id"), ("process_id", "target_process_id"),
                                   ("task_id", "target_task_id"), ("source_ref", "source_ref")):
                if isinstance(change.get(source), str):
                    saved[public] = change[source]
            stage = "stop"
            try:
                self._runtime_stop(project, process_id, reason="btw_interrupt_and_adopt", wait_timeout=30.0)
                stage = "continue"
                continued = self._runtime_feedback(project, process_id,
                    "Continue the original task goal and reconcile the explicitly adopted BTW requirement recorded in task_mechanism status.",
                    request_id=request_id, adopted_change={"process_id": process_id, "task_id": change["target_task_id"], "change_id": change["id"]})
            except (OperationError, DaemonCommandError) as exc:
                not_started = stage == "continue" and exc.code in {
                    "CONTINUATION_ADOPTION_HANDOFF_REQUIRED", "CONTINUATION_CLOSEOUT_PENDING",
                    "BTW_CANCELLATION_PENDING", "BTW_ADOPTION_CONTINUATION_CHANGED",
                }
                continuation = "not_started" if not_started else "unconfirmed"
                progress = ("Continuation was not started." if not_started else
                            f"Continuation has not been confirmed (stage: {stage}).")
                message = exc.message if isinstance(exc, DaemonCommandError) else str(exc)
                details = {**exc.details, "adoption": {**saved, "followup_stage": stage,
                                                       "continuation_status": continuation}}
                if isinstance(exc, DaemonCommandError):
                    details["error_info"] = exc.error_info
                raise OperationError(exc.code, f"The BTW adoption request was saved as pending. {progress} {message}",
                                     details=details) from exc
            except (RuntimeError, OSError) as exc:
                # The real client raises plain exceptions on lost pipes and
                # timeouts, including after admission. Preserve the confirmed
                # adoption, but do not infer whether continuation started.
                from backend.core.storage import StorageBlocked, StorageCorruptionDetected
                if isinstance(exc, (StorageBlocked, StorageCorruptionDetected)):
                    raise  # Keep the outer storage-specific code and recovery metadata.
                raise OperationError("INTERNAL_ERROR",
                    f"The BTW adoption request was saved as pending. Continuation has not been confirmed (stage: {stage}). {exc}",
                    details={"adoption": {**saved, "followup_stage": stage,
                                           "continuation_status": "unconfirmed"}}) from exc
            return {**continued, "adoption": result}
        return {"project": project, **result}

    def _runtime_feedback(
        self, project: str, process_id: str, message: str, *, request_id: str = "", adopted_change=None,
    ) -> dict:
        """Instruct a live B or continue its durable session after termination."""
        if not project or not process_id or not message.strip():
            raise OperationError(
                "INVALID_ARGUMENTS",
                "runtime.feedback requires project, process_id, and message",
            )
        client = self._get_daemon(project, start=True)
        if client is None:
            raise OperationError("RUNTIME_OFFLINE", f"Project '{project}' runtime is offline")
        status = client.send_command({"cmd": "loop_status"})
        process = dict((status.get("processes") or {}).get(process_id) or {})
        if not process:
            raise OperationError("PROCESS_NOT_FOUND", f"Process '{process_id}' was not found")
        if str(process.get("status") or "") in {
            "running", "waiting", "awaiting_user", "cancelling", "recovering",
        }:
            if adopted_change is not None:
                raise OperationError("BTW_CANCELLATION_PENDING", "The adopted change is saved; wait for cancellation/cleanup before continuing it.")
            result = client.send_command({
                "cmd": "task",
                "action": "instruct",
                "process_id": process_id,
                "instruction": message,
                "actor_kind": "user",
            })
            if (result.get("status") == "accepted" and self._observer is not None
                    and self._observer.trial is not None):
                self._observer.trial.admitted(request_id, result)
            return {"project": project, "process_id": process_id, **result}

        task_id = str(adopted_change["task_id"]) if adopted_change is not None else str(uuid.uuid4())
        if adopted_change is not None and task_id != process.get("active_task_id"):
            raise OperationError("BTW_ADOPTION_CONTINUATION_CHANGED", "The original task identity changed before continuation.")
        host_config = self.services.config_get()
        hard_seconds = max(self.limits.max_task_seconds, self.limits.max_task_hard_seconds)
        command = {
            "cmd": "task", "action": "chat", "task_id": task_id,
            "process_id": process_id,
            "parent_id": process.get("parent_id"),
            "instruction": message,
            "task_description": message[:200],
            "role": process.get("role") or "worker",
            "actor_kind": process.get("actor_kind") or "worker",
            "capability_profile_id": process.get("capability_profile_id") or "development.workspace",
            "task_kind": process.get("task_kind") or "action",
            "max_steps": max(1, min(int(process.get("max_steps") or self.limits.max_agent_steps), 600)),
            "fresh_task_budget": True,
            "runtime_preferences": {
                "task_maintenance_enabled": True,
                "auto_compact": bool(host_config.get("auto_compact", True)),
                "agent_routing": host_config.get("agent_routing", "owner"),
                "web_search_mode": str(host_config.get("web_search_mode") or "auto"),
                "web_search_endpoint": str(host_config.get("web_search_endpoint") or ""),
                "web_search_engine": str(host_config.get("web_search_engine") or "duckduckgo"),
                "user_direct_continuation": True,
                "frontend_origin": dict(self.frontend_origin),
                "predecessor_process_id": process_id,
            },
            "task_budget": {
                "max_agents": self.limits.max_tree_agents,
                "max_provider_calls": self.limits.max_provider_calls,
                "max_output_tokens": self.limits.max_output_tokens,
                "max_seconds": hard_seconds,
                "initial_seconds": self.limits.max_task_seconds if hard_seconds > self.limits.max_task_seconds else 0,
            },
        }
        if adopted_change is not None:
            command["adopted_change_origin"] = dict(adopted_change)

        def on_ack(ack: dict) -> None:
            self._emit({
                "type": "event", "project": project, "request_id": request_id,
                "payload": {
                    "event": "runtime_ack", "stage": "admitted",
                    **ack, "continued_from_process_id": process_id,
                    "wait_timeout_seconds": hard_seconds + 30,
                },
            })

        complete = client.send_task(command, timeout=hard_seconds + 15, on_ack=on_ack)
        if adopted_change is not None and not process.get("parent_id"):
            self._conversation_processes[project] = str(complete.get("process_id") or process_id)
            if complete.get("session_id"):
                self._sessions[project] = str(complete["session_id"])
        return {
            "project": project,
            "continued_from_process_id": process_id,
            "process_id": str(complete.get("process_id") or ""),
            "outcome": complete.get("outcome"),
        }

    def _runtime_recovery(self, request_id: str, arguments: dict, *, action: str) -> dict:
        """Perform an explicit recovery action; automatic replay is forbidden."""
        project = str(arguments.get("project", ""))
        process_id = str(arguments.get("process_id", ""))
        if not project or not process_id:
            raise OperationError(
                "INVALID_ARGUMENTS", "recovery requires project and process_id",
            )
        client = self._get_daemon(project, start=True)
        assert client is not None
        if action == "discard":
            result = client.send_command({
                "cmd": "task",
                "action": "discard",
                "process_id": process_id,
                "reason": str(arguments.get("reason") or "user_discarded_recovery"),
            })
            return {"project": project, "process_id": process_id, **result}

        status = client.send_command({"cmd": "loop_status"})
        candidate = next(
            (
                item for item in status.get("recovery_candidates", [])
                if isinstance(item, dict) and str(item.get("process_id")) == process_id
            ),
            None,
        )
        if candidate is None:
            raise OperationError(
                "RECOVERY_NOT_AVAILABLE",
                f"Process '{process_id}' is not an explicit recovery candidate",
            )
        return self._runtime_chat(request_id, {
            **arguments,
            "task_id": str(candidate.get("task_id") or arguments.get("task_id") or ""),
            "message": "",
        }, action="resume")

    def _cancel(self, target_request_id: str) -> dict:
        with self._daemon_lock:
            update_id = self._update_requests.get(target_request_id)
        if update_id is not None:
            return self.services.update_cancel(update_id)
        active = self._active_processes.get(target_request_id)
        if active is not None:
            project, process_id = active
            return {"cancelled": True, **self._runtime_stop(
                project, process_id, reason="request_cancelled", wait_timeout=5.0,
            )}
        btw = self._active_btw.get(target_request_id)
        if btw is not None:
            project, sidecar_id = btw
            return self._runtime_btw_cancel(project, sidecar_id)
        with self._daemon_lock:
            admission = self._admission_requests.get(target_request_id)
            if admission is not None:
                self._cancelled_requests.add(target_request_id)
                return {
                    "cancelled": True,
                    "pending_admission": True,
                    "project": admission[0],
                    "task_id": admission[1],
                }
        return {"cancelled": False, "reason": "request_not_active"}

    def _dispatch(self, request: dict) -> Any:
        operation = str(request.get("operation", ""))
        arguments = request.get("arguments") or {}
        if not isinstance(arguments, dict):
            raise OperationError("INVALID_ARGUMENTS", "arguments must be an object")
        request_id = str(request.get("request_id", ""))
        if operation == "host.capabilities":
            return {"host_version": HOST_VERSION, "protocol_version": PROTOCOL_VERSION,
                    "observer": {"enabled": self._observer is not None,
                                 "frontend_metrics": self._observer is not None},
                    "operations": list(self.services.operations) + [
                        "host.capabilities", "host.cancel", "runtime.status", "observer.start", "observer.frontend",
                        "project.overview", "runtime.summaries",
                        "runtime.usage",
                        "runtime.chat", "runtime.decision", "runtime.feedback", "runtime.stop", "runtime.advancement", "runtime.mechanism",
                         "runtime.trace", "runtime.compact", "runtime.btw",
                         "runtime.btw.cancel", "runtime.btw.note", "runtime.btw.adopt",
                        "runtime.undo.preview", "runtime.undo",
                        "runtime.recovery.resume",
                        "runtime.recovery.discard"],
                    "provider_protocols": [
                        "openai_chat", "openai_responses", "anthropic_messages",
                    ],
                    "context_model": {
                        "prompt_schema_version": 3,
                        "addressable_objects": True,
                        "append_only_steering": True,
                    },
                    "limits": {"max_agent_steps": self.limits.max_agent_steps,
                               "max_daemon_start_seconds": self.limits.max_daemon_start_seconds,
                               "max_task_seconds": self.limits.max_task_seconds,
                               "max_tree_agents": self.limits.max_tree_agents,
                               "max_provider_calls": self.limits.max_provider_calls,
                               "max_output_tokens": self.limits.max_output_tokens}}
        if operation == "observer.start":
            return self._start_observer()
        if operation == "observer.frontend":
            if self._observer is None:
                return {"captured": False, "disabled": True}
            return self._observer.frontend(arguments)
        if operation == "host.cancel":
            return self._cancel(str(arguments.get("request_id", "")))
        if operation in {"project.create", "project.enter"}:
            result = self.services.invoke(operation, arguments)
            if operation == "project.enter" or result.get("workspace_mode") == "attach_existing":
                self._track_project_documents(result["name"], result["workspace"])
            return result
        if operation == "runtime.status":
            return self._runtime_status(str(arguments.get("project", "")))
        if operation == "runtime.advancement":
            return self._runtime_advancement(arguments)
        if operation == "runtime.mechanism":
            return self._runtime_mechanism(arguments)
        if operation == "runtime.summaries":
            return self._runtime_summaries()
        if operation == "project.overview":
            return self._project_overview(defer_cold=True) if arguments.get("defer_cold_summaries") is True else self._project_overview()
        if operation == "runtime.usage":
            return self._runtime_usage(
                str(arguments.get("project", "")),
                limit=int(arguments.get("limit", 100) or 100),
                cursor=str(arguments.get("cursor", "") or ""),
                day_offset_minutes=max(-840, min(840, int(arguments.get("day_offset_minutes", 0) or 0))),
            )
        if operation == "runtime.chat":
            return self._runtime_chat(request_id, arguments)
        if operation == "runtime.decision":
            return self._runtime_chat(request_id, arguments, action="decision")
        if operation == "runtime.feedback":
            return self._runtime_feedback(
                str(arguments.get("project", "")),
                str(arguments.get("process_id", "")),
                str(arguments.get("message", "")),
                request_id=request_id,
            )
        if operation == "runtime.recovery.resume":
            return self._runtime_recovery(request_id, arguments, action="resume")
        if operation == "runtime.recovery.discard":
            return self._runtime_recovery(request_id, arguments, action="discard")
        if operation == "runtime.stop":
            return self._runtime_stop(str(arguments.get("project", "")),
                                      str(arguments.get("process_id", "")))
        if operation == "runtime.compact":
            return self._runtime_compact(
                str(arguments.get("project", "")),
                str(arguments.get("process_id", "")),
                decision_id=str(arguments.get("decision_id") or ""),
                choice=str(arguments.get("choice") or ""),
            )
        if operation == "runtime.undo.preview":
            return self._runtime_undo(
                str(arguments.get("project", "")),
                str(arguments.get("process_id", "")),
                preview_only=True,
            )
        if operation == "runtime.undo":
            return self._runtime_undo(
                str(arguments.get("project", "")),
                str(arguments.get("process_id", "")),
                checkpoint_id=str(arguments.get("checkpoint_id", "")),
                preview_only=False,
            )
        if operation == "runtime.btw":
            return self._runtime_btw(
                str(arguments.get("project", "")), arguments, request_id=request_id,
            )
        if operation == "runtime.btw.cancel":
            return self._runtime_btw_cancel(
                str(arguments.get("project", "")),
                str(arguments.get("sidecar_id", "")),
            )
        if operation == "runtime.btw.note":
            return self._runtime_btw_note(
                str(arguments.get("project", "")), arguments,
            )
        if operation == "runtime.btw.adopt":
            return self._runtime_btw_adopt(str(arguments.get("project", "")), arguments, request_id=request_id)
        if operation == "runtime.trace":
            return self._runtime_trace(
                str(arguments.get("project", "")), arguments,
            )
        if operation == "provider.switch":
            return self._provider_switch(str(arguments.get("provider_id", "")))
        if operation in {"provider.save", "provider.delete", "provider.failover.configure", "provider.model.select",
                         "provider.effort.select", "provider.route.select"}:
            return self._provider_change(operation, arguments)
        if operation.startswith("experience."):
            result = self.services.invoke(operation, arguments)
            if operation == "experience.pending.list":
                key = arguments["project"], result["project_id"]
                with self._projection_lock:
                    if result["items"]:
                        self._experience_pending_alarms[key] = min(item["expires_at"] for item in result["items"])
                    else:
                        self._experience_pending_alarms.pop(key, None)
            elif operation in {"experience.capture", "experience.capture.prepare", "experience.share.prepare", "experience.share.suggest",
                               "experience.pending.revise", "experience.pending.resolve", "experience.use.resolve",
                               "experience.case.delete"}:
                self._experience_pending_event(arguments["project"], result["project_id"])
            elif operation == "experience.intake.configure":
                self._track_project_documents(arguments["project"], result["workspace"], refresh=True)
            return result
        if operation == "lesson.harvest.resolve":
            result = self.services.invoke(operation, arguments)
            self._emit({"type": "event", "project": str(arguments.get("project") or ""),
                "payload": {"event": "lesson_harvest_resolved",
                    "proposal_id": str(result.get("proposal_id") or ""), "status": result.get("status"),
                    "count": int(result.get("count", 0) or 0),
                    "time": datetime.now(timezone.utc).isoformat()}})
            if str(result.get("status") or "") == "accepted" and int(result.get("count", 0) or 0) > 0:
                project = str(arguments.get("project") or "")
                self._emit({
                    "type": "event", "project": project, "payload": {
                        "event": "lessons_harvested",
                        "harvest_id": str(result.get("proposal_id") or uuid.uuid4()),
                        "time": datetime.now(timezone.utc).isoformat(),
                        "count": int(result.get("count", 0) or 0),
                        "signal_type": "manual_explicit",
                    },
                })
            return result
        if operation in {"update.check", "update.download", "update.request_apply", "update.request_rollback", "update.cancel_pending"}:
            update_id = arguments.get("operation_id")
            if request_id and type(update_id) is str:
                with self._daemon_lock: self._update_requests[request_id] = update_id
            try: return self.services.invoke(operation, arguments)
            finally:
                with self._daemon_lock: self._update_requests.pop(request_id, None)
        return self.services.invoke(operation, arguments)

    def _handle_request(self, request: dict, *, response_callback=None, origin: str = "dashboard") -> None:
        request_id = str(request.get("request_id", ""))
        operation = str(request.get("operation") or "")
        arguments = request.get("arguments")
        experience_private = operation.startswith("experience.") or (
            operation == "runtime.btw" and isinstance(arguments, dict) and "experience_review" in arguments
        )
        def deliver(**reply):
            if response_callback is None:
                if experience_private:
                    self._response(request_id, observe_body=False, **reply)
                else:
                    self._response(request_id, **reply)
            else:
                response = {"protocol_version": PROTOCOL_VERSION, "type": "response", "request_id": request_id,
                            "ok": reply.get("error") is None, **reply}
                if self._observer is not None:
                    observation = {key: value for key, value in response.items() if key not in {"result", "error"}}
                    self._observer.recorder.submit("control_response",
                        dump_protocol_json({**observation, "body_omitted": True} if experience_private else response), json_line=True)
                response_callback(response)
        if self._observer is not None and operation != "observer.frontend":
            observation = {"protocol_version": PROTOCOL_VERSION, "type": "request", "request_id": request_id,
                           "operation": operation, "body_omitted": True} if experience_private else request
            self._observer.recorder.submit("host_request", dump_protocol_json({**observation, "origin": origin}), json_line=True)
        user_input = operation in {"runtime.chat", "runtime.decision", "runtime.feedback", "runtime.btw"}
        protected = user_input or operation in {"runtime.recovery.resume", "runtime.recovery.discard"}
        if protected:
            try:
                admitted, previous = self._request_memo.claim(request_id, operation, request.get("arguments") or {})
            except ValueError as exc:
                deliver(error={"code": str(exc), "message": str(exc), "details": {}})
                return
            if not admitted:
                previous = previous or {"error": {"code": "REQUEST_IN_PROGRESS",
                    "message": "The original request is still active; execution was not repeated.", "details": {}}}
                deliver(**previous)
                return
        def respond(*, result=None, error=None):
            reply = {"error": error} if error is not None else {"result": result}
            if protected:
                self._request_memo.complete(request_id, reply)
            if self._observer is not None and self._observer.trial is not None and user_input and not experience_private:
                self._observer.trial.finished(request_id, reply)
            deliver(**reply)
        try:
            if self._observer is not None and self._observer.trial is not None and user_input and not experience_private:
                self._observer.trial.before(request_id, request.get("arguments") or {}, origin, operation)
            result = self._dispatch(request)
            respond(result=result)
        except OperationError as exc:
            respond(error=exc.to_dict())
        except DaemonCommandError as exc:
            respond(error={
                "code": exc.code,
                "message": exc.message,
                "details": {**exc.details, "error_info": exc.error_info},
            })
        except Exception as exc:
            from backend.core.storage import StorageCorruptionDetected, StorageRuntimeUnsupported, StorageBlocked
            if isinstance(exc, (StorageBlocked, StorageCorruptionDetected)):
                from backend.core.errors import error_payload
                code = ("STORAGE_CORRUPTION" if isinstance(exc, StorageCorruptionDetected)
                        else getattr(exc, "code", "STORAGE_BLOCKED"))
                details = {"automatic_replacement": False}
                if isinstance(exc, StorageCorruptionDetected):
                    details.update(database=exc.database, reason=exc.reason)
                if isinstance(exc, StorageRuntimeUnsupported):
                    details["sqlite_version"] = exc.version
                payload = error_payload(code, message=str(exc), details=details)
                respond(error={
                    "code": code, "message": str(exc), "details": details,
                    "error_info": payload["error_info"],
                })
            else:
                respond(error={"code": "INTERNAL_ERROR",
                                                   "message": str(exc), "details": {}})

    def serve_forever(self) -> int:
        _startup_mark("services.ready")
        self._emit({"type": "host_started", "host_version": HOST_VERSION,
                    "capabilities": ["application-services", "multi-project-runtime",
                                     "stream-events", "request-cancellation"]})
        self._maintenance_thread = threading.Thread(target=self._maintenance_loop, daemon=True,
                                                    name="deletion-maintenance")
        self._maintenance_thread.start()
        self.services.updates.start_automatic()
        try:
            for line in self.stdin:
                if self._stopping.is_set():
                    break
                if not line.strip():
                    continue
                try:
                    request = json.loads(line)
                except json.JSONDecodeError as exc:
                    self._emit({"type": "protocol_error", "error": {
                        "code": "MALFORMED_JSON", "message": str(exc)}})
                    continue
                request_id = request.get("request_id")
                if request.get("protocol_version") != PROTOCOL_VERSION:
                    if request_id:
                        self._response(str(request_id), error={
                            "code": "PROTOCOL_VERSION_MISMATCH",
                            "message": f"Expected protocol_version={PROTOCOL_VERSION}",
                            "details": {"supported": [PROTOCOL_VERSION]},
                        })
                    continue
                if request.get("type") != "request" or not request_id:
                    self._emit({"type": "protocol_error", "error": {
                        "code": "INVALID_ENVELOPE", "message": "request_id and type=request are required"}})
                    continue
                self._pool.submit(self._handle_request, request)
        except KeyboardInterrupt:
            return 130
        finally:
            self.close()
        return 0

    def close(self) -> None:
        if self._stopping.is_set():
            return
        self._stopping.set()
        if self._observer is not None:
            try:
                self._observer.close(flush=False)
            except Exception as exc:
                print(f"OBSERVER_SHUTDOWN_FAILED: {exc}", file=sys.stderr, flush=True)
        publish_runtime = getattr(self.services, "publish_runtime", None)
        if publish_runtime is not None: publish_runtime.close()
        updates = getattr(self.services, "updates", None)
        if updates is not None: updates.close()
        if self._maintenance_thread is not None:
            self._maintenance_thread.join(timeout=15)
        # Explicitly request cancellation before daemon shutdown. This shortens
        # the window in which closing the terminal could leave paid provider
        # calls alive, while daemon EOF/shutdown remains the final backstop.
        for request_id, (project, process_id) in list(self._active_processes.items()):
            try:
                self._runtime_stop(
                    project, process_id, reason="native_host_closed", wait_timeout=2.0,
                )
            except Exception:
                pass
        for request_id, (project, sidecar_id) in list(self._active_btw.items()):
            try:
                self._runtime_btw_cancel(project, sidecar_id)
            except Exception:
                pass
        with self._daemon_lock:
            clients = list(self._daemons.values())
            self._daemons.clear()
        for client in clients:
            try:
                client.stop()
            except Exception:
                pass
        self._pool.shutdown(wait=True, cancel_futures=True)
        self._summary_pool.shutdown(wait=True, cancel_futures=True)
        self._intake_pool.shutdown(wait=True, cancel_futures=True)
        if self._observer is not None:
            try:
                from backend.core.observer.recording import close_process_recorder
                close_process_recorder()
                self._observer.close()
            except Exception as exc:
                print(f"OBSERVER_FLUSH_FAILED: {exc}", file=sys.stderr, flush=True)


def main() -> int:
    from backend.core.host_profile_lease import HostProfileLease
    from backend.core.storage.paths import _default_state_home
    try:
        with HostProfileLease(_default_state_home()):
            _startup_mark("lease.acquired")
            return NativeHost().serve_forever()
    except (RuntimeError, ValueError, OSError) as error:
        write_utf8_line(sys.stdout, dump_protocol_json({"protocol_version": PROTOCOL_VERSION,
                        "type": "host_rejected", "message": str(error)}))
        print(str(error), file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
