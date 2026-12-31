"""A successful observed command need not modify a formal file to count."""
import pytest
from tests.test_workspace_candidate_service import make, fake_producer
from backend.core.loop.completion_protocol import HostCompletionEvaluator, HostCompletionEvidence


def required(ctx):
    ctx.process.update_context_snapshot(lambda s: {**s, "task_contract": {"required_tool_calls": [{"tool_name": "exec_command", "min_calls": 1}]}})
    reasons = []
    HostCompletionEvaluator._verify_required_tool_calls(ctx.process, reasons)
    return reasons


def test_readonly_native_command_counts_without_manufacturing_a_write(tmp_path_factory, monkeypatch):
    fake_producer(monkeypatch, tmp_path_factory)
    ctx, call = make(tmp_path_factory)
    result = call({"argv": ["python", "--version"]})
    assert not result.is_error
    assert result.receipt["effect_state"] == "not_committed"
    ctx.process.tool_receipts = [result.receipt]
    assert required(ctx) == []
    assert HostCompletionEvidence.collect(ctx.process).action_receipt_ids == ()


@pytest.mark.parametrize("change", [
    {"succeeded": False}, {"producer_completed": None}, {"producer_exit_code": 1},
    {"input_applicability": "changed"}, {"output_publication": "withheld"},
    {"output_publication": "unknown"}, {"file_service_result": False},
    {"task_id": "another-task"},
])
def test_unfinished_stale_failed_or_other_task_call_does_not_count(tmp_path_factory, monkeypatch, change):
    fake_producer(monkeypatch, tmp_path_factory)
    ctx, call = make(tmp_path_factory)
    result = call({"argv": ["python", "--version"]})
    ctx.process.tool_receipts = [{**result.receipt, **change}]
    assert required(ctx)


@pytest.mark.parametrize("kind", ["answer", "plan", "review", "supervisor"])
@pytest.mark.parametrize("outcome", ["missing", "denied", "previous", "excess", "confirmed", "optional"])
def test_explicit_call_counts_survive_task_kind_changes(tmp_path_factory, kind, outcome):
    from backend.core.loop.completion_protocol import CompletionClaim
    from backend.core.loop.models import AgentProcess, RingLevel
    from backend.core.loop.session import AgentSession
    from backend.core.loop.task_contract import validate_contract_proposal

    process = AgentProcess(
        "current-process", kind, RingLevel.RING_0,
        actor_kind="supervisor" if kind == "supervisor" else "executor",
        task_kind=kind, active_task_id="current-task", session=AgentSession(),
    )
    args = {"goal": "Report the result", "execution_mode": "either"}
    if outcome != "optional":
        args["required_tool_calls"] = [
            {"tool_name": "read_file", "min_calls": 1, "max_calls": 1},
        ]
    contract = validate_contract_proposal(args, str(tmp_path_factory))
    process.update_context_snapshot(lambda s: {**s, "task_contract": contract})
    read = {
        "tool_name": "read_file", "receipt_id": "first", "task_id": "current-task",
        "succeeded": True, "committed": True,
    }
    process.tool_receipts = {
        "missing": [],
        "denied": [dict(read, succeeded=False, committed=False, execution_state="not_started")],
        "previous": [dict(read, task_id="previous-task")],
        "excess": [read, dict(read, receipt_id="second")],
        "confirmed": [read],
        "optional": [],
    }[outcome]
    response = "Here is the result."
    process.completion_claim = CompletionClaim.from_args(
        {"result": response, "verification": [{"claim": "I read the file"}]},
        step=2, process=process,
    )
    if kind == "review":
        process.review_claim = {"verdict": "approved", "summary": response}

    evaluation = HostCompletionEvaluator.evaluate(process, response)
    if outcome in {"confirmed", "optional"}:
        assert evaluation.allowed, evaluation.reasons
    else:
        assert not evaluation.allowed
        bound = "maximum" if outcome == "excess" else "minimum"
        assert sum("required tool read_file" in r and bound in r for r in evaluation.reasons) == 1
