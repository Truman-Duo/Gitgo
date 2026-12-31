"""Dispatch one user-bound delivery check through the ordinary tool pipeline."""
from __future__ import annotations

import uuid

from backend.core.knowledge.experience_bindings import current_task_binding, require_current
from backend.core.storage.models import ExperienceError


def run_delivery_check(ctx, tools, commit, emit) -> None:
    process = ctx.process
    binding = current_task_binding(process)
    if not binding or not binding.get("check"):
        return
    require_current(process.bound_storage, binding)
    check = binding["check"]
    identity = {"binding_id": binding["binding_id"], "version": binding["version"], "task_id": binding["task_id"]}
    prior = next((receipt for receipt in reversed(process.tool_receipts)
                  if receipt.get("experience_binding") == identity), None)
    if prior is not None:
        _require_test_pass(process, prior)
        return
    if any(entry.get("event") == "experience_delivery_check_started" and entry.get("binding") == identity
           for entry in process.session.host_ledger):
        raise ExperienceError("EXPERIENCE_CHECK_OUTCOME_UNKNOWN", "Reconcile the existing delivery check before retrying.")
    tool = tools.get("run_test")
    if tool is None or tool.execution_contract.broker != "tests.workspace.run":
        raise ExperienceError("EXPERIENCE_CHECK_UNAVAILABLE", "The native registered test capability is unavailable.")
    from .tool_pipeline import ToolPipeline
    execution_id = str(uuid.uuid4())
    event = {"event": "experience_delivery_check_started", "binding": identity,
             "test_id": check["test_id"], "execution_id": execution_id}
    process.session.host_ledger.append(event)
    # The task-observation checkpoint precedes every possible native effect.
    emit(event)
    paths = [binding["target_path"], *(item["path"] for item in check["recipe"])]
    call = {"name": "run_test", "args": {"test_id": check["test_id"], "target": check["target"],
            "seeds": [42], "timeout": 60, "input_files": paths, "execution_files": paths}}
    ctx.artifacts["experience_delivery_check"] = {
        "recipe": {item["path"]: item["version"].removeprefix("sha256:") for item in check["recipe"]},
        "target_path": binding["target_path"],
    }
    try:
        result = ToolPipeline().execute(call, tool, ctx, execution_id)
    finally:
        ctx.artifacts.pop("experience_delivery_check", None)
    result.receipt["experience_binding"] = identity
    commit([call], [result], rolled_back=False)
    require_current(process.bound_storage, binding)
    _require_test_pass(process, result.receipt)


def _require_test_pass(process, receipt: dict) -> None:
    if receipt.get("succeeded") is not True or receipt.get("test_passed") is not True:
        raise ExperienceError("EXPERIENCE_CHECK_FAILED", "The bound delivery check did not pass.",
                              receipt_id=receipt.get("receipt_id"), cause=receipt.get("error_code"))
    from .validation_evidence import test_receipt_assessment
    status = test_receipt_assessment(process, receipt)
    if status["state"] != "current":
        raise ExperienceError("EXPERIENCE_CHECK_STALE", "The checked delivery inputs changed before delivery.")
