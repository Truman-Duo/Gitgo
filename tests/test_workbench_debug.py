"""Admission, source identity, real stop and revocation at the tool boundary."""
import hashlib
import sys

import pytest

from backend.core.loop.debug_adapter import AdapterChannel
from backend.core.loop.debug_session import DebugSession
from backend.core.loop.manager import SessionStore
from backend.core.loop.task_execution_policy import activate
from backend.core.workbench import python_adapter
from tests.test_workbench_compute import _load, isolated_python, runtime, workspace_native_launcher  # noqa: F401


def _input(workspace):
    source = b"value = 2\nvalue += 5\nprint(value)\n"
    (workspace / "owned.py").write_bytes(source)
    return {"operation": "debug_python", "path": "owned.py", "expected_sha256": hashlib.sha256(source).hexdigest(),
            "line": 2, "step": True, "local_names": ["value"]}


@pytest.fixture
def provisioned(request):
    if sys.platform not in {"win32", "linux"} or not python_adapter.adapter_root().exists():
        pytest.skip("A verified debugpy source runtime is required")
    python_adapter.image()
    if sys.platform == "win32":
        return request.getfixturevalue("workspace_native_launcher")


def test_debug_launch_needs_approval_and_pinned_runtime(runtime, monkeypatch):
    _, _, run, _, workspace = runtime
    args = _input(workspace)
    denied = run(args, grant=False)
    assert denied.is_error and not denied.receipt.get("native_producers")

    def missing():
        raise ValueError("Managed adapter is missing")

    monkeypatch.setattr(python_adapter, "image", missing)
    unavailable = run(args)
    assert unavailable.is_error and "Managed adapter is missing" in unavailable.formatted
    assert not unavailable.receipt.get("native_producers")


def test_changed_file_is_not_launched(runtime, monkeypatch):
    _, _, run, _, workspace = runtime
    args = _input(workspace)
    (workspace / "owned.py").write_text("raise SystemExit", encoding="utf8")
    monkeypatch.setattr(python_adapter, "image", lambda: None)
    result = run(args)
    assert result.is_error and "changed" in result.formatted
    assert not result.receipt.get("native_producers")


def test_each_debug_command_rechecks_one_live_contract(runtime, monkeypatch):
    from backend.core.loop import permission_broker as broker
    from backend.core.loop.mechanisms import snapshot
    from backend.core.loop.operation_policy import decide_tool_operation
    from backend.core.workbench.compute_runtime import WorkbenchComputeRuntime
    from backend.core.workbench.debug_runtime import DebugRun

    ctx, tool, _, _, workspace = runtime
    args = _input(workspace)
    process = ctx.process
    broker.create_permission_request(process, {"tool_name": tool.name, "arguments": args,
        "purpose": "Inspect one disposable script"}, {tool.name: tool}, str(workspace))
    grant = broker.grant_from_decision(process, process.pending_decision, "allow_once")
    assert grant
    process.pending_decision = None
    binding = WorkbenchComputeRuntime(None, ctx, broker.tool_contract_digest(tool),
                                      (process.process_id, process.active_task_id), tool)
    binding.debug_authority = ((grant,), snapshot(process), decide_tool_operation(tool, args, process=process))
    debug = DebugRun(binding, args, float("inf"))
    debug._stage = workspace
    debug.target = object()
    scans = []
    observe = broker._runtime_implementation_digest

    def counted():
        scans.append(len(debug.calls))
        return observe()

    monkeypatch.setattr(broker, "_runtime_implementation_digest", counted)
    for command in ("initialize", "launch"):
        with debug.dispatch(debug.target, command):
            pass
    assert scans == [0, 1]
    with monkeypatch.context() as change:
        change.setattr(binding, "registration", "0" * 64)
        with pytest.raises(PermissionError), debug.dispatch(debug.target, "next"):
            pytest.fail("A stale runtime registration must stop dispatch")
    monkeypatch.setattr(broker, "_runtime_implementation_digest", lambda: "1" * 64)
    with pytest.raises(PermissionError), debug.dispatch(debug.target, "continue"):
        pytest.fail("An implementation change must stop dispatch")
    assert debug.calls == ["initialize", "launch"]


