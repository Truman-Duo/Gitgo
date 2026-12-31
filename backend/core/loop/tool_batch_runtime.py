"""Ordered tool batches, exact permission suspension and continuation.

All live/resumed calls share the normal ToolExecution/ToolPipeline. This
controller owns no grants and cannot weaken the policy boundary.
"""
from __future__ import annotations
import json
import time
from dataclasses import dataclass
from .loop_bookkeeping import _latest_error_code
from .lifecycle import transition
from .models import ProcessStatus
from .outcome import OutcomeStatus
from .runtime_outcomes import _make_result
from .tool_execution import ToolExecution
from .tool_summary import compact_tool_summary, tool_argument_preview
from .tool_display import display_preview, tool_display_sections
from .tool_result_support import (
    _host_tool_error_result, _extract_referenced_files, _extract_error_code,
    _apply_host_task_transitions, search_change_evidence,
)

@dataclass(frozen=True)
class LiveBatchResult:
    result: dict | None = None
    retry: bool = False
    results: list | None = None
    task_kind_changed: bool = False


class ToolBatchRuntime:
    def __init__(self, process, session, get_tools, loop_guard, ctx, workspace_path, turn_wall_started, emit):
        self.process, self.session, self.get_tools = process, session, get_tools
        self.loop_guard, self.ctx = loop_guard, ctx
        self.workspace_path, self.turn_wall_started, self.emit = workspace_path, turn_wall_started, emit
        self.check_alignment = None
        # Inspect the journal once per turn. Only a failed policy proposal
        # requires further lookups before a batch can proceed.
        from .task_execution_policy import needs_policy_repair
        self._policy_repair = needs_policy_repair(process)

    def prepare_observation_group(self, group, execution_id):
        from .tool_context import required_tool_context
        calls = [item[1] for item in group]
        tools = {item[2].name: item[2] for item in group if item[2] is not None}
        if not required_tool_context(self.process, calls, tools):
            return None
        from .tool_pipeline import ToolResult
        self.ctx.artifacts['alignment_boundary_pause'] = {'context_refinement': True}
        # No member has started; suspend from the first original group index.
        return ToolResult(tool_name=calls[0]['name'], execution_id=execution_id,
                          call_index=group[0][0], suspended=True)

    def review_call(self, call, tool, execution_id, call_index):
        """Reassess changed serial boundaries without asking the main model to replay.

        The existing coordinator owns reuse, budget, cancellation and decisions.
        A result stops the untouched suffix; no certificate or grant is minted
        here, and Pipeline still checks the exact subject immediately before use.
        """
        if self.ctx.is_cancelled() or self.process.cancel_requested:
            return None
        from .tool_boundary_preview import preview_tool_boundaries
        from .tool_pipeline import ToolResult
        from .tool_context import required_tool_context
        if required_tool_context(self.process, [call], {tool.name: tool}):
            self.ctx.artifacts['alignment_boundary_pause'] = {'context_refinement': True}
            return ToolResult(tool_name=tool.name, execution_id=execution_id, call_index=call_index, suspended=True)
        if self.check_alignment is None:
            return None
        boundary = preview_tool_boundaries([call], {tool.name: tool}, self.process)
        if not boundary.contracts and not boundary.effectful:
            return None
        outcome = self.check_alignment(trigger='contract' if any(c.get('kind') != 'business_readiness' for c in boundary.contracts) else 'execution',
            proposed_contracts=boundary.contracts or None, observation_only=False)
        if outcome is None:
            return None
        self.ctx.artifacts['alignment_boundary_pause'] = outcome
        return ToolResult(tool_name=tool.name, execution_id=execution_id, call_index=call_index, suspended=True)

    def finish_alignment_boundary(self, calls, index, execution_id, outcome, *, denied_index=None):
        """Keep the already committed prefix; park only a real pending decision."""
        from .loop_bookkeeping import _inc_nudge_counter, _get_nudge_count
        from copy import deepcopy
        if outcome.get('context_refinement'):
            from .tool_context import required_tool_context, provide_tool_context
            remaining = calls[index:]
            return provide_tool_context(self.process, remaining,
                required_tool_context(self.process, remaining, self.tools_dict), self.emit)
        decision = self.process.pending_decision
        if outcome.get('status') == 'awaiting_user' and isinstance(decision, dict):
            self.process.pending_tool_batch = {'execution_id': execution_id,
                'tool_calls': deepcopy(calls[index:]), 'permission_call_index': 0,
                'decision_id': decision['decision_id'], 'semantic_boundary': True}
            if denied_index is not None:
                # Preserve an already received denial beyond this semantic
                # pause. The new answer cannot turn it into authorization.
                self.process.pending_tool_batch['prior_permission_denial'] = denied_index - index
            store = getattr(getattr(self.process, '_manager', None), 'session_store', None)
            if store is None:
                raise ValueError('ALIGNMENT_CONTINUATION_STORE_REQUIRED')
            store.save_process_checkpoint(self.process)
            return outcome
        # A rejection, exhausted budget or cancellation never replays effects.
        # Pair every unstarted provider call before adding repair guidance.
        from .review_feedback import review_feedback
        _message, feedback = review_feedback(outcome, 'ALIGNMENT_BOUNDARY_REVIEWED')
        failure = feedback.get('failure') or {}
        errors = [_host_tool_error_result(tool_name=call['name'], execution_id=execution_id,
            call_index=position, error_name='TOOL_NOT_STARTED',
            details={**feedback, 'reason': feedback['review_state']},
            next_actions=[{'action': failure.get('recovery_class') or 'reconcile_current_requirements'}])
            for position, call in enumerate(calls) if position >= index]
        self.commit_results(calls, errors, rolled_back=False)
        if 'alignment_repair' not in outcome:
            return outcome
        _inc_nudge_counter(self.process, 'alignment_boundary_repair')
        if _get_nudge_count(self.process, 'alignment_boundary_repair') >= 3:
            transition(self.process, ProcessStatus.FAILED)
            return _make_result(self.process, self.session, '需求边界仍未满足，后续操作没有执行。',
                error_code='ALIGNMENT_BOUNDARY_REJECTED', error_message=outcome['alignment_repair'][:600],
                outcome_status=OutcomeStatus.FAILED)
        self.session.append_user('[HOST REQUIREMENT CHECK] ' + outcome['alignment_repair'],
            message_type='host_alignment_repair')
        return outcome

    @property
    def tools_dict(self):
        # Contracts/leases can rebuild the surface within this same turn.
        # Every live or resumed segment must use the current mounted catalog.
        return self.get_tools()

    def _record_tool_approval(self, result, call, decision_id, mode, expected_action):
        from .permission_broker import arguments_digest

        answer = request = None
        for event in reversed(self.session.host_ledger):
            if (event.get("decision_id") != decision_id or event.get("kind") != "permission"
                    or event.get("process_id") != self.process.process_id
                    or event.get("task_id") != self.process.active_task_id):
                continue
            if event.get("event") == "user_decision_received" and answer is None:
                answer = event
            elif event.get("event") == "user_decision_requested":
                request = event.get("permission_request") or {}
                break
        if not request or not answer:
            return
        action = answer.get("selected_action")
        if (action != expected_action or action not in {"allow_once", "allow_task", "deny"}
                or request.get("tool_name") != result.tool_name
                or (action != "deny" and not answer.get("approval_grant_id"))):
            return
        args = {key: value for key, value in (call.get("args") or {}).items() if not str(key).startswith("_")}
        if request.get("arguments_digest") != arguments_digest(args):
            return
        facts = {"decision_id": decision_id, "user_action": action,
                 "tool_call_id": str(call.get("id") or ""), "task_id": self.process.active_task_id}
        if mode in {"auto", "manual"}:
            result.receipt["tool_approval"] = {**facts, "mode": mode}
        if (action == "deny" or result.receipt.get("error_code") != "TASK_EXECUTION_POLICY_DENIED"
                or result.receipt.get("execution_state") != "not_started"):
            return
        facts = {**facts, "execution_state": "not_started",
                 "policy_revision": result.diagnostics.get("details", {}).get("rule_revision")}
        result.receipt["approval_before_policy_denial"] = facts
        result.diagnostics["details"]["approval_before_policy_denial"] = facts
        payload = json.loads(result.formatted)
        payload["message"] = ("The user approved this queued invocation. The current task execution policy "
                              "then denied it before it started. Do not retry this operation, ask again or "
                              "use another tool for the same effect. Continue permitted work on a different target "
                              "if requested. Report that the approved operation did not run. "
                              "Removing a rule leaves the remaining policy in control.")
        result.error = payload["message"]
        payload["error_info"]["message"] = payload["message"]
        payload["error_info"]["details"] = result.diagnostics["details"]
        payload["error_info"]["next_actions"] = [{
            "action": "continue_requested_alternative",
            "effect": ("If the user specified an independent fallback, perform it now under its own checks "
                       "before replying. Otherwise stop and report the block. "
                       "用户已指定可独立执行的备用操作时，先按其权限实际执行，再答复。不要改动规则。"),
        }]
        result.diagnostics["error_info"] = payload["error_info"]
        result.formatted = json.dumps(payload, ensure_ascii=False, indent=2)

    def _tool_started(self, call):
        self.emit({"event": "tool_progress", "status": "running",
                   "tool_call_id": str(call.get("id") or ""), "tool_name": str(call.get("name") or "")})

    def commit_results(self, tool_calls: list[dict], results: list, *, rolled_back: bool, permission_resume=None):
        """One provider-continuity and audit path for live and resumed calls."""
        results.sort(key=lambda item: int(item.call_index))
        # A provider may issue several independent calls to the same tool in
        # one response (for example, three different files).  A shared Host
        # precondition can make all of them fail identically, but that is one
        # failed strategy turn, not three retry attempts.  Count each
        # (tool,error) at most once per batch so parallel work cannot trip the
        # cross-turn storm guard immediately.  Different arguments are
        # different recovery strategies and must remain independently visible.
        recorded_storm_errors: set[tuple[str, str, str]] = set()
        for r in results:
            tool_call = tool_calls[r.call_index]
            if (r.is_error or rolled_back) and tool_call["name"] == "task_mechanism":
                from .tool_context import is_policy_proposal
                if is_policy_proposal(tool_call):
                    from .task_execution_policy import mark_proposal_incomplete
                    self._policy_repair = mark_proposal_incomplete(self.process, r.execution_id, r.call_index)
            decision_id = tool_call.get("_host_approval_id")
            if decision_id:
                from .permission_broker import retire_unspent_approval
                retire_unspent_approval(self.process, r.execution_id, decision_id)
                self._record_tool_approval(r, tool_call, decision_id,
                    tool_call.get("_host_approval_mode"), tool_call.get("_host_approval_action"))
            elif permission_resume and tool_call is permission_resume[0]:
                self._record_tool_approval(r, tool_call, *permission_resume[1:])
            change = search_change_evidence(r, tool_call.get("args"))
            if change:
                r.receipt["web_search_change"] = change
            ref_files = _extract_referenced_files(
                r.tool_name, r.data if r.data else {},
            )
            self.session.append_tool_result(
                r.formatted,
                tool_name=r.tool_name,
                tool_call_id=str(tool_call.get("id", "")),
                is_error=r.is_error,
                data=r.data,
                receipt=r.receipt,
                referenced_files=ref_files,
            )
            if (r.tool_name == 'capability_status' and not r.is_error and not r.truncated
                    and (r.data or {}).get('definition')):
                from .tool_discovery import mark_discovery_result
                mark_discovery_result(self.process, self.session.messages[-1], self.get_tools())
            self.process.tool_receipts.append(dict(r.receipt or {}))
            from .task_maintenance import observe_result
            observe_result(self.process, r)
            search_fallback = (r.data or {}).get("provider_fallback") if r.tool_name == "web_search" else None
            if search_fallback:
                self.emit({"event": "provider_capability_fallback",
                                   "capability": "hosted_web_search", **dict(search_fallback)})
            self.emit({
                "event": "tool_result",
                "tool_name": r.tool_name,
                "tool_call_id": str(tool_call.get("id", "")),
                "argument_preview": tool_argument_preview(tool_call.get("args", {}), r.tool_name),
                "is_error": r.is_error,
                "error": r.error,
                "duration_ms": r.duration_ms,
                "result_preview": str(r.formatted)[:2000],
                "display_preview": display_preview(tool_display_sections(r.tool_name, tool_call.get("args"), r.data)),
                "compact_summary": compact_tool_summary(
                    r.tool_name, r.data, is_error=r.is_error,
                    error=str(r.error or ""),
                ),
                "diff": str((r.data or {}).get("diff") or "")[:100000],
                "receipt": dict(r.receipt or {}),
                "diagnostics": dict(r.diagnostics or {}),
                "tool_result": dict(r.spill or {}),
                "rolled_back": rolled_back,
            }, detail={
                "arguments": tool_call.get("args", {}),
                "tool_name": r.tool_name,
                "formatted_result": r.formatted,
                "data": r.data,
                "receipt": dict(r.receipt or {}),
                "diagnostics": dict(r.diagnostics or {}),
            })
            tool = self.tools_dict.get(r.tool_name)
            effect = getattr(getattr(tool, "effect", "read"), "value", "read")
            self.loop_guard.record_tool_result(
                r.tool_name, tool_call.get("args", {}), r.is_error,
                effect=effect,
            )
            from backend.core.loop.operation_policy import is_task_action
            if not r.is_error and is_task_action(r.tool_name, effect):
                self.process.successful_actions += 1
                if (self.process.parent_id and not getattr(self.process, "_manager", None).has_continuation(self.process.process_id)):
                    try:
                        from backend.core.loop.coordination import observe_interface_changes
                        manager = getattr(self.process, "_manager", None)
                        if manager is not None:
                            observed = observe_interface_changes(
                                manager, self.process, self.workspace_path,
                                summary=(
                                    f"Host observed declared interface changes after "
                                    f"{r.tool_name}."
                                ),
                            )
                            for coordination_event in observed.get("events", []):
                                self.emit({
                                    "event": "coordination_event",
                                    **coordination_event,
                                }, detail=coordination_event)
                    except (OSError, ValueError) as exc:
                        self.emit({
                            "event": "coordination_observation_failed",
                            "tool_name": r.tool_name,
                            "error": str(exc),
                        })
            if r.is_error:
                error_code = _extract_error_code(r)
                error_key = self.loop_guard.storm_key(
                    r.tool_name, error_code, tool_call.get("args", {}),
                )
                if error_key not in recorded_storm_errors:
                    self.loop_guard.record_tool_error(
                        r.tool_name, error_code, tool_call.get("args", {}),
                    )
                    recorded_storm_errors.add(error_key)

        self.ctx.artifacts["engineering_workflow"].invoke({"operation": "status"})


    def missing_permission(self, calls: list[dict], execution_id: str=''):
        """Return the first sensitive call that still lacks an exact grant."""
        from backend.core.loop.operation_policy import decide_tool_operation
        from backend.core.loop.permission_broker import needs_permission_card
        for call_index, call in enumerate(calls):
            tool = self.tools_dict.get(str(call.get("name") or ""))
            if tool is None:
                continue
            from .task_maintenance import guard
            from .operation_policy import is_effectful_mutation
            if is_effectful_mutation(tool.effect) and guard(self.process, tool.name):
                continue  # Pipeline reports stale scope before asking for new authority.
            from .composite_runtime import call_key
            key = call_key(call, execution_id, call_index)
            public_args = {
                key: value for key, value in dict(call.get("args") or {}).items()
                if not str(key).startswith("_")
            }
            policy = decide_tool_operation(tool, public_args, process=self.process)
            if (key in self.process.runtime_preferences.get("composite_continuations", {})
                    and not policy.task_approval):
                continue  # Reuse only the existing wrapper authorization.
            if needs_permission_card(self.process, tool, public_args, policy,
                    queued_approval=(execution_id, call.get("_host_approval_id"))):
                return call_index, tool, public_args
        return None


    def suspend_for_permission(self, calls: list[dict], execution_id: str, permission_call_index: int, tool, public_args: dict, *, nested: bool=False):
        """Persist the unstarted suffix before presenting its permission card."""
        from backend.core.loop.permission_broker import automatic_permission_request
        from .mechanisms import projection
        advancement = projection(self.process)
        decision = automatic_permission_request(
            self.process, tool, public_args, self.workspace_path,
        )
        corrections = {
            "FILE_MUTATION_BUSY": "check_target_after_file_operation",
            "TOOL_NOT_STARTED": "refresh_saved_action_and_target",
            "INVALID_TOOL_ARGUMENTS": "correct_read_arguments",
            "TOOL_PERMISSION_DENIED": "continue_requested_alternative",
        }
        if decision.get("error") in corrections:
            # No verifiable request, no card. Pair only the unstarted suffix.
            # Earlier calls remain committed as recorded.
            correction = corrections[decision["error"]]
            errors = [
                _host_tool_error_result(
                    tool_name=call["name"], execution_id=execution_id, call_index=index,
                    error_name=decision["error"] if index == permission_call_index else "TOOL_NOT_STARTED",
                    details={"execution_state": "not_started", "reason": decision["message"]},
                    next_actions=[{"action": correction}],
                )
                for index, call in enumerate(calls)
            ]
            self.commit_results(calls, errors, rolled_back=False)
            return None
        self.process.pending_tool_batch = {
            "execution_id": execution_id,
            "tool_calls": [dict(item) for item in calls],
            "permission_call_index": int(permission_call_index),
            "decision_id": decision.get("decision_id", ""),
            "created_at": time.time(),
            "nested_permission": nested,
            "approval_advancement": advancement.get("mode") if advancement.get("phase") == "effective" else None,
        }
        transition(self.process, ProcessStatus.AWAITING_USER)
        self.emit({
            "event": "decision_required",
            "decision": decision,
        }, detail={"suspended_tool_calls": calls})
        from backend.core.loop.decision_support import format_decision_request
        result = _make_result(
            self.process, self.session, format_decision_request(decision),
            duration_ms=(time.time() - self.turn_wall_started) * 1000,
            outcome_status=OutcomeStatus.AWAITING_USER,
        )
        self.process.result = result
        return result


    def pause_nested_results(self, calls, results, execution_id, *, denied_index=None):
        suspended = next((r for r in results if r.suspended), None)
        if suspended is None:
            return None
        index = int(suspended.call_index)
        prefix = [r for r in results if int(r.call_index) < index]
        self.commit_results(calls, prefix, rolled_back=False)
        alignment_pause = self.ctx.artifacts.pop('alignment_boundary_pause', None)
        if alignment_pause is not None:
            _apply_host_task_transitions(self.process, prefix)
            return self.finish_alignment_boundary(calls, index, execution_id, alignment_pause,
                                                   denied_index=denied_index)
        mechanism_pause = self.ctx.artifacts.pop("mechanism_pause", None)
        if mechanism_pause is not None:
            decision = self.process.pending_decision
            if decision is None or decision["decision_id"] != mechanism_pause["decision_id"]:
                raise ValueError("MECHANISM_CHECKPOINT_QUESTION_CHANGED")
            self.process.pending_tool_batch = {"execution_id": execution_id, "tool_calls": calls[index:],
                "permission_call_index": 0, "decision_id": decision["decision_id"], "harness_checkpoint": mechanism_pause}
            transition(self.process, ProcessStatus.AWAITING_USER)
            store = getattr(getattr(self.process, "_manager", None), "session_store", None)
            if store is None:
                raise ValueError("MECHANISM_CHECKPOINT_STORE_REQUIRED")
            store.save_process_checkpoint(self.process)
            self.emit({"event": "decision_required", "decision": dict(decision)})
            from .decision_support import format_decision_request
            result = _make_result(self.process, self.session, format_decision_request(decision), outcome_status=OutcomeStatus.AWAITING_USER)
            self.process.result = result
            return result
        unit = self.ctx.artifacts.pop("advancement_pause", None)
        if unit is not None:
            from .mechanisms import snapshot, publish_manual_decision
            from .mechanism_lifecycle import fence
            with fence(self.process):
                current = snapshot(self.process)
                unit["revision"] = current["revision"]
                decision = publish_manual_decision(self.process, unit)
                if self.process.parent_id:
                    # A child must re-enter its worktree/access/resource
                    # lifecycle. The root chat runner is not that boundary.
                    self.process.runtime_preferences["mechanism_resume_blocked"] = "CHILD_CONTINUATION_UNAVAILABLE"
                self.process.pending_tool_batch = {
                    "execution_id": execution_id, "tool_calls": calls[index:],
                    "permission_call_index": 0, "decision_id": decision["decision_id"],
                    "manual_unit": unit,
                    "nested_permission": bool(self.process.runtime_preferences.get("composite_continuations")),
                }
                transition(self.process, ProcessStatus.AWAITING_USER)
                manager = getattr(self.process, "_manager", None)
                store = getattr(manager, "session_store", None)
                if store is None:
                    raise ValueError("MANUAL_UNIT_CHECKPOINT_UNAVAILABLE")
                store.save_process_checkpoint(self.process)
            self.emit({"event": "decision_required", "decision": decision})
            from .decision_support import format_decision_request
            result = _make_result(self.process, self.session, format_decision_request(decision),
                                  outcome_status=OutcomeStatus.AWAITING_USER)
            self.process.result = result
            return result
        permission = self.ctx.artifacts.pop("nested_permission")
        pause = self.suspend_for_permission(calls[index:], execution_id, 0,
            permission["tool"], permission["arguments"], nested=True)
        # A busy read has already supplied feedback for the pending suffix.
        return pause if pause is not None else {"context_refinement": True}


    def execute_approved_segment(self, calls: list[dict], execution_id: str, *,
                                 following_calls=(), denied_index=None):
        """Execute and commit a permission-complete ordered batch segment."""
        if not calls:
            return []
        execution = ToolExecution(execution_id=execution_id, ctx=self.ctx, tool_calls=calls,
                                  before_call=self.review_call, before_group=self.prepare_observation_group,
                                  on_start=self._tool_started)
        execution.begin()
        results = execution.execute_batch(self.tools_dict)
        if not execution._rolled_back:
            execution.commit()
        paused = self.pause_nested_results(calls + list(following_calls), results, execution_id,
                                           denied_index=denied_index)
        if paused is not None:
            return paused
        returned = {int(item.call_index) for item in results}
        for index, call in enumerate(calls):
            if index not in returned:
                results.append(_host_tool_error_result(
                    tool_name=str(call.get("name") or "unknown"),
                    execution_id=execution_id,
                    call_index=index,
                    error_name="TOOL_NOT_STARTED",
                    details={"execution_state": "not_started"},
                    next_actions=[{"action": "inspect_then_retry"}],
                ))
        self.commit_results(calls, results, rolled_back=bool(execution._rolled_back))
        if not execution._rolled_back:
            _apply_host_task_transitions(self.process, results)
        return results


    def _reject_unresolved_proposal(self, calls, execution_id, *, checkpoint=None):
        """A proposal needs a user decision before any sibling may start.

        Reject both orders before permission preflight, grouping or partial
        execution. Never replay siblings after the user responds. Older hosts
        may also have persisted such a batch at a permission or manual pause.
        """
        from .tool_context import POLICY_PROPOSAL_RETRY, mixed_policy_proposal
        from .task_execution_policy import misplaced_read_rule, matches, mark_proposal_incomplete
        correction = "propose_execution_policy"
        misplaced = [(index, item) for index, call in enumerate(calls) if (item := misplaced_read_rule(call))]
        if misplaced:
            # Never turn a rule into a read by stripping unknown arguments.
            # A repeated action already enforced by the current rule needs
            # argument correction only, not another rule confirmation.
            reason = "execution_policy_fields_on_read"
            correction = "correct_read_arguments"
            instruction = ("No operation started. The requested action already applies. "
                           "Remove action from the tool arguments. Only read if the user also requested work.")
            for index, (name, args, action) in misplaced:
                if action is None or action not in matches(self.process, name, args)[1]:
                    correction = "propose_execution_policy"
                    self._policy_repair = mark_proposal_incomplete(self.process, execution_id, index)
                    instruction = ("No read started. No rule changed. Read arguments cannot set a rule. "
                                   "The main task must submit task_mechanism(operation=propose_execution_policy) "
                                   "alone and wait for the user's decision before work.")
                    break
                if len(calls) == 1 and calls[0]["name"] == "read_file" and action == "ask":
                    instruction += (" 只设置规则时到此结束。若另有明确的普通文本读取任务，"
                                    "read_file 只传 path，Gitgo 会按当前权限检查。")
        elif mixed_policy_proposal(calls):
            reason = "execution_policy_proposal_requires_separate_turn"
            instruction = POLICY_PROPOSAL_RETRY
        elif self._policy_repair:
            from .task_execution_policy import needs_policy_repair, repair_call
            self._policy_repair = needs_policy_repair(self.process)
            if not self._policy_repair or all(map(repair_call, calls)):
                return None
            reason = "execution_policy_proposal_needs_correction"
            instruction = (
                "No work started. The earlier proposal failed. Correct it with a standalone "
                "task_mechanism(operation=propose_execution_policy) and wait for the user's choice. "
                "If the scope cannot be expressed, explain the limit and leave the work on hold."
            )
        else:
            return None
        if checkpoint:
            from backend.core.mechanism_runtime.application import bound_application
            app = bound_application(self.process)
            if app is None or not checkpoint.get("unit_id"):
                raise ValueError("MECHANISM_CHECKPOINT_RESUME_UNAVAILABLE")
            app.interactions.retire_unstarted(checkpoint["unit_id"], reason)
        errors = [
            _host_tool_error_result(
                tool_name=call["name"], execution_id=execution_id, call_index=index,
                error_name="TOOL_NOT_STARTED",
                details={"execution_state": "not_started", "reason": reason},
                next_actions=[{
                    "action": correction,
                    "effect": instruction,
                }],
            )
            for index, call in enumerate(calls)
        ]
        self.commit_results(calls, errors, rolled_back=False)
        return errors

    def execute_resumed_batch(self, batch: dict):
        calls = [dict(item) for item in list(batch.get("tool_calls") or [])]
        execution_id = str(batch.get("execution_id") or "permission-resume")
        from .feedback_identity import bind_calls
        calls = bind_calls(self.process, calls, execution_id, resumed=True)
        from .permission_broker import bind_resumed_approval
        bind_resumed_approval(self.process, batch, calls)
        if self._reject_unresolved_proposal(
            calls, execution_id, checkpoint=batch.get("harness_checkpoint")
        ) is not None:
            return None
        action = str(batch.get("decision_action") or "")
        prior_denial = batch.get('prior_permission_denial')
        if prior_denial is not None:
            batch = {**batch, 'permission_call_index': int(prior_denial)}
            action = 'deny'
        if action in {"allow_once", "allow_task"} and not batch.get("nested_permission"):
            index = batch.get("permission_call_index")
            if (type(index) is int and 0 <= index < len(calls) and batch.get("decision_id")
                    and calls[index].get("_host_approval_id") == batch["decision_id"]):
                calls[index]["_host_approval_mode"] = batch.get("approval_advancement")
                calls[index]["_host_approval_action"] = action
        checkpoint = batch.get('harness_checkpoint')
        if checkpoint:
            from backend.core.mechanism_runtime.application import bound_application
            from .mechanisms import unit_identity
            from .tool_pipeline import ToolResult
            app = bound_application(self.process)
            if app is None or not checkpoint.get('unit_id') or not calls:
                raise ValueError('MECHANISM_CHECKPOINT_RESUME_UNAVAILABLE')
            unit = checkpoint['unit_id']
            # A canonical prediction/control reply is consumed independently
            # of subsequent permission/lease checks. It grants no authority.
            pause = app.interactions.admit(unit)
            if pause:
                self.ctx.artifacts['mechanism_pause'] = pause
                return self.pause_nested_results(calls, [ToolResult(tool_name=calls[0]['name'], execution_id=execution_id,
                    call_index=0, suspended=True)], execution_id)
            tool = self.tools_dict.get(str(calls[0].get('name') or ''))
            current_unit = unit_identity(self.process, tool, calls[0].get('args') or {}, execution_id, 0,
                str(calls[0].get('id') or '')) if tool else None
            if current_unit != unit:
                app.interactions.retire_unstarted(unit, 'invocation_changed_before_resume')
                errors = [_host_tool_error_result(tool_name=str(call.get('name') or 'unknown'), execution_id=execution_id,
                    call_index=index, error_name='TOOL_NOT_STARTED',
                    details={'execution_state': 'not_started', 'checkpoint_state': 'superseded',
                        'reason': 'The pending invocation or its task/tool contract changed. Repropose it; an old prediction cannot authorize the changed call.'},
                    next_actions=[{'action': 'repropose_current_invocation'}]) for index, call in enumerate(calls)]
                self.commit_results(calls, errors, rolled_back=False)
                return None
        if action == "deny" and (not batch.get('semantic_boundary') or prior_denial is not None):
            if batch.get("nested_permission"):
                from .composite_runtime import discard
                discard(self.process, execution_id)
            denied_index = min(
                max(0, int(batch.get("permission_call_index") or 0)),
                max(0, len(calls) - 1),
            )
            prefix_result = self.execute_approved_segment(calls[:denied_index], execution_id,
                following_calls=calls[denied_index:], denied_index=denied_index)
            if isinstance(prefix_result, dict):
                return None if 'alignment_repair' in prefix_result or prefix_result.get('context_refinement') else prefix_result
            denied_call = calls[denied_index:denied_index + 1]
            if denied_call:
                denied = _host_tool_error_result(
                    tool_name=str(denied_call[0].get("name") or "unknown"),
                    execution_id=execution_id,
                    call_index=0,
                    error_name="TOOL_NOT_STARTED" if batch.get("manual_unit") else "TOOL_PERMISSION_DENIED",
                    details={"execution_state": "not_started", "user_decision": "skip" if batch.get("manual_unit") else "deny"},
                    next_actions=([{"action": "change_strategy"}] if batch.get("manual_unit") else [{
                        "action": "continue_requested_alternative",
                        "effect": "Report that the user denied this call and it did not run. "
                                  "If the user requested an independent fallback, do it under its own checks. "
                                  "用户拒绝了本次调用。请说明这项操作未执行的原因，按原要求处理独立的备选工作。",
                    }]),
                )
                deny_receipt = None
                if batch.get("decision_id") and not batch.get("manual_unit") and not batch.get("nested_permission"):
                    deny_receipt = (denied_call[0], batch["decision_id"], batch.get("approval_advancement"), "deny")
                self.commit_results(denied_call, [denied], rolled_back=False, permission_resume=deny_receipt)
            calls = calls[denied_index + 1:]
            if not calls:
                return None

        missing = self.missing_permission(calls, execution_id)
        if missing is not None:
            missing_index, tool, public_args = missing
            # Calls before the next approval boundary are already authorized;
            # commit them now, then pause before the first unapproved effect.
            prefix_result = self.execute_approved_segment(calls[:missing_index], execution_id,
                following_calls=calls[missing_index:])
            if isinstance(prefix_result, dict):
                return None if 'alignment_repair' in prefix_result or prefix_result.get('context_refinement') else prefix_result
            remaining = calls[missing_index:]
            return self.suspend_for_permission(
                remaining, execution_id, 0, tool, public_args,
            )
        segment_result = self.execute_approved_segment(calls, execution_id)
        if checkpoint and isinstance(segment_result, list) and segment_result:
            first = segment_result[0]
            if not first.suspended and (not first.allowed or (first.data or {}).get('execution_state') == 'not_started'):
                app.interactions.retire_unstarted(checkpoint['unit_id'], 'call_rejected_before_effect_admission')
        return segment_result if isinstance(segment_result, dict) and 'alignment_repair' not in segment_result and not segment_result.get('context_refinement') else None


    def execute_live_batch(self, tool_calls):
        process, session, loop_guard, ctx = self.process, self.session, self.loop_guard, self.ctx
        tools_dict, on_stream_event = self.tools_dict, self.emit
        _missing_permission, _suspend_tool_batch_for_permission = self.missing_permission, self.suspend_for_permission
        _pause_nested_results, _commit_tool_results = self.pause_nested_results, self.commit_results
        # Storm handling remains a loop concern.  Tool governance itself is
        # owned by ToolPipeline so expanded composite steps use the exact
        # same path and wrapper/component checks are never duplicated.
        import uuid
        execution_id = str(uuid.uuid4())
        from .feedback_identity import bind_calls
        tool_calls = bind_calls(process, tool_calls, execution_id)
        # A provider cannot carry forward an approval from a previous batch.
        tool_calls = [{k: v for k, v in call.items() if k not in {"_host_approval_id", "_host_approval_mode", "_host_approval_action"}} for call in tool_calls]
        rejected = self._reject_unresolved_proposal(tool_calls, execution_id)
        if rejected is not None:
            return LiveBatchResult(results=rejected)
        missing_approval = _missing_permission(tool_calls, execution_id)
        if missing_approval is not None:
            permission_call_index, pending_tool, public_args = missing_approval
            pause = _suspend_tool_batch_for_permission(
                tool_calls, execution_id, permission_call_index,
                pending_tool, public_args,
            )
            return LiveBatchResult(result=pause, retry=pause is None)
        filtered_calls, filtered_to_provider, results, deferred_nudges = self._filter_storm_calls(tool_calls, execution_id)

        execution = None
        if filtered_calls:
            execution = ToolExecution(
                execution_id=execution_id,
                ctx=ctx,
                tool_calls=filtered_calls,
                before_call=self.review_call,
                before_group=self.prepare_observation_group,
                on_start=self._tool_started,
            )
            execution.begin()
            executed_results = execution.execute_batch(tools_dict)
            for result in executed_results:
                local_index = int(result.call_index)
                if 0 <= local_index < len(filtered_to_provider):
                    result.call_index = filtered_to_provider[local_index]
                results.append(result)
            if not execution._rolled_back:
                execution.commit()

        rolled_back = bool(execution and execution._rolled_back)
        nested_pause = _pause_nested_results(tool_calls, results, execution_id)
        if nested_pause is not None:
            return (LiveBatchResult(retry=True) if 'alignment_repair' in nested_pause or nested_pause.get('context_refinement')
                    else LiveBatchResult(result=nested_pause))
        returned_indexes = {int(result.call_index) for result in results}
        # A crash can cancel calls that were already emitted by the
        # provider but never started. They still require explicit outputs.
        for provider_index, tool_call in enumerate(tool_calls):
            if provider_index in returned_indexes:
                continue
            results.append(_host_tool_error_result(
                tool_name=str(tool_call.get("name") or "unknown"),
                execution_id=execution_id,
                call_index=provider_index,
                error_name="TOOL_NOT_STARTED",
                details={
                    "execution_state": "not_started",
                    "rolled_back": rolled_back,
                },
                next_actions=[{
                    "action": "inspect_then_retry",
                    "effect": "Confirm current state before retrying a possibly related operation.",
                }],
            ))

        # Provider-turn atomicity: all tool outputs are contiguous and in
        # call order. Only after this loop may Host/user messages be added.
        _commit_tool_results(tool_calls, results, rolled_back=rolled_back)

        if rolled_back:
            rollback_reason = str(execution._rollback_reason or "tool execution failed")
            session.append_user(
                "[HOST ROLLBACK] The preceding tool batch was rolled back: "
                + rollback_reason
                + ". Inspect current state before retrying.",
                message_type="governance_nudge",
            )
            if on_stream_event:
                on_stream_event({
                    "event": "rollback_notification",
                    "process_id": process.process_id,
                    "execution_id": execution.execution_id,
                    "reason": rollback_reason,
                })
        for nudge in dict.fromkeys(deferred_nudges):
            session.append_user(nudge, message_type="governance_nudge")

        task_kind_changed = False
        if not rolled_back:
            task_kind_changed = _apply_host_task_transitions(process, results)

        if rolled_back:
            return LiveBatchResult(retry=True)

        return LiveBatchResult(results=results, task_kind_changed=task_kind_changed)


    def _filter_storm_calls(self, tool_calls, execution_id):
        process, loop_guard = self.process, self.loop_guard
        filtered_calls = []
        filtered_to_provider: list[int] = []
        results = []
        deferred_nudges: list[str] = []
        for provider_index, tc in enumerate(tool_calls):
            tool_name = tc["name"]
            # v0.45: Storm break
            storm_nudge = loop_guard.check_storm_break(
                tool_name,
                _latest_error_code(process, tool_name),
                tc.get("args", {}),
            )
            if storm_nudge:
                results.append(_host_tool_error_result(
                    tool_name=tool_name,
                    execution_id=execution_id,
                    call_index=provider_index,
                    error_name="TOOL_CALL_STORM_BLOCKED",
                    details={
                        "execution_state": "not_started",
                        "last_error_code": _latest_error_code(process, tool_name),
                        "guidance": storm_nudge,
                    },
                    next_actions=[{
                        "action": "change_strategy",
                        "effect": "Inspect the prior error and materially change the call before retrying.",
                    }],
                ))
                deferred_nudges.append(storm_nudge)
                continue

            filtered_calls.append(tc)
            filtered_to_provider.append(provider_index)

        return filtered_calls, filtered_to_provider, results, deferred_nudges
