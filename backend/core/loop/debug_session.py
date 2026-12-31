"""DAP state for a single Runtime-owned launch. No process or endpoint discovery.

The Runtime supplies the immutable, staged target, a permission/identity fence
and an out-of-band retirement callback. The adapter cannot grant permission,
supply a new launch configuration, certify cleanup or declare task success.
"""
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import threading
import time
from uuid import uuid4

from backend.core.storage.redaction import redact_for_persistence
from .debug_adapter import AdapterLost


@dataclass(frozen=True)
class DebugTarget:
    process_id: str
    task_id: str
    program: Path
    sha256: str
    adapter: str
    version: str

    def __post_init__(self):
        if (not self.process_id or not self.task_id or not self.program.is_absolute()
                or ".." in self.program.parts or not re.fullmatch("[0-9a-f]{64}", self.sha256)
                or not self.version or self.adapter != "debugpy"):
            raise ValueError("A bound Python debug target and adapter version are required")


def _number(value, *, zero=False):
    if type(value) is not int or not (0 if zero else 1) <= value < 2 ** 31:
        raise AdapterLost("Invalid DAP identifier or position")
    return value


def _text(value, limit):
    if not isinstance(value, str):
        raise AdapterLost("Expected DAP display text")
    return "".join(c if c.isprintable() else " " for c in value[:limit])


