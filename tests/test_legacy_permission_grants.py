"""Old checkpoint data is readable, but never an unbound execution grant."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from backend.core.loop.agent_tool import AgentTool, ApprovalMode
from backend.core.loop.execution_contract import HOST_COMPUTE
from backend.core.loop.execution_context import ExecutionContext
from backend.core.loop.models import AgentProcess, RingLevel
from backend.core.loop.session import AgentSession
from backend.core.loop.tool_pipeline import ToolPipeline
from backend.core.loop.permission_broker import (
    arguments_digest, authorize_external_resources, consume_exact_grant,
    create_permission_request, grant_from_decision, grant_is_current, matching_grant,
    tool_contract_digest,
)


def fixture(root):
    calls = []
    tool = AgentTool("approved", "test", {}, lambda args: calls.append(args) or {"ok": True},
                     execution_contract=HOST_COMPUTE, approval=ApprovalMode.ASK)
    process = AgentProcess(process_id="legacy", role="worker", ring_level=RingLevel.RING_0,
                           active_task_id="task", worktree_path=str(root), session=AgentSession())
    return tool, process, calls


def grant_for(tool, process, resource):
    return {"process_id": process.process_id, "task_id": process.active_task_id,
            "tool_name": tool.name, "effect": "read", "resource": str(resource),
            "scope": "task", "remaining_uses": 1, "arguments_digest": arguments_digest({}),
            "tool_contract_digest": tool_contract_digest(tool),
            "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()}


@pytest.mark.parametrize("missing", ["tool_contract_digest", "expires_at", "both"])
def test_all_admission_paths_refuse_legacy_grant(tmp_path_factory, missing):
    tool, process, calls = fixture(tmp_path_factory)
    grant = grant_for(tool, process, tmp_path_factory)
    for field in (["tool_contract_digest", "expires_at"] if missing == "both" else [missing]):
        grant.pop(field)
    process.approval_grants = [grant]
    assert matching_grant(process, tool.name, {}, per_invocation=False, tool=tool, consume=True) is None
    assert consume_exact_grant(process, tool.name, {}) is None
    allowed, error = authorize_external_resources(process, tool.name, "read", {}, [str(tmp_path_factory)], tool=tool)
    assert allowed == [] and error
    ctx = ExecutionContext(process=process, session=process.session, workspace_path=str(tmp_path_factory))
    result = ToolPipeline().execute({"name": tool.name, "args": {}}, tool, ctx, "legacy")
    assert result.diagnostics["code"] == "APPROVAL_GRANT_INVALID"
    assert grant["remaining_uses"] == 1 and not calls


def test_name_only_artifact_does_not_approve_execution(tmp_path_factory):
    tool, process, calls = fixture(tmp_path_factory)
    ctx = ExecutionContext(process=process, session=process.session, workspace_path=str(tmp_path_factory),
                           artifacts={"approvals": {tool.name}})
    result = ToolPipeline().execute({"name": tool.name, "args": {}}, tool, ctx, "legacy-name")
    assert result.diagnostics["code"] == "APPROVAL_GRANT_INVALID" and not calls


@pytest.mark.parametrize("digest,expiry", [
    (None, "valid"), ("", "valid"), ("old", "valid"), ("g" * 64, "valid"),
    ("a" * 64, ""), ("a" * 64, "invalid"), ("a" * 64, "2026-01-01T00:00:00"),
    ("a" * 64, 123),
])
def test_malformed_grants_refused_without_tool(digest, expiry):
    if expiry == "valid":
        expiry = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
    assert not grant_is_current({"process_id": "worker", "tool_contract_digest": digest,
                                 "expires_at": expiry}, SimpleNamespace(process_id="worker"))


@pytest.mark.parametrize("missing", ["tool_contract_digest", "expires_at"])
def test_old_pending_decision_cannot_mint_valid_grant(tmp_path_factory, missing):
    tool, process, _ = fixture(tmp_path_factory)
    create_permission_request(process, {"purpose": "legacy request test", "tool_name": tool.name,
                                       "arguments": {}}, {tool.name: tool}, str(tmp_path_factory))
    process.pending_decision["permission_request"].pop(missing)
    assert grant_from_decision(process, process.pending_decision, "allow_once") is None
    assert process.approval_grants == []


def test_new_explicit_user_decision_still_executes(tmp_path_factory):
    tool, process, calls = fixture(tmp_path_factory)
    create_permission_request(process, {"purpose": "new approval test", "tool_name": tool.name,
                                       "arguments": {}}, {tool.name: tool}, str(tmp_path_factory))
    assert grant_from_decision(process, process.pending_decision, "allow_once")
    ctx = ExecutionContext(process=process, session=process.session, workspace_path=str(tmp_path_factory))
    result = ToolPipeline().execute({"name": tool.name, "args": {}}, tool, ctx, "new-grant")
    assert not result.is_error and len(calls) == 1
    assert process.approval_grants[0]["remaining_uses"] == 0


@pytest.mark.parametrize("change", ["task", "process", "missing_binding", "replaced", "detached", "modified"])
def test_permission_must_belong_to_live_card_and_original_owner(tmp_path_factory, change):
    from copy import deepcopy

    tool, process, calls = fixture(tmp_path_factory)
    args = {"purpose": "check current decision", "tool_name": tool.name, "arguments": {}}
    create_permission_request(process, args, {tool.name: tool}, str(tmp_path_factory))
    card = deepcopy(process.pending_decision)
    if change == "task":
        process.active_task_id = "different-task"
    elif change == "process":
        process.process_id = "different-process"
    elif change == "missing_binding":
        process.pending_decision.pop("task_id")
        card = process.pending_decision
    elif change == "replaced":
        process.pending_decision = None
        create_permission_request(process, args, {tool.name: tool}, str(tmp_path_factory))
    elif change == "detached":
        process.pending_decision = None
    else:
        card["permission_request"]["resource"] = "capability://different"
    assert grant_from_decision(process, card, "allow_once") is None
    assert not process.approval_grants and not calls


def test_repeating_one_permission_answer_cannot_mint_a_second_grant(tmp_path_factory):
    from concurrent.futures import ThreadPoolExecutor
    from copy import deepcopy
    from threading import Barrier

    tool, process, _ = fixture(tmp_path_factory)
    create_permission_request(process, {"purpose": "single reply", "tool_name": tool.name,
                              "arguments": {}}, {tool.name: tool}, str(tmp_path_factory))
    card = deepcopy(process.pending_decision)
    replies = Barrier(2)

    def approve():
        replies.wait(timeout=10)
        return grant_from_decision(process, deepcopy(card), "allow_once")

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(approve) for _ in range(2)]
        assert sum(job.result() is not None for job in jobs) == 1
    assert len(process.approval_grants) == 1
    assert consume_exact_grant(process, tool.name, {}) is not None
    assert grant_from_decision(process, card, "allow_task") is None
    assert consume_exact_grant(process, tool.name, {}) is None


def test_public_permission_result_is_detached_and_only_exact_envelope_can_be_answered(tmp_path_factory):
    from copy import deepcopy

    tool, process, calls = fixture(tmp_path_factory)
    result = create_permission_request(process, {
        "purpose": "use the public request result", "tool_name": tool.name, "arguments": {},
    }, {tool.name: tool}, str(tmp_path_factory))
    expected = deepcopy(process.pending_decision)
    public = deepcopy(result)
    assert public == {"status": "awaiting_user", **expected}
    result["permission_request"]["arguments_digest"] = arguments_digest({"different": True})
    result["options"][0]["action"] = "deny"
    assert process.pending_decision == expected
    for stale in (result, {**public, "status": "completed"}, {**public, "extra": 1},
                  {**public, "decision_id": "other"}, {**public, "task_id": "other"}):
        assert grant_from_decision(process, stale, "allow_once") is None
    assert not process.approval_grants and not calls
    assert grant_from_decision(process, public, "allow_once")
    assert consume_exact_grant(process, tool.name, {})
    assert grant_from_decision(process, public, "allow_once") is None
    assert grant_from_decision(process, process.pending_decision, "allow_task") is None
    assert consume_exact_grant(process, tool.name, {}) is None
