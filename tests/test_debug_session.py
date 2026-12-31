"""DAP protocol tests. A fake adapter is never used as a live launch verdict."""
from contextlib import contextmanager
from io import BytesIO
import json
import threading
import time

import pytest

from backend.core.loop.debug_adapter import AdapterLost, _read_frame
from backend.core.loop.debug_session import DebugSession, DebugTarget


class ScriptedAdapter:
    def __init__(self, path):
        self.path = str(path)
        self.pending, self.sent = [], []
        self.alive, self.bound = True, True

    def event(self, name, **body):
        self.pending.append({"type": "event", "event": name, "body": body})

    def send(self, name, args):
        assert self.alive
        self.sent.append(name)
        seq = len(self.sent)
        body = {
            "initialize": {"supportsConfigurationDoneRequest": True},
            "setBreakpoints": {"breakpoints": [{"id": 1, "line": b["line"], "verified": self.bound}
                                               for b in args.get("breakpoints", [])]},
            "stackTrace": {"stackFrames": [{"id": 0, "name": "owned", "line": 3, "source": {"path": self.path}}]},
            "scopes": {"scopes": [{"name": "Locals", "variablesReference": 11}]},
            "variables": {"variables": [{"name": "selected", "type": "int", "value": "2"},
                                        {"name": "db_password", "value": "private display"},
                                        {"name": "text", "value": "x" * 300},
                                        {"name": "other", "value": "not selected"}]},
        }.get(name, {})
        reply = {"type": "response", "request_seq": seq, "command": name, "success": True, "body": body}
        if name == "launch":
            self.launch = reply
            self.event("initialized")
        else:
            self.pending.append(reply)
            if name == "configurationDone":
                self.pending.append(self.launch)
        return seq

    def receive(self, deadline):
        if not self.pending:
            raise TimeoutError
        return self.pending.pop(0)

    def detach(self):
        self.alive = False


@pytest.fixture
def session(tmp_path_factory):
    target = DebugTarget("p", "t", tmp_path_factory / "sample.py", "a" * 64, "debugpy", "1.8.20")
    channel, retired = ScriptedAdapter(target.program), []

    @contextmanager
    def before_send(obj, name):
        assert obj is target
        yield

    app = DebugSession(target, channel, before_send=before_send, retire=lambda t: retired.append(t))
    return app, channel, retired


def test_breakpoint_activation_requires_a_stop_and_the_right_frame(session):
    app, channel, _ = session
    channel.bound = False
    status = app.start(app.owner, [3])
    assert status["phase"] == "running" and not status["breakpoints"][0]["bound"]
    assert app.wait(app.owner)["waiting"]
    with pytest.raises(ValueError, match="pause"):
        app.stack(app.owner, 0)
    channel.event("breakpoint", breakpoint={"id": 1, "verified": True, "line": 3})
    channel.event("stopped", threadId=2, reason="breakpoint")
    state = app.wait(app.owner)
    assert state["pause"] == 1 and state["breakpoints"][0]["bound"]
    first = app.stack(app.owner, 1)[0]
    assert first["breakpoint_hit"]
    observation = app.observe(app.owner, 1, first["handle"], ["selected", "absent"])
    assert [value["name"] for value in observation["locals"]] == ["selected"]
    assert observation["not_observed"] == ["absent"]
    restricted = app.observe(app.owner, 1, first["handle"], ["db_password", "text"])
    secret, text = restricted["locals"]
    assert secret["redacted"] and "private display" not in json.dumps(restricted)
    assert text["truncated"] and len(text["display"]) == 256
    app.advance(app.owner, 1, "next")
    channel.event("stopped", threadId=2, reason="step")
    assert app.wait(app.owner)["pause"] == 2
    assert not app.stack(app.owner, 2)[0]["breakpoint_hit"]
    with pytest.raises(ValueError, match="frame"):
        app.observe(app.owner, 2, first["handle"], ["selected"])
    with pytest.raises(ValueError, match="Stale"):
        app.advance(app.owner, 1, "next")
    with pytest.raises(ValueError):
        app.advance(app.owner, 2, "evaluate")
    assert channel.sent.count("next") == 1


