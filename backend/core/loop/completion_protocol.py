"""Task-kind-aware completion claims and deterministic host evaluation."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from pathlib import Path
from typing import Any
import hashlib
import re

from backend.core.loop.operation_policy import is_task_action
from backend.core.prompt_templates import load_prompt


class TaskKind(str, Enum):
    SUPERVISOR = "supervisor"
    ANSWER = "answer"
    ACTION = "action"
    PLAN = "plan"
    REVIEW = "review"


@dataclass(frozen=True)
class CompletionClaim:
    result: str
    verification: tuple[dict[str, Any], ...] = field(default_factory=tuple)
    files: tuple[str, ...] = field(default_factory=tuple)
    diff_summary: str = ""
    manual_evidence: str = ""
    declared_at_step: int = 0
    declared_at: str = ""
    source: str = "complete_task"

    @staticmethod
    def is_explicit_response(response: str) -> bool:
        """An actual completion claim differs from a provider stopping output."""
        return bool(re.search(r"(?m)^\s*TASK_COMPLETE\s*$", response)
                    or re.search(r"(?m)^\s*FINAL_ANSWER\s*:", response))

    @classmethod
    def from_args(cls, args: dict, *, step: int, process=None) -> "CompletionClaim":
        result = str(args.get("result", "")).strip()
        if not result:
            raise ValueError("complete_task requires a non-empty result")
        verification_raw = args.get("verification", []) or []
        if not isinstance(verification_raw, list):
            raise ValueError("complete_task.verification must be an array")
        verification = tuple(
            dict(item) for item in verification_raw if isinstance(item, dict)
        )
        if process is not None:
            verification = bind_verification_receipts(process, verification)
        files = tuple(str(item) for item in (args.get("files", []) or []))
        return cls(
            result=result,
            verification=verification,
            files=files,
            diff_summary=str(args.get("diff_summary", "")).strip(),
            manual_evidence=str(args.get("manual_evidence", "")).strip(),
            declared_at_step=step,
            declared_at=datetime.now().isoformat(),
            source="complete_task",
        )

    @classmethod
    def from_response(cls, response: str, *, step: int) -> "CompletionClaim":
        """Capture an explicit model completion marker as a semantic claim.

        This does not manufacture action evidence.  The model supplied the
        declaration; receipts, tests and review remain independent Host facts.
        """
        result = re.sub(r"(?m)^\s*TASK_COMPLETE\s*$", "", response).strip()
        result = re.sub(r"(?im)^\s*FINAL_ANSWER\s*:\s*", "", result).strip()
        return cls(
            result=result or "Task completed",
            declared_at_step=step,
            declared_at=datetime.now().isoformat(),
            source="final_response",
        )

    @classmethod
    def from_dict(cls, raw: dict | None) -> "CompletionClaim | None":
        if not isinstance(raw, dict) or not str(raw.get("result", "")).strip():
            return None
        return cls(
            result=str(raw.get("result", "")),
            verification=tuple(
                dict(item) for item in (raw.get("verification") or [])
                if isinstance(item, dict)
            ),
            files=tuple(str(item) for item in (raw.get("files") or [])),
            diff_summary=str(raw.get("diff_summary") or ""),
            manual_evidence=str(raw.get("manual_evidence") or ""),
            declared_at_step=int(raw.get("declared_at_step", 0) or 0),
            declared_at=str(raw.get("declared_at") or ""),
            source=str(raw.get("source") or "complete_task"),
        )

    def to_dict(self) -> dict:
        return {
            "result": self.result,
            "verification": [dict(v) for v in self.verification],
            "files": list(self.files),
            "diff_summary": self.diff_summary,
            "manual_evidence": self.manual_evidence,
            "declared_at_step": self.declared_at_step,
            "declared_at": self.declared_at,
            "source": self.source,
        }


@dataclass(frozen=True)
class HostEvaluation:
    allowed: bool
    reasons: tuple[str, ...] = field(default_factory=tuple)
    gates: tuple[dict, ...] = field(default_factory=tuple)
    workbench_checks: tuple[dict, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class HostCompletionEvidence:
    """Host-observed facts, deliberately separate from the model claim."""

    factual_ready: bool
    action_receipt_ids: tuple[str, ...] = field(default_factory=tuple)
    required_test_ids: tuple[str, ...] = field(default_factory=tuple)
    test_failures: tuple[str, ...] = field(default_factory=tuple)
    reasons: tuple[str, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict:
        return {
            "factual_ready": self.factual_ready,
            "action_receipt_ids": list(self.action_receipt_ids),
            "required_test_ids": list(self.required_test_ids),
            "test_failures": list(self.test_failures),
            "reasons": list(self.reasons),
        }

    @classmethod
    def collect(cls, process, *, receipts=None, required_test_ids=None) -> "HostCompletionEvidence":
        all_receipts = _current_task_receipts(process) if receipts is None else receipts
        receipts = tuple(
            str(item.get("receipt_id"))
            for item in all_receipts
            if item.get("receipt_id")
            and item.get("succeeded") is True
            and item.get("committed") is True
            and is_task_action(item.get("tool_name", ""), str(item.get("effect", "read")))
        )
        if required_test_ids is None:
            required_test_ids = getattr(process, "required_test_ids", [])
        required = tuple(str(item) for item in (required_test_ids or []) if str(item))
        failures: tuple[str, ...] = ()
        reasons: list[str] = []
        if not receipts:
            reasons.append("no successful committed effectful receipt")
        if required:
            from .validation_evidence import test_receipt_assessment
            validation_cache = {}
            passed_test_receipts = [item for item in all_receipts
                if item.get("tool_name") == "run_test" and item.get("succeeded") is True
                and item.get("committed") is True and item.get("test_passed") is True and item.get("test_id")]
            current_test_ids = {
                str(item.get("test_id") or "")
                for item in all_receipts
                if item.get("tool_name") == "run_test"
                and item.get("succeeded") is True
                and item.get("committed") is True
                and item.get("test_passed") is True
                and item.get("test_id")
                and test_receipt_assessment(process, item, cache=validation_cache)["state"] == "current"
            }
            missing_current = [
                item for item in required if item not in current_test_ids
            ]
            if missing_current:
                failures = tuple(
                    f"{item}:" + ("not_run_by_current_process" if not any(r.get("test_id") == item for r in passed_test_receipts)
                                   else "validation_needs_recheck")
                    for item in missing_current
                )
            workspace = str(getattr(process, "worktree_path", ""))
            if not workspace:
                failures += tuple(
                    f"{item}:workspace_unavailable" for item in required
                )
            else:
                from backend.core.loop.test_manifest import TestManifest
                manifest = TestManifest.load(workspace)
                _passed, raw_failures = manifest.evaluate_required(
                    list(required), validation_cache=validation_cache
                )
                failures += tuple(raw_failures)
                for test_id in required:
                    record = manifest.records.get(test_id)
                    if record and not any(r.get("test_id") == test_id and r.get("test_target") == record.target
                            and all((r.get("validation_version") or {}).get(k) == (record.validation_version or {}).get(k)
                                    for k in ("digest", "workspace", "scope", "input_files"))
                            for r in passed_test_receipts):
                        failures += (f"{test_id}:test_run_binding_changed",)
            if failures:
                reasons.append("required tests are not all passing")
        return cls(
            factual_ready=not reasons,
            action_receipt_ids=receipts,
            required_test_ids=required,
            test_failures=failures,
            reasons=tuple(reasons),
        )


class HostCompletionEvaluator:
    """Non-agent hard gates. Neither A nor B can override these checks."""

    @classmethod
    def outstanding_gates(cls, process, signals: list | None = None, harness_result=None, candidate=None, *, stage_entry=False) -> dict:
        """Project the authoritative evaluator into an actionable checklist.

        This is a read model over :meth:`evaluate`, not another completion
        policy.  It lets the Host do receipt/test/child bookkeeping once so the
        model does not burn turns rediscovering why completion was rejected.
        """
        claim = getattr(process, "completion_claim", None)
        review_claim = getattr(process, "review_claim", None)
        probe = (
            str(getattr(claim, "result", "") or "")
            or str((review_claim or {}).get("summary", ""))
            or "Host completion readiness probe"
        )
        evaluator = cls.evaluate_stage_entry if stage_entry else cls.evaluate
        evaluation = evaluator(process, probe if candidate is None else candidate, signals)
        if harness_result is None and signals:
            from .harness.completion import CompletionGuard
            harness_result = CompletionGuard().on_signals(signals, process)

        gates = list(evaluation.gates)
        if harness_result is not None:
            from .completion_gates import CompletionReasons
            extra = CompletionReasons()
            with extra.scope("required_tool_evidence", degradable=True):
                for name in harness_result.missing_tools:
                    extra.append("required tool has no successful receipt: " + name)
            extra.extend("unresolved governance instruction: " + warning for warning in harness_result.warnings)
            if harness_result.blocked and not extra:
                extra.append("completion policy plugin blocked delivery")
            gates.extend(extra.gates)
        return {"ready": not gates, "gate_count": len(gates), "gates": gates,
                "assessment_kind": "readiness_probe" if candidate is None else "candidate_evaluation",
                "candidate_source": ("supplied" if candidate is not None else
                                     "completion_claim" if claim or review_claim else "placeholder"),
                "task_id": process.active_task_id or process.process_id}

    @classmethod
    def evaluate(cls, process, response: str, signals: list | None = None, *, exact_candidate=False) -> HostEvaluation:
        return cls._evaluate(process, response, signals, final_semantic_review=True, exact_candidate=exact_candidate)

    @classmethod
    def evaluate_stage_entry(cls, process, response: str, signals: list | None = None) -> HostEvaluation:
        """Admit a registered completion stage, never terminal delivery.

        All existing evidence, task, permission and workflow gates are shared.
        Only the final semantic certificate waits for the stage's real result.
        The normal evaluator is still required under the final delivery fence.
        """
        from backend.core.mechanism_runtime.application import bound_application
        application = bound_application(process)
        if application is None or not application.has_completion_stages():
            raise ValueError("MECHANISM_COMPLETION_STAGE_NOT_REGISTERED")
        return cls._evaluate(process, response, signals, final_semantic_review=False)

    @classmethod
    def _evaluate(cls, process, response: str, signals, *, final_semantic_review, exact_candidate=False):
        from .completion_gates import CompletionReasons
        reasons = CompletionReasons()
        from backend.core.mechanism_runtime.semantic_projection import unsettled_checkpoints
        for pending in unsettled_checkpoints(process):
            reasons.append('Registered checkpoint remains unsettled: ' + pending['instance_id'] + '/' + pending['unit_id']
                + ' (' + pending['phase'] + '); consume the canonical reply and settle or explicitly retire its exact invocation.')
        context, _ = process.read_context_snapshot() if getattr(process, 'read_context_snapshot', None) else ({}, 0)
        contract = context.get('task_contract') or {}
        from .main_dialogue import owns_dialogue, require_response_components, DialogueUpdateError
        dialogue = context.get('alignment_runtime') or {}
        if (owns_dialogue(dialogue) and dialogue.get('task_id') == (process.active_task_id or process.process_id)
                and dialogue.get('process_id') == process.process_id):
            try:
                require_response_components(process)
            except DialogueUpdateError as exc:
                with reasons.scope('dialogue_response'):
                    reasons.append(str(exc), code=exc.code)
        from backend.core.workbench.delivery import CONTEXT_KEY, assess_delivery
        workbench_checks = []
        if context.get(CONTEXT_KEY) or contract.get("required_workbench_claims"):
            candidate = response
            if not exact_candidate:
                claim = getattr(process, "completion_claim", None)
                review_claim = getattr(process, "review_claim", None)
                if response.strip() == "TASK_COMPLETE" and (claim or review_claim):
                    candidate = claim.result if claim else review_claim.get("summary", "")
                else:
                    candidate = CompletionClaim.from_response(response, step=process.steps_used).result
            workbench_checks = assess_delivery(process, context, candidate)
            with reasons.scope("workbench_delivery"):
                for check in workbench_checks:
                    if check["blocking"]:
                        reasons.append(f'Workbench {check["scope"]} ({check["status"]}): {check["reason"]}',
                                       **({"code": check["diagnostic_code"]} if check.get("diagnostic_code") else {}))
        # Accepted outputs survive plan/answer/action transitions. A process's
        # initial type is not permission to finish an amended implementation
        # contract before its first write (which promotes the runtime type).
        cls._evaluate_required_deliverables(process, contract, reasons)
        if (getattr(process, 'task_kind', '') != TaskKind.ACTION.value
                and (contract.get('routing_compilation') or {}).get('next_action') == 'request_self_execute'
                and not HostCompletionEvidence.collect(process).action_receipt_ids):
            reasons.append('The current contract requires execution, but no successful committed effectful receipt exists; '
                           'use request_self_execute for the declared work and continue under the current advancement mode.')
        if getattr(process, "read_context_snapshot", None):
            from .task_maintenance import guard
            maintenance = guard(process)
            if maintenance:
                reasons.append(maintenance[1], code=maintenance[0])
        from .coordination import pending_source_interface_decisions
        pending_interfaces = pending_source_interface_decisions(process)
        if pending_interfaces:
            with reasons.scope("coordination_decision"):
                reasons.append("output interface revision awaits supervisor decision: "
                               + ", ".join(pending_interfaces))
        alignment = context.get('alignment_runtime') or {}
        from .main_dialogue import owns_dialogue
        main_owned = (owns_dialogue(alignment)
            and alignment.get('task_id') == (process.active_task_id or process.process_id)
            and alignment.get('process_id') == process.process_id)
        if final_semantic_review and main_owned:
            from .alignment_evidence import alignment_input_digest, answer_digest
            binding = alignment.get('delivery') or {}
            if binding.get('source') == 'main_agent_candidate':
                candidate = process.completion_claim.result if response.strip() == 'TASK_COMPLETE' and process.completion_claim else response
                candidate = CompletionClaim.from_response(candidate, step=process.steps_used).result
                if (binding.get('candidate_digest') != answer_digest(candidate)
                        or binding.get('input_digest') != alignment_input_digest(process)
                        or binding.get('task_kind') != process.task_kind):
                    reasons.append('The actual delivery candidate or its current evidence changed; resubmit the current result through the normal completion boundary.',
                                   code='ALIGNMENT_DELIVERY_BINDING_STALE')
                if binding.get('artifact_manifest'):
                    from .delivery_artifacts import verify_manifest
                    if not process.completion_claim or not verify_manifest(process, binding['artifact_manifest'], process.completion_claim.files):
                        reasons.append('published artifact evidence changed or is no longer in the completion claim')
        review_required = True
        from .alignment_routing import uses_on_demand_review
        if (final_semantic_review and uses_on_demand_review(alignment)
                and alignment.get('task_id') == (process.active_task_id or process.process_id)
                and alignment.get('process_id') == process.process_id):
            from .alignment_routing import review_reason
            from .alignment_runtime import AlignmentRuntime
            review_required = bool(review_reason(process, AlignmentRuntime(process).payload(candidate=response)))
        if (final_semantic_review and not main_owned and alignment.get('enforced') and alignment.get('task_id') == (process.active_task_id or process.process_id)
                and alignment.get('process_id', process.process_id if not process.parent_id else '') == process.process_id):
            from .alignment_evidence import alignment_input_digest, answer_digest
            delivery = alignment.get('delivery') or {}
            candidate = process.completion_claim.result if response.strip() == 'TASK_COMPLETE' and process.completion_claim else response
            candidate = CompletionClaim.from_response(candidate, step=process.steps_used).result
            if (delivery.get('candidate_digest') != answer_digest(candidate)
                    or delivery.get('input_digest') != alignment_input_digest(process)
                    or (review_required and delivery.get('source') == 'host_on_demand')):
                reasons.append('alignment delivery requires a current semantic check of this candidate and user evidence', code='ALIGNMENT_REVIEW_REQUIRED')
            if delivery.get('artifact_manifest'):
                from .delivery_artifacts import verify_manifest
                claim = process.completion_claim
                if not claim or not verify_manifest(process, delivery['artifact_manifest'], claim.files):
                    reasons.append('published artifact evidence changed or is no longer in the completion claim')
        from backend.core.loop.engineering_workflow import EngineeringWorkflow
        try:
            if getattr(process, "read_context_snapshot", None):
                with process._context_lock:
                    for message in EngineeringWorkflow(process).completion_reasons():
                        reasons.append(message, code="ENGINEERING_PREREQUISITE_REQUIRED")
        except (ValueError, KeyError, TypeError, OSError) as exc:
            reasons.append(f"engineering workflow recovery requires inspection: {exc}", code="ENGINEERING_WORKFLOW_RECOVERY_REQUIRED")
        try:
            task_kind = TaskKind(getattr(process, "task_kind", TaskKind.ANSWER.value))
        except ValueError:
            reasons.append(f"unknown task_kind: {getattr(process, 'task_kind', '')}")
            return HostEvaluation(False, tuple(reasons), tuple(reasons.gates))

        # Explicit verification belongs to the task contract, regardless of
        # whether its deliverable is an answer, plan, review or mutation. A
        # failed test must not turn into ordinary completion after reclassification.
        if task_kind != TaskKind.ACTION and getattr(process, "required_test_ids", []):
            evidence = HostCompletionEvidence.collect(process)
            with reasons.scope("test_evidence", degradable=True):
                if evidence.test_failures:
                    reasons.append("required tests are not all passing")
                reasons.extend(f"required test failed: {failure}" for failure in evidence.test_failures)

        # Explicit call limits survive reclassification. A textual answer or
        # a supervisor claim cannot stand in for current Host receipts.
        cls._verify_required_tool_calls(process, reasons)

        if task_kind == TaskKind.SUPERVISOR:
            cls._evaluate_supervisor(process, response, reasons)
        elif task_kind == TaskKind.ACTION:
            claim = getattr(process, "completion_claim", None)
            if claim is None:
                reasons.append("action task requires an explicit semantic completion claim")
            else:
                cls._verify_receipt_references(process, claim, reasons)
            evidence = HostCompletionEvidence.collect(process)
            if not evidence.action_receipt_ids:
                reasons.append("no successful committed effectful receipt")
            with reasons.scope("test_evidence", degradable=True):
                if evidence.test_failures:
                    reasons.append("required tests are not all passing")
                reasons.extend(f"required test failed: {failure}" for failure in evidence.test_failures)
            from backend.core.loop.verification_policy import verification_plan
            plan = verification_plan(process)
            from .validation_evidence import has_current_review
            if plan.requires_independent_review and not has_current_review(process):
                with reasons.scope("verification", degradable=True):
                    reasons.append("independent reviewer approval is required "
                        f"(verification level {plan.level}: {', '.join(plan.reasons)})", code="INDEPENDENT_REVIEW_REQUIRED")
        elif task_kind == TaskKind.REVIEW:
            review_claim = getattr(process, "review_claim", None)
            if not isinstance(review_claim, dict):
                reasons.append("review task requires a complete_review claim")
            elif review_claim.get("verdict") not in {"approved", "changes_required"}:
                reasons.append("review verdict must be approved or changes_required")
            elif not review_claim.get("summary"):
                reasons.append("review claim requires a summary")
        elif not response.strip():
            reasons.append(f"{task_kind.value} task requires a non-empty final response")

        for signal in signals or []:
            severity = getattr(getattr(signal, "severity", None), "value", "")
            category = getattr(getattr(signal, "category", None), "value", "")
            if severity == "critical" and category == "block":
                reasons.append(
                    "active critical governance block: "
                    + str(getattr(signal, "rule", "unspecified"))[:160]
                )

        if getattr(process, "actor_kind", "") == "supervisor":
            manager = getattr(process, "_manager", None)
            unresolved = []
            child_ids = (
                process.coordination_snapshot()[0]
                if getattr(process, "coordination_snapshot", None)
                else list(getattr(process, "child_ids", []) or [])
            )
            for child_id in child_ids:
                contract = process.delegated_contracts.get(child_id, {})
                if contract.get('required_for_parent_completion') is False or contract.get('superseded_by'):
                    continue
                child = manager.get(child_id) if manager else None
                if child is not None and child.status.value in {
                    "running", "waiting", "cancelling", "awaiting_user",
                    "resume_available", "recovery_review_required", "recovering",
                }:
                    unresolved.append(child_id)
            if unresolved:
                reasons.append(
                    "delegated agents are still unresolved: " + ", ".join(unresolved)
                )

        return HostEvaluation(not reasons, tuple(reasons), tuple(reasons.gates), tuple(workbench_checks))

    @classmethod
    def _evaluate_supervisor(cls, process, response: str,
                             reasons: list[str]) -> None:
        """Validate delegated delivery without pretending A performed B's work."""
        if not response.strip():
            reasons.append("supervisor task requires a non-empty final response")

        manager = getattr(process, "_manager", None)
        if getattr(process, "coordination_snapshot", None):
            _child_ids, contracts, reviews = process.coordination_snapshot()
        else:
            contracts = dict(getattr(process, "delegated_contracts", {}) or {})
            reviews = dict(getattr(process, "child_reviews", {}) or {})
        from backend.core.loop.task_contract import get_task_contract
        root_contract = get_task_contract(process)
        required_minimum = int(
            root_contract.get("minimum_delegated_outcomes", 0) or 0
        )
        if root_contract.get('delegation_required') and required_minimum == 0 and not any(
            not contract.get('superseded_by') and manager is not None and manager.get(child_id) is not None
            and (not (root_contract.get("host_requirements") or {}).get("manual_B_creation")
                 or not contract.get("subagent_owner_contract"))
            for child_id, contract in contracts.items()
        ):
            reasons.append('[GITGO-E6101 REQUIRED_DELEGATION_UNSATISFIED] task requires an actual delegated agent; none exists')
        approved_required = 0
        for child_id, contract in contracts.items():
            if contract.get("superseded_by"):
                continue
            returned = contract.get("returned_assignment")
            if returned and returned["owner_task_id"] == (process.active_task_id or process.process_id):
                cls._evaluate_returned_work(process, returned, reasons)
                if returned["draft"].get("id") and not returned.get("accepted_result"):
                    reasons.append("Record the accepted delivery of the versioned returned assignment.",
                                   code="ASSIGNMENT_HANDOFF_DELIVERY_PENDING")
                continue
            if not contract.get("required_for_parent_completion", True):
                if (contract.get("subagent_owner_contract") and required_minimum
                        and not (root_contract.get("host_requirements") or {}).get("manual_B_creation")
                        and manager is not None):
                    from .assignment_handoff import current_versioned_review
                    helper = manager.get(child_id)
                    if (helper is not None and helper.worktree.get("promoted")
                            and current_versioned_review(process, helper, reviews.get(child_id, {}))):
                        approved_required += 1
                continue
            child_reason_start = len(reasons)
            child = manager.get(child_id) if manager else None
            if child is None:
                reasons.append(f"required delegated agent is missing: {child_id}")
                continue
            from .lifecycle import is_consumable_terminal
            if not is_consumable_terminal(child, manager):
                reasons.append(f"required delegated agent closeout is not finalized: {child_id}")
                continue
            result = child.result if isinstance(child.result, dict) else {}
            if child.status.value != "completed" or result.get("status") != "completed":
                reasons.append(
                    f"required delegated agent did not complete: {child_id} "
                    f"({child.status.value})"
                )
                continue
            review = reviews.get(child_id, {})
            if review.get("verdict") != "approved" or not review.get("summary"):
                reasons.append(
                    f"required delegated outcome lacks A structured approval: {child_id}", code="CHILD_REVIEW_REQUIRED"
                )
                continue
            if child.task_kind == TaskKind.ACTION.value:
                worktree = dict(getattr(child, "worktree", {}) or {})
                if (
                    worktree.get("isolated")
                    and worktree.get("own_commit")
                    and not worktree.get("promoted")
                ):
                    reasons.append(
                        f"approved child changes are not promoted: {child_id}", code="CHILD_PROMOTION_REQUIRED"
                    )
                known_receipts = {
                    str(item.get("receipt_id", ""))
                    for item in getattr(child, "tool_receipts", []) or []
                    if item.get("receipt_id")
                }
                committed_action_receipts = {
                    str(item.get("receipt_id", ""))
                    for item in getattr(child, "tool_receipts", []) or []
                    if item.get("receipt_id")
                    and item.get("succeeded") is True
                    and item.get("committed") is True
                    and is_task_action(item.get("tool_name", ""), str(item.get("effect", "read")))
                }
                reviewed_receipts = {
                    str(item) for item in review.get("receipt_ids", []) if str(item)
                }
                if not reviewed_receipts:
                    reasons.append(
                        f"A approval cites no child tool receipt: {child_id}"
                    )
                elif not reviewed_receipts.issubset(known_receipts):
                    reasons.append(
                        f"A approval cites unknown child tool receipt: {child_id}"
                    )
                elif not reviewed_receipts.intersection(committed_action_receipts):
                    reasons.append(
                        "A approval cites no successful committed child action receipt: "
                        f"{child_id}"
                    )
            excluded = (root_contract.get("host_requirements") or {}).get("excluded_process_ids", [])
            if len(reasons) == child_reason_start and child_id not in excluded:
                approved_required += 1

        if approved_required < required_minimum:
            reasons.append(
                "[GITGO-E6101 REQUIRED_DELEGATION_UNSATISFIED] "
                f"task contract requires {required_minimum} approved delegated "
                f"outcome(s), Host observed {approved_required}"
            )

    @classmethod
    def _evaluate_returned_work(cls, process, returned: dict, reasons) -> None:
        task_id = process.active_task_id or process.process_id
        receipts = [receipt for receipt in process.tool_receipts[returned["owner_receipt_start"]:]
                    if receipt.get("task_id") == task_id]
        targets = set(returned["target_files"])
        evidence = HostCompletionEvidence.collect(process, receipts=receipts,
                                                   required_test_ids=returned["required_test_ids"])
        changed = any(receipt.get("receipt_id") in evidence.action_receipt_ids
                      and receipt.get("effect") == "workspace_write"
                      and targets.intersection(receipt.get("files") or [])
                      for receipt in receipts)
        with reasons.scope("returned_assignment"):
            if not changed:
                reasons.append("The supervisor has no committed workspace effect in the returned target files.",
                               code="ASSIGNMENT_HANDOFF_DELIVERY_PENDING")
            for failure in evidence.test_failures:
                reasons.append("Returned assignment requires a current passing test: " + failure,
                               code="ASSIGNMENT_HANDOFF_DELIVERY_PENDING")
            cls._evaluate_required_deliverables(process, returned, reasons)
            cls._verify_required_tool_calls(process, reasons, requirements=returned["required_tool_calls"],
                                            receipts=receipts)

    @staticmethod
    def _missing_required_deliverables(process, contract: dict) -> list[str]:
        workspace_text = str(
            getattr(process, "workspace_root", "")
            or getattr(process, "worktree_path", "")
        )
        if not workspace_text:
            return [
                str(item.get("path") or item.get("description") or "<unknown>")
                for item in list(contract.get("deliverables") or [])
                if item.get("required", True) and item.get("kind") == "workspace_file"
            ]
        workspace = Path(workspace_text).resolve()
        missing = []
        for raw in list(contract.get("deliverables") or []):
            item = dict(raw or {})
            if not item.get("required", True) or item.get("kind") != "workspace_file":
                continue
            path = str(item.get("path") or "")
            candidate = (workspace / path).resolve(strict=False)
            try:
                candidate.relative_to(workspace)
            except ValueError:
                missing.append(path or "<invalid-path>")
                continue
            if not candidate.is_file():
                missing.append(path)
        return missing

    @classmethod
    def _evaluate_required_deliverables(
        cls, process, contract: dict, reasons: list[str],
    ) -> None:
        for path in cls._missing_required_deliverables(process, contract):
            reasons.append(
                "[GITGO-E6102 REQUIRED_ARTIFACT_MISSING] "
                f"required workspace artifact is missing: {path}"
            )

    @classmethod
    def evaluate_supervisor_failure(cls, process, response: str) -> HostEvaluation:
        """Validate a truthful terminal A report for failed delegated work.

        Failure is not successful completion, but it still needs a bounded
        protocol exit. The Host derives failure from child lifecycle and review
        facts so a model cannot merely claim failure to bypass delivery gates.
        """
        from .completion_gates import CompletionReasons
        reasons = CompletionReasons(default_code="FAILURE_EVIDENCE_INSUFFICIENT")
        if not response.strip():
            reasons.append("failed supervision requires a non-empty final report")
        manager = getattr(process, "_manager", None)
        if getattr(process, "coordination_snapshot", None):
            _child_ids, contracts, reviews = process.coordination_snapshot()
        else:
            contracts = dict(getattr(process, "delegated_contracts", {}) or {})
            reviews = dict(getattr(process, "child_reviews", {}) or {})
        required = [
            (child_id, contract) for child_id, contract in contracts.items()
            if contract.get("required_for_parent_completion", True)
            and not contract.get("superseded_by")
            and not contract.get("returned_assignment")
        ]
        from backend.core.loop.task_contract import get_task_contract
        root_contract = get_task_contract(process)
        failed_attempts = [
            dict(item) for item in list(root_contract.get("delegation_attempts") or [])
            if item.get("required_for_parent_completion", True)
            and item.get("state") == "admission_failed"
        ]
        missing_deliverables = cls._missing_required_deliverables(
            process, root_contract,
        )
        contract_requires_delegation = int(
            root_contract.get("minimum_delegated_outcomes", 0) or 0
        ) > 0
        if not required and not failed_attempts and not missing_deliverables:
            reasons.append(
                "[GITGO-E6104 FAILURE_EVIDENCE_INSUFFICIENT] "
                "no failed admission, required artifact, or delegated outcome "
                "can substantiate failure"
            )
        failure_observed = False
        active = {
            "running", "waiting", "cancelling", "awaiting_user",
            "resume_available", "recovery_review_required", "recovering",
        }
        for child_id, _contract in required:
            child = manager.get(child_id) if manager else None
            if child is None:
                reasons.append(f"required delegated agent is missing: {child_id}")
                continue
            status = child.status.value
            if status in active:
                reasons.append(f"required delegated agent is unresolved: {child_id}")
                continue
            review = reviews.get(child_id, {})
            verdict = str(review.get("verdict") or "")
            if verdict not in {"approved", "changes_required"} or not review.get("summary"):
                reasons.append(
                    f"required delegated outcome lacks structured review: {child_id}"
                )
                continue
            worktree = dict(getattr(child, "worktree", {}) or {})
            delivery_failed = (
                status != "completed"
                or verdict == "changes_required"
                or (
                    worktree.get("isolated")
                    and worktree.get("own_commit")
                    and not worktree.get("promoted")
                )
            )
            if delivery_failed:
                failure_observed = True
                if status != "completed" and verdict != "changes_required":
                    reasons.append(
                        "failed delegated outcome must be reviewed as "
                        f"changes_required: {child_id}"
                    )
        if failed_attempts:
            last_error = dict(failed_attempts[-1].get("error_info") or {})
            recoverable = bool(last_error.get("retryable", False))
            prescribed = list(last_error.get("next_actions") or [])
            if recoverable and prescribed and len(failed_attempts) < 2:
                reasons.append(
                    "recoverable delegation admission error still has an untried "
                    "Host-prescribed next action"
                )
            else:
                failure_observed = True
        if missing_deliverables:
            failure_observed = True
        if contract_requires_delegation and not required and not failed_attempts:
            reasons.append(
                "[GITGO-E6101 REQUIRED_DELEGATION_UNSATISFIED] "
                "required delegation was never admitted or recorded as failed"
            )
        if required and not failure_observed:
            reasons.append("Host facts do not contain a failed delegated delivery")
        return HostEvaluation(not reasons, tuple(reasons), tuple(reasons.gates))

    @staticmethod
    def _verify_receipt_references(process, claim: CompletionClaim, reasons: list[str]) -> None:
        known: dict[str, dict] = {}
        pending = _current_task_receipts(process)
        while pending:
            receipt = pending.pop()
            if not isinstance(receipt, dict):
                continue
            receipt_id = str(receipt.get("receipt_id", ""))
            if receipt_id:
                known[receipt_id] = receipt
            # Composite component receipts are generated by the Host pipeline
            # and nested under the committed parent receipt.  They are valid
            # provenance references even though only the parent is appended to
            # process.tool_receipts as the model-visible operation.
            children = receipt.get("child_receipts", [])
            if isinstance(children, list):
                pending.extend(children)
        for evidence in claim.verification:
            kind = str(evidence.get("kind") or "").strip().casefold()
            receipt_id = str(evidence.get("receipt_id", ""))
            if receipt_id and receipt_id not in known:
                reasons.append(f"unknown tool receipt referenced: {receipt_id}")
                continue
            if kind not in {"dynamic_definition", "component_step", "test"}:
                continue
            if not receipt_id:
                if kind == "test":
                    reasons.append("Test verification needs a current passing run_test receipt. "
                                   "Supply the matching test_id in verification. If no current "
                                   "receipt exists, first run the intended test with run_test.")
                else:
                    reasons.append(f"{kind} verification requires a concrete Host receipt_id")
                continue
            receipt = known[receipt_id]
            if receipt.get("succeeded") is not True or receipt.get("committed") is not True:
                reasons.append(f"{kind} verification cites an unsuccessful receipt")
                continue
            if kind == "dynamic_definition":
                expected_name = str(evidence.get("name") or "")
                if receipt.get("tool_name") != "define_tool":
                    reasons.append("dynamic_definition must cite a define_tool receipt")
                elif expected_name and str(receipt.get("dynamic_tool_name") or "") != expected_name:
                    reasons.append("dynamic_definition receipt names a different tool")
                expected_digest = str(evidence.get("digest") or "")
                if expected_digest and str(receipt.get("definition_digest") or "") != expected_digest:
                    reasons.append("dynamic_definition receipt digest does not match")
            elif kind == "component_step":
                expected_tool = str(evidence.get("tool") or "")
                expected_step = str(evidence.get("step_id") or "")
                if not receipt.get("composite_tool") or not receipt.get("composite_step"):
                    reasons.append("component_step must cite a nested composite receipt")
                elif expected_tool and str(receipt.get("tool_name") or "") != expected_tool:
                    reasons.append("component_step receipt names a different base tool")
                elif expected_step and str(receipt.get("composite_step") or "") != expected_step:
                    reasons.append("component_step receipt names a different step")
            elif kind == "test":
                expected_id = str(evidence.get("test_id") or "")
                if receipt.get("tool_name") != "run_test":
                    reasons.append("test verification must cite a run_test receipt")
                elif receipt.get("test_passed") is not True:
                    reasons.append("test verification cites a non-passing run_test receipt")
                elif expected_id and str(receipt.get("test_id") or "") != expected_id:
                    reasons.append("test receipt id does not match verification")
                else:
                    from .validation_evidence import test_receipt_assessment
                    assessment = test_receipt_assessment(process, receipt)
                    if assessment["state"] != "current":
                        reasons.append("test verification needs recheck: " + assessment["reason"])

    @staticmethod
    def _verify_required_tool_calls(process, reasons: list[str], *, requirements=None, receipts=None) -> None:
        """Enforce LLM-compiled task requirements with Host receipt counts."""
        from backend.core.loop.task_contract import get_task_contract

        if requirements is None:
            requirements = get_task_contract(process).get("required_tool_calls") or []
        if not requirements:
            return
        top_level = _current_task_receipts(process) if receipts is None else receipts
        for raw in requirements:
            requirement = dict(raw or {})
            name = str(requirement.get("tool_name") or "")
            candidates = list(top_level)
            if requirement.get("include_composite_steps"):
                pending = list(top_level)
                while pending:
                    current = pending.pop()
                    children = current.get("child_receipts", [])
                    if isinstance(children, list):
                        nested = [item for item in children if isinstance(item, dict)]
                        candidates.extend(nested)
                        pending.extend(nested)
            count = sum(
                1 for item in candidates
                if str(item.get("tool_name") or "") == name
                and _successful_tool_observation(item)
            )
            minimum = int(requirement.get("min_calls", 1) or 0)
            maximum = requirement.get("max_calls")
            if count < minimum:
                reasons.append(
                    f"required tool {name} has {count} confirmed successful "
                    f"call(s); minimum is {minimum}"
                )
            if maximum is not None and count > int(maximum):
                reasons.append(
                    f"required tool {name} has {count} confirmed successful "
                    f"call(s); maximum is {int(maximum)}"
                )



