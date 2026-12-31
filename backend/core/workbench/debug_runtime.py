"""Bound one-file DAP observations to a single admitted workbench invocation."""
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
import subprocess
from hashlib import sha256
from pathlib import Path
import threading
import time

from backend.core.loop.debug_adapter import AdapterChannel, AdapterLost
from backend.core.loop.debug_session import DebugSession, DebugTarget
from backend.core.loop.mechanism_lifecycle import fence
from backend.core.loop.mechanisms import snapshot
from backend.core.loop.operation_policy import decide_tool_operation, PolicyDisposition
from backend.core.loop.permission_broker import arguments_digest, _GRANT_LOCK
from backend.core.sandbox import SandboxDenied
from backend.core.tools.workspace_projection import capture_files
from . import python_adapter

_ACTIVE = ContextVar("workbench_debug_run", default=None)
KIND = "gitgo.workbench.debug.v1"


def active_run(invocation):
    run = _ACTIVE.get()
    if (run is None or invocation.owner != run.runtime.owner or invocation.registration != run.runtime.registration
            or invocation.handler != "workbench_debug_python"):
        raise SandboxDenied("SANDBOX_POLICY_INVALID", "No matching admitted debug run")
    return run


class DebugRun:
    def __init__(self, runtime, args, deadline):
        self.runtime, self.args, self.deadline = runtime, deepcopy(args), deadline
        self.name = args["path"]
        self.digest = args["expected_sha256"]
        self.calls = []
        self.blocked = False
        self.target = None
        self._authority = getattr(runtime, "debug_authority", None)
        self._digest = arguments_digest(args)
        self._started = False

    def _current(self):
        ctx = self.runtime.ctx
        if ctx.is_cancelled() or ctx.process.cancel_requested:
            raise SandboxDenied("TOOL_CANCELLED", "Debug run cancelled")
        if time.monotonic() >= self.deadline:
            raise SandboxDenied("TOOL_TIMEOUT", "Debug run exhausted its execution budget")
        if ((ctx.process.recovery or {}).get("checkpoint_commit") == "unknown"
                or getattr(ctx.process.session, "mechanism_activation_blocked", False)):
            raise PermissionError("Debug task or recovery state changed")
        if self._authority is None:
            raise PermissionError("Missing debug invocation approval")
        grants, mode, policy = self._authority
        current = decide_tool_operation(self.runtime.tool, self.args, process=ctx.process)
        if (current.disposition == PolicyDisposition.DENY or current != policy or snapshot(ctx.process) != mode):
            raise PermissionError("Debug policy changed. The target will not be resumed")
        if len(grants) != 1 or not isinstance(grants[0], dict):
            raise PermissionError("One exact approval is required to run the selected program")
        grant = grants[0]
        if (not any(g is grant for g in ctx.process.approval_grants)
                or not self.runtime.is_current(grant=grant)
                or grant.get("arguments_digest") != self._digest
                or grant.get("task_id") != self.runtime.owner[1]
                or grant.get("tool_name") != self.runtime.tool.name
                or grant.get("task_approval", "") != current.task_approval):
            raise PermissionError("Debug approval is no longer current")

    def _check_source(self, root):
        view = capture_files(root, [self.name])
        if view.files[0][0] != self.name or sha256(view.files[0][1]).hexdigest() != self.digest:
            raise PermissionError("The selected Python file changed. Inspect it again before debugging")
        return view

    @contextmanager
    def dispatch(self, target, command):
        if target is not self.target:
            raise PermissionError("Debug target identity changed")
        try:
            self._check_source(self.runtime.workspace)
            self._check_source(self._stage)
        except (OSError, ValueError) as exc:
            raise PermissionError("Cannot verify both versions of the approved script") from exc
        # Share the admission lock order. Spend no second grant. A revoked
        # original grant, policy revision or ownership change forbids progress.
        with fence(self.runtime.ctx.process), _GRANT_LOCK:
            self._current()
            yield
            self.calls.append(command)

    def run(self, diagnostics):
        if (not self.name.lower().endswith(".py") or not self.args["local_names"]
                or any(not n.isidentifier() for n in self.args["local_names"])):
            raise ValueError("Select a single Python script and named locals")
        with fence(self.runtime.ctx.process), _GRANT_LOCK:
            self._current()
        python_adapter.image()
        view = self._check_source(self.runtime.workspace)
        if len(view.files[0][1]) > 256 * 1024:
            raise ValueError("A debug script must be at most 256 KiB")
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise SandboxDenied("TOOL_TIMEOUT", "Debug input preparation exhausted the budget")
        token = _ACTIVE.set(self)
        try:
            frame = self.runtime.preview("workbench_debug_python", self.args, remaining,
                trusted_arguments={}, copy_inputs=False, diagnostics=diagnostics, input_image=view,
                input_names=(self.name,))
        except SandboxDenied as exc:
            if exc.code == "SANDBOX_CLEANUP_PENDING" or not self.blocked:
                raise
            raise SandboxDenied("TOOL_DENIED",
                "Debug authorization or source changed. No further commands sent. Inspect the existing run before retrying.",
                details={"debug_session": self.runtime.last_render.get("debug_session", {})}) from exc
        finally:
            _ACTIVE.reset(token)
        record = self.runtime._confirmed(frame)
        if frame["input_versions_after"].get(self.name) != self.digest:
            raise ValueError("Private script changed during debugging. Observations cannot be published")
        if record.get("kind") != KIND:
            raise ValueError("Missing Runtime debug record")
        summary = {key: record[key] for key in ("status", "exit_code", "target", "breakpoints")}
        return self.runtime.publish(record, {**summary, "observations": len(record["observations"])})

    def drive(self, proc, invocation, kill_tree):
        if self._started:
            raise PermissionError("A debug launch cannot be replayed")
        self._started = True
        self._stage = invocation.policy.workspace
        self.target = DebugTarget(*self.runtime.owner, self._stage / self.name, self.digest,
                                  "debugpy", python_adapter.VERSION)
        channel = AdapterChannel(proc.stdout.buffer, proc.stdin.buffer)
        finished = threading.Event()

        def watch():
            while not finished.wait(.05):
                if time.monotonic() >= self.deadline or self.runtime.ctx.is_cancelled():
                    kill_tree(proc)
                    return

        watcher = threading.Thread(target=watch, daemon=True, name="gitgo-debug-budget")
        watcher.start()
        # ProcessToolRunner confirms retirement independently, after this
        # function returns. Neither the adapter nor this channel can attest it.
        app = DebugSession(self.target, channel, before_send=self.dispatch, retire=lambda _: False)
        try:
            result = self._collect(app)
            # Share the existing shutdown allowance between the protocol
            # handshake and actual exit. Neither one attests sandbox cleanup.
            closing = min(self.deadline, time.monotonic() + 4)
            app.disconnect(app.owner, closing)
            proc.stdin.close()
            proc.wait(timeout=max(0, closing - time.monotonic()))
            if proc.returncode != 0:
                raise AdapterLost("The adapter did not exit cleanly")
            return result
        except (OSError, SandboxDenied, AdapterLost, subprocess.TimeoutExpired) as error:
            if self.runtime.ctx.is_cancelled():
                raise AdapterLost("Debug run cancelled. Do not replay this invocation") from error
            if isinstance(error, PermissionError):
                self.blocked = True
                raise AdapterLost(f"Debug authorization or source changed. No further commands sent. {error}") from error
            if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)) or time.monotonic() >= self.deadline:
                raise TimeoutError("Debug deadline reached. Check the original execution and cleanup") from error
            if isinstance(error, AdapterLost):
                raise
            raise AdapterLost("Debug dispatch stopped. Inspect the original invocation before retrying") from error
        finally:
            state = app.status(app.owner)
            self.runtime.last_render["debug_session"] = {
                "session_id": app.id, "phase": state["phase"], "pause": state["pause"],
                "exit_code": state["exit_code"], "adapter_terminated": state["terminated"],
                "disconnect_confirmed": state["disconnect_confirmed"],
                "sent": list(self.calls), "target_sha256": self.digest}
            app.stop(app.owner)
            finished.set()
            watcher.join()
            if proc.poll() is None:
                kill_tree(proc)

    def _stop_or_exit(self, app):
        while True:
            current = app.wait(app.owner, 1)
            if not current.get("waiting"):
                return current
            with fence(self.runtime.ctx.process), _GRANT_LOCK:
                self._current()

    def _collect(self, app):
        line, names = self.args["line"], self.args["local_names"]
        owner = app.owner
        app.start(owner, [line])
        first = self._stop_or_exit(app)
        observations = []
        status = "not_hit"
        state = first
        if state["phase"] == "paused":
            stack = app.stack(owner, state["pause"])
            if not stack or not stack[0]["breakpoint_hit"] or stack[0]["line"] != line:
                raise AdapterLost("Stopped away from the requested, verified breakpoint")
            observations.append(app.observe(owner, state["pause"], stack[0]["handle"], names))
            status = "hit"
            # Do not stop again in a loop. Only the approved single step and
            # continuation can be sent, each behind another admission check.
            app.configure(owner, [])
            if self.args.get("step", False):
                app.advance(owner, state["pause"], "next")
                state = self._stop_or_exit(app)
                if state["phase"] == "paused":
                    stack = app.stack(owner, state["pause"])
                    if not stack or state["reason"] != "step":
                        raise AdapterLost("Unexpected stop while stepping the selected file")
                    observations.append(app.observe(owner, state["pause"], stack[0]["handle"], names))
                    status = "stepped"
                else:
                    status = "exited_before_step"
            if state["phase"] == "paused":
                app.advance(owner, state["pause"], "continue")
                state = self._stop_or_exit(app)
        if state["phase"] != "terminated":
            raise AdapterLost("No debugger termination event")
        limited = any(item["redacted"] or item["truncated"] for stop in observations for item in stop["locals"])
        return {"kind": KIND, "status": status, "snapshot_state": "limited" if limited else "recorded",
                "target": {"path": self.name, "sha256": self.digest}, "session_id": app.id,
                "adapter": {"name": self.target.adapter, "version": self.target.version},
                "breakpoints": first["breakpoints"], "exit_code": state["exit_code"],
                "observations": observations, "commands": self.calls,
                "scope": "One approved run of an isolated script. Selected local displays only. "
                         "Exit status does not establish task or test success."}