def test_termination_requires_one_explicit_disconnect_ack_before_stdio_close(session):
    app, channel, retired = session
    app.start(app.owner, [1])
    deadline = time.monotonic() + 2
    with pytest.raises(ValueError):
        app.disconnect(app.owner, deadline)
    channel.event("exited", exitCode=0)
    channel.event("terminated")
    assert app.wait(app.owner)["terminated"]
    channel.event("debugpySockets", sockets=[])
    with pytest.raises(PermissionError):
        app.disconnect(("p", "other"), deadline)
    assert "disconnect" not in channel.sent
    state = app.disconnect(app.owner, deadline)
    assert state["terminated"] and state["exit_code"] == 0 and state["disconnect_confirmed"]
    assert not state["cleanup_complete"] and not retired and not channel.pending
    with pytest.raises(ValueError):
        app.disconnect(app.owner, deadline)
    assert channel.sent.count("disconnect") == 1
    app.stop(app.owner)
    assert len(retired) == 1


@pytest.mark.parametrize("fault", ["missing", "wrong_id", "denied"])
def test_missing_or_wrong_disconnect_ack_cannot_complete_a_session(session, monkeypatch, fault):
    app, channel, retired = session
    app.start(app.owner, [1])
    channel.event("terminated")
    assert app.wait(app.owner)["terminated"]
    send = channel.send

    def broken(name, args):
        seq = send(name, args)
        assert name == "disconnect" and args == {}
        if fault == "missing":
            channel.pending.clear()
        elif fault == "wrong_id":
            channel.pending[-1]["request_seq"] = seq + 1
        else:
            channel.pending[-1]["success"] = False
        return seq

    monkeypatch.setattr(channel, "send", broken)
    with pytest.raises(TimeoutError if fault == "missing" else AdapterLost):
        app.disconnect(app.owner, time.monotonic() + 2)
    state = app.status(app.owner)
    assert state["phase"] == "lost" and not state["disconnect_confirmed"]
    assert not state["cleanup_complete"] and len(retired) == 1


def test_exit_or_stop_is_not_success_or_cleanup(session):
    app, channel, retired = session
    app.start(app.owner, [1])
    channel.event("exited", exitCode=7)
    state = app.wait(app.owner)
    assert state["phase"] == "exited" and state["waiting"] and not state["cleanup_complete"]
    channel.event("stopped", threadId=2, reason="breakpoint")
    channel.event("terminated")
    state = app.wait(app.owner)
    assert state["exit_code"] == 7 and state["terminated"] and state["pause"] == 0
    with pytest.raises(PermissionError):
        app.stop(("p", "other"))
    assert not app.stop(app.owner)["cleanup_complete"]
    app.stop(app.owner)
    assert len(retired) == 1
    with pytest.raises(RuntimeError):
        app.start(app.owner, [1])
    assert channel.sent.count("launch") == 1


@pytest.mark.parametrize("message", [
    {"type": "request", "command": "runInTerminal"},
    {"type": "response", "command": "initialize", "request_seq": 1, "success": True},
    {"type": "event", "event": "debugpySockets", "body": {"sockets": [{"internal": False, "host": "127.0.0.1"}]}},
])
def test_unexpected_message_cannot_launch_or_replay(session, message):
    app, channel, retired = session
    app.start(app.owner, [3])
    channel.pending.append(message)
    with pytest.raises(AdapterLost):
        app.wait(app.owner)
    assert len(retired) == 1 and channel.sent.count("launch") == 1
    assert app.status(app.owner)["phase"] == "lost"


def test_racing_operators_and_stop_during_wait(session):
    app, channel, retired = session
    app.start(app.owner, [3])
    entered, release = threading.Event(), threading.Event()

    def stalled(deadline):
        entered.set()
        assert release.wait(4)
        return {"type": "event", "event": "stopped", "body": {"threadId": 1, "reason": "breakpoint"}}

    channel.receive = stalled
    errors = []

    def wait():
        try:
            app.wait(app.owner)
        except AdapterLost as error:
            errors.append(str(error))

    thread = threading.Thread(target=wait)
    thread.start()
    try:
        assert entered.wait(4)
        with pytest.raises(RuntimeError, match="progress"):
            app.configure(app.owner, [1])
        app.stop(app.owner)
    finally:
        release.set()
        thread.join(4)
    assert not thread.is_alive() and errors and len(retired) == 1
    assert app.status(app.owner)["pause"] == 0


def test_frame_length_counts_bytes_and_rejects_unbounded_input():
    message = {"seq": 1, "type": "event", "event": "output", "body": {"output": "状态"}}
    body = json.dumps(message, ensure_ascii=False).encode()
    frame = b"Content-Length: %d\r\n\r\n" % len(body) + body
    assert _read_frame(BytesIO(frame)) == message
    for raw in (frame[:-1], b"Content-Length: 9999999\r\n\r\n", b"garbage", b"Content-Length: 0\r\n\r\n"):
        with pytest.raises(AdapterLost):
            _read_frame(BytesIO(raw))