def test_live_controlled_script_and_historical_workbench_import(runtime, provisioned):
    ctx, _, run, sources, workspace = runtime
    args = _input(workspace)
    result = run(args)
    report = _load(ctx, sources, result)
    assert result.receipt["runtime_cleanup"]["complete"] is True, result.receipt["runtime_cleanup"]
    assert result.receipt["native_producers"][0]["access_retired"]
    assert report["status"] == "stepped" and report["exit_code"] == 0
    assert report["commands"][-1] == "disconnect"
    assert result.receipt["native_producers"][0]["debug_session"]["disconnect_confirmed"] is True
    assert [s["locals"][0]["display"] for s in report["observations"]] == ["2", "7"]
    assert [s["line"] for s in report["observations"]] == [2, 3]
    assert [s["pause"] for s in report["observations"]] == [1, 2]
    assert all(s["source_sha256"] == args["expected_sha256"] for s in report["observations"])
    sheet = sources.sheets.create("Debug evidence", [])
    saved = sources.import_result(sheet["sheet_id"], sheet["revision"], cell_id="stop",
                                  locator=result.data["result_locator"])
    assert saved["applicability"]["reason"] == "debug_observation_historical"
    ref = {key: saved[key] for key in ("sheet_id", "revision", "cell_id")}
    (workspace / "owned.py").write_text("value = 100\n", encoding="utf8")
    value, detail = sources.compute_input(ref, "/observations/0/locals/0/display")
    assert value == '"2"' and detail["applicability"]["state"] == "needs_recheck"


def test_clean_target_exit_cannot_publish_without_disconnect_ack(runtime, provisioned, monkeypatch):
    _, _, run, _, workspace = runtime
    received = AdapterChannel.receive
    dropped = []

    def drop_ack(channel, deadline):
        message = received(channel, deadline)
        if message.get("type") == "response" and message.get("command") == "disconnect":
            dropped.append(message["request_seq"])
            raise TimeoutError("No final acknowledgement")
        return message

    monkeypatch.setattr(AdapterChannel, "receive", drop_ack)
    result = run(_input(workspace))
    assert len(dropped) == 1 and result.is_error and not result.data.get("result_locator")
    producer = result.receipt["native_producers"][0]
    session = producer["debug_session"]
    assert session["adapter_terminated"] and session["exit_code"] == 0
    assert session["sent"][-1] == "disconnect" and not session["disconnect_confirmed"]
    assert producer["access_retired"] and result.receipt["runtime_cleanup"]["complete"]
    assert result.data["error"] == "TOOL_TIMEOUT", result.formatted
    assert result.diagnostics["runner"]["timed_out"] is True


@pytest.mark.parametrize("change", ["policy", "withdraw", "source", "cancel", "disconnect"])
def test_no_resume_after_authority_change_or_disconnect(runtime, provisioned, monkeypatch, change):
    ctx, _, run, _, workspace = runtime
    args = _input(workspace)
    sent, paused = [], []
    original = DebugSession.advance
    send = AdapterChannel.send

    def record(channel, command, payload):
        sequence = send(channel, command, payload)
        sent.append(command)
        return sequence

    def intervene(app, owner, pause, operation):
        assert app.status(owner)["phase"] == "paused"
        paused.append(pause)
        if change == "policy":
            store = SessionStore(str(workspace), state_home=workspace.parent / "policy-state")
            try:
                activate(ctx.process, ctx.process.active_task_id,
                         {"include_children": True, "allow_only": ["workbench"], "rules": []}, 0, store)
            finally:
                store.close()
        elif change == "withdraw":
            ctx.process.approval_grants.clear()
        elif change == "source":
            (workspace / "owned.py").write_text("value = 99\n", encoding="utf8")
        elif change == "cancel":
            ctx.cancel()
        else:
            app._port.detach()
        return original(app, owner, pause, operation)

    monkeypatch.setattr(DebugSession, "advance", intervene)
    monkeypatch.setattr(AdapterChannel, "send", record)
    result = run(args)
    assert result.is_error and not result.data.get("result_locator")
    assert paused == [1] and sent.count("launch") == 1
    assert "next" not in sent and "continue" not in sent
    assert result.receipt["runtime_cleanup"]["complete"] is True, result.receipt["runtime_cleanup"]
    assert result.receipt["native_producers"][0]["launch_state"] == "started"
    session = result.receipt["native_producers"][0]["debug_session"]
    assert session["pause"] == 1 and session["sent"] == sent
    if change in {"policy", "withdraw", "source"}:
        assert result.data.get("error") == "TOOL_DENIED"
        assert "No further commands sent" in result.formatted
    elif change == "disconnect":
        assert result.data["error"] == "TOOL_CRASH"
        assert result.diagnostics["runner"]["timed_out"] is False