def _successful_tool_observation(receipt: dict) -> bool:
    """Call-count evidence is distinct from a formal mutation requirement.

    Only trusted producer facts admit a non-writing native command. A staged,
    stale, failed or unpublished result must not satisfy a required call.
    Actual action/artifact gates still require their own committed effects.
    """
    if receipt.get("succeeded") is not True:
        return False
    if receipt.get("committed") is True:
        return True
    return (receipt.get("file_service_result") is True
        and receipt.get("producer_completed") is True
        and type(receipt.get("producer_exit_code")) is int
        and receipt["producer_exit_code"] == 0
        and receipt.get("input_applicability") == "current"
        and receipt.get("output_publication") == "not_required")


def _current_task_receipts(process) -> list[dict]:
    """Return current-task receipts while retaining pre-migration compatibility.

    New receipts carry task_id.  A receipt explicitly bound to another task is
    never completion evidence for the active task.  Legacy receipts without a
    task_id remain readable so an in-flight process created before this schema
    addition can still finish instead of being stranded during an upgrade.
    """
    active = str(
        getattr(process, "active_task_id", "")
        or getattr(process, "process_id", "")
    )
    return [
        item for item in (getattr(process, "tool_receipts", []) or [])
        if isinstance(item, dict)
        and (not item.get("task_id") or str(item.get("task_id")) == active)
    ]