class DebugSession:
    """One control at a time. Frames and local values never outlive their stop."""

    def __init__(self, target, channel, *, before_send, retire):
        self.id = uuid4().hex
        self.target = target
        self._port = channel
        self._before_send = before_send
        self._retire = retire
        self._lock = threading.Lock()
        self._cancel = threading.Event()
        self._cleanup_lock = threading.Lock()
        self._cleanup_started = False
        self._cleanup_confirmed = False
        self._phase = "ready"
        self._initialized = False
        self._launch = None
        self._pause = 0
        self._reason = ""
        self._thread = None
        self._breakpoints = {}
        self._frames = {}
        self._exit = None
        self._terminated = False
        self._disconnect_confirmed = False
        self._events = 0

    @property
    def owner(self):
        return self.target.process_id, self.target.task_id

    def _check_owner(self, owner):
        if owner != self.owner:
            raise PermissionError("Debug session belongs to another task")

    def _invalidate(self):
        self._frames.clear()
        self._reason = ""

    def _snapshot(self):
        return {"session_id": self.id, "phase": self._phase, "pause": self._pause,
                "breakpoints": [dict(item) for item in self._breakpoints.values()],
                "reason": self._reason, "exit_code": self._exit, "terminated": self._terminated,
                "disconnect_confirmed": self._disconnect_confirmed,
                "cleanup_complete": self._cleanup_confirmed, "stop_requested": self._cancel.is_set()}

    @contextmanager
    def _control(self, owner):
        self._check_owner(owner)
        if not self._lock.acquire(blocking=False):
            raise RuntimeError("Another debug operation is in progress")
        try:
            if self._cancel.is_set():
                raise RuntimeError("The debug session is retiring")
            yield
        except PermissionError:
            self._phase = "blocked"
            self._invalidate()
            self.stop(owner)
            raise
        except (AdapterLost, OSError, KeyError, TypeError, AttributeError):
            self._phase = "lost"
            self._invalidate()
            self.stop(owner)
            raise
        finally:
            self._lock.release()

    def status(self, owner):
        self._check_owner(owner)
        with self._lock:
            return self._snapshot()

    def stop(self, owner):
        # A user's stop cannot be queued behind a stalled adapter response or
        # require yet another grant. Only Runtime can retire the owned tree.
        self._check_owner(owner)
        self._cancel.set()
        with self._cleanup_lock:
            if not self._cleanup_started:
                self._cleanup_started = True
                self._port.detach()
                self._cleanup_confirmed = self._retire(self.target) is True
            return {"session_id": self.id, "stop_requested": True,
                    "cleanup_complete": self._cleanup_confirmed}

    def _send(self, name, args):
        # Permission, current input identity and task liveness must be checked
        # at the actual dispatch boundary, including variable inspection.
        with self._before_send(self.target, name):
            if self._cancel.is_set():
                raise AdapterLost("Debug session stopped")
            return self._port.send(name, args)

    def _event(self, name, body):
        if name == "debugpySockets":
            if any(s.get("internal") is not True or s.get("host") not in {"127.0.0.1", "::1"}
                   for s in body["sockets"]):
                raise AdapterLost("Refusing an exposed debug adapter endpoint")
        elif name == "terminated":
            self._terminated = True
            self._phase = "terminated"
            self._invalidate()
        elif name == "exited":
            if type(body.get("exitCode")) is not int:
                raise AdapterLost("Missing debuggee exit code")
            self._exit = body["exitCode"]
            if not self._terminated:
                self._phase = "exited"
            self._invalidate()
        elif self._terminated or self._exit is not None:
            return
        elif name == "initialized":
            if self._initialized or self._phase != "starting":
                raise AdapterLost("Unexpected initialization event")
            self._initialized = True
        elif name == "stopped":
            if self._phase not in {"starting", "running"}:
                raise AdapterLost("Unexpected stop event")
            self._invalidate()
            self._pause += 1
            self._reason = _text(body["reason"], 64)
            self._thread = _number(body["threadId"])
            self._phase = "paused"
        elif name == "continued":
            self._invalidate()
            self._phase = "running"
        elif name == "thread" and body.get("reason") == "started" and self._thread is None:
            self._thread = _number(body["threadId"])
        elif name == "breakpoint":
            updated = body["breakpoint"]
            for bp in self._breakpoints.values():
                if bp.get("id") is not None and bp["id"] == updated.get("id"):
                    bp.update(self._binding(updated, bp["requested_line"]))

    def _receive(self, deadline, pending=None):
        self._events += 1
        if self._events > 2048:
            raise AdapterLost("Debug session message budget exhausted")
        message = self._port.receive(deadline)
        if self._cancel.is_set():
            raise AdapterLost("Stopped during adapter request")
        body = message.get("body", {})
        if not isinstance(body, dict):
            raise AdapterLost("Malformed adapter message")
        if message["type"] == "event":
            self._event(message["event"], body)
            return None
        # No runInTerminal, startDebugging, evaluation or reverse requests.
        if message["type"] != "response" or message.get("success") is not True:
            raise AdapterLost("Adapter rejected a request or requested an unsupported action")
        key = (_number(message["request_seq"]), message["command"])
        if self._launch is not None and key == self._launch:
            self._launch = None
            return None
        if key != pending:
            raise AdapterLost("Unexpected or duplicate DAP response")
        return body

    def _rpc(self, name, args, deadline):
        seq = self._send(name, args)
        while True:
            reply = self._receive(deadline, (seq, name))
            if reply is not None:
                return reply

    def _binding(self, actual, requested):
        line = _number(actual.get("line", requested))
        same_file = self._matches(actual.get("source", {}).get("path", str(self.target.program)))
        return {"requested_line": requested, "line": line, "bound": actual.get("verified") is True and same_file,
                "id": _number(actual["id"], zero=True) if "id" in actual else None}

    def _matches(self, path):
        return isinstance(path, str) and os.path.normcase(path) == os.path.normcase(str(self.target.program))

    def _configure(self, lines, deadline):
        body = self._rpc("setBreakpoints", {"source": {"path": str(self.target.program)},
                         "breakpoints": [{"line": line} for line in lines]}, deadline)
        actual = body["breakpoints"]
        if not isinstance(actual, list) or len(actual) != len(lines):
            raise AdapterLost("Adapter returned an incomplete breakpoint list")
        self._breakpoints = {line: self._binding(bp, line) for line, bp in zip(lines, actual)}

    @staticmethod
    def _validate_lines(lines):
        if (not isinstance(lines, (list, tuple)) or len(lines) > 32
                or any(type(n) is not int or not 1 <= n <= 1_000_000 for n in lines) or len(set(lines)) != len(lines)):
            raise ValueError("Expected at most 32 distinct one-based source lines")
        return tuple(lines)

    def start(self, owner, lines):
        lines = self._validate_lines(lines)
        with self._control(owner):
            if self._phase != "ready":
                raise RuntimeError("The target cannot be launched twice")
            self._phase = "starting"
            deadline = time.monotonic() + 15
            try:
                capabilities = self._rpc("initialize", {"adapterID": "python", "pathFormat": "path",
                    "linesStartAt1": True, "columnsStartAt1": True, "supportsRunInTerminalRequest": False,
                    "supportsStartDebuggingRequest": False}, deadline)
                if capabilities.get("supportsConfigurationDoneRequest") is not True:
                    raise AdapterLost("Adapter cannot confirm configuration")
                self._launch = (self._send("launch", {"program": str(self.target.program),
                    "cwd": str(self.target.program.parent), "console": "internalConsole", "subProcess": False,
                    "justMyCode": True, "redirectOutput": True}), "launch")
                while not self._initialized:
                    self._receive(deadline)
                self._configure(lines, deadline)
                self._rpc("configurationDone", {}, deadline)
                while self._launch is not None:
                    self._receive(deadline)
            except PermissionError:
                self._phase = "blocked"
                self.stop(owner)
                raise
            if self._phase == "starting":
                self._phase = "running"
            return self._snapshot()

    def configure(self, owner, lines):
        lines = self._validate_lines(lines)
        with self._control(owner):
            if self._phase not in {"running", "paused"}:
                raise RuntimeError("No live debug target")
            self._configure(lines, time.monotonic() + 5)
            return self._snapshot()

    def wait(self, owner, timeout=5):
        if type(timeout) not in (int, float) or not 0 < timeout <= 30:
            raise ValueError("Wait must be bounded to 30 seconds")
        with self._control(owner):
            deadline = time.monotonic() + timeout
            while self._phase in {"running", "exited"}:
                try:
                    self._receive(deadline)
                except TimeoutError:
                    return {**self._snapshot(), "waiting": True}
            return self._snapshot()

    def disconnect(self, owner, deadline):
        """Finish DAP after termination. Runtime still owns process retirement."""
        with self._control(owner):
            if self._phase != "terminated" or self._disconnect_confirmed:
                raise ValueError("Expected one disconnect after target termination")
            # The adapter can still report final events before acknowledging.
            # Closing stdin on 'terminated' races these writes on stdio DAP.
            self._rpc("disconnect", {}, deadline)
            self._disconnect_confirmed = True
            return self._snapshot()

    def _at_pause(self, pause):
        if self._phase != "paused" or type(pause) is not int or pause != self._pause:
            raise ValueError("Stale or missing pause generation")

    def advance(self, owner, pause, operation):
        if operation not in {"next", "stepIn", "stepOut", "continue"}:
            raise ValueError("Unsupported debug command")
        with self._control(owner):
            self._at_pause(pause)
            seq = self._send(operation, {"threadId": self._thread})
            self._invalidate()
            self._phase = "running"
            deadline = time.monotonic() + 5
            while self._receive(deadline, (seq, operation)) is None:
                pass
            return self._snapshot()

    def pause(self, owner):
        with self._control(owner):
            if self._phase != "running" or self._thread is None:
                raise ValueError("No known running thread")
            self._rpc("pause", {"threadId": self._thread}, time.monotonic() + 5)
            return self._snapshot()

    def stack(self, owner, pause):
        with self._control(owner):
            self._at_pause(pause)
            body = self._rpc("stackTrace", {"threadId": self._thread, "startFrame": 0,
                                             "levels": 16}, time.monotonic() + 5)
            self._at_pause(pause)
            frames = []
            self._frames.clear()
            for index, frame in enumerate(body["stackFrames"][:16]):
                if not self._matches(frame.get("source", {}).get("path")):
                    continue
                handle = uuid4().hex
                number, line = _number(frame["id"], zero=True), _number(frame["line"])
                self._frames[handle] = (number, line)
                frames.append({"handle": handle, "name": _text(frame["name"], 100), "line": line,
                    "breakpoint_hit": (index == 0 and self._reason == "breakpoint"
                                       and any(b["bound"] and b["line"] == line for b in self._breakpoints.values()))})
            return frames

    def observe(self, owner, pause, handle, names):
        if (not isinstance(names, (list, tuple)) or not 1 <= len(names) <= 12
                or any(not isinstance(n, str) or not n.isidentifier() or len(n) > 80 for n in names)):
            raise ValueError("Select at most 12 local identifiers")
        with self._control(owner):
            self._at_pause(pause)
            if handle not in self._frames:
                raise ValueError("Unrecognized frame for this pause")
            frame, line = self._frames[handle]
            deadline = time.monotonic() + 5
            scopes = self._rpc("scopes", {"frameId": frame}, deadline)["scopes"]
            self._at_pause(pause)
            locals_ = [s for s in scopes if s.get("presentationHint") == "locals" or s.get("name") == "Locals"]
            if len(locals_) != 1:
                raise AdapterLost("Expected one local scope")
            ref = _number(locals_[0]["variablesReference"])
            values = self._rpc("variables", {"variablesReference": ref, "start": 0, "count": 128},
                               deadline)["variables"]
            self._at_pause(pause)
            selected = []
            for value in values[:128]:
                if value.get("name") in names:
                    # Variables are pairs, not JSON object keys. Apply the
                    # storage key policy before shortening a display string.
                    raw = value["value"]
                    if not isinstance(raw, str):
                        raise AdapterLost("Invalid local variable display")
                    safe = redact_for_persistence(raw, key=value["name"])
                    selected.append({"name": value["name"], "type": _text(value.get("type", ""), 64),
                                     "display": _text(safe, 256), "truncated": len(safe) > 256,
                                     "redacted": safe != raw})
            return {"kind": "gitgo.debug_observation.v1", "session_id": self.id, "pause": pause,
                    "process_id": self.target.process_id, "task_id": self.target.task_id,
                    "thread": self._thread, "frame": frame, "line": line, "source": self.target.program.name,
                    "source_sha256": self.target.sha256, "adapter": self.target.adapter,
                    "adapter_version": self.target.version, "observed_at": datetime.now(timezone.utc).isoformat(),
                    "locals": selected, "not_observed": sorted(set(names) - {x["name"] for x in selected}),
                    "scope": "Selected adapter displays at one stop, first 128 local entries. No execution count or test verdict."}