def bind_verification_receipts(process, verification) -> tuple[dict, ...]:
    """Bind unambiguous test selectors to existing current receipts.

    This is provenance lookup, not interpretation of the model's prose. An
    explicit receipt is never replaced. Ambiguous, failed, stale and foreign
    facts stay unbound and are rejected by the normal delivery evaluator.
    The evaluator rechecks the bound receipt after any subsequent mutation.
    """
    from .validation_evidence import test_receipt_assessment
    active = process.active_task_id or process.process_id
    latest = {}
    def visit(receipts):
        for receipt in receipts:
            if not isinstance(receipt, dict) or receipt.get('task_id') not in (None, '', active):
                continue
            if receipt.get('tool_name') == 'run_test' and receipt.get('test_id'):
                latest[str(receipt['test_id'])] = receipt
            visit(receipt.get('child_receipts') or [])
    visit(_current_task_receipts(process))
    bound = []
    for item in verification:
        evidence = dict(item)
        if str(evidence.get('kind', '')).strip().casefold() == 'test' and not evidence.get('receipt_id'):
            selected = str(evidence.get('test_id') or '')
            candidates = ([latest[selected]] if selected in latest else []) if selected else list(latest.values())
            # Do not make a multi-test claim appear proven by picking its sole
            # green test. Ambiguity is decided before testing candidate status.
            if len(candidates) == 1:
                receipt = candidates[0]
                if (receipt.get('receipt_id') and receipt.get('succeeded') is True
                        and receipt.get('committed') is True and receipt.get('test_passed') is True
                        and test_receipt_assessment(process, receipt)['state'] == 'current'):
                    evidence.update(receipt_id=receipt['receipt_id'], test_id=receipt['test_id'])
        bound.append(evidence)
    return tuple(bound)


COMPLETE_TASK_PARAMETERS = {
    "type": "object",
    "properties": {
        "result": {"type": "string", "maxLength": 2400, "description": load_prompt('tools/completion_result')},
        "verification": {
            "type": "array",
            "items": {"type": "object"},
            "description": "Verification records. For test evidence supply kind=test and test_id; Runtime binds the current passing receipt. A sole unambiguous test may omit test_id. Explicit receipt_id values remain exact constraints; missing, failed, stale or ambiguous evidence cannot pass.",
        },
        "files": {"type": "array", "items": {"type": "string"}},
        "diff_summary": {"type": "string"},
        "manual_evidence": {"type": "string"},
        "answer_updates": {"type": "array", "maxItems": 16, "items": {"type": "object"}},
    },
    "required": ["result", "verification"],
}
