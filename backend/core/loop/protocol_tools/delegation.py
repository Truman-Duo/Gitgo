"""delegation protocol tools."""
from __future__ import annotations

from backend.core.prompt_templates import load_prompt
from backend.core.loop.execution_contract import HOST_COMPUTE, data_broker
from pathlib import Path
from backend.core.loop.agent_tool import AgentTool, ToolEffect
from backend.core.loop.budget import TaskBudgetExceeded
from backend.core.loop.capabilities import CapabilityProfiles


def child_escrow_next_actions(details):
    if all(details["available"].values()):
        return [{"action": "retry", "reason": "Reduce the requested amounts to fit the available "
                 "budget, or omit provider_calls and output_tokens from budget_request to use automatic allocation."}]
    return [{"action": "decision_evidence", "arguments": {"focus": "budget"},
             "reason": "Inspect current workers and capacity before trying another delegation."}]


def install(ctx):
    process = ctx.process
    workspace_path = ctx.workspace_path
    tools = ctx.tools
    _spawn_child = ctx.spawn_child
    delegate_task = ctx.delegate_task

    def bind_delegation(arguments: dict) -> dict:
        from backend.core.loop.assignment_handoff import recorded_scope_change

        predecessor_id = arguments.get("supersedes_process_id")
        if (arguments.get("draft_id") or
                (isinstance(predecessor_id, str) and predecessor_id and not arguments.get("continue_process_id")
                 and recorded_scope_change(process, predecessor_id))):
            # The exact retained constraints are compiled after draft validation.
            return {"target_files": [], "acceptance_criteria": [], **arguments}
        return arguments

    def delegate_task(args: dict, *, validate_only=False,
                      planned_dependency_ids=(), start_immediately=True, asset_session=None, asset_binding=None) -> dict:
        from backend.core.errors import error_payload
        from backend.core.loop.assignment_handoff import (
            AssignmentHandoffError, draft_event, preserve_closed_scope, recorded_scope_change,
        )
        from backend.core.loop.task_contract import (
            delegation_intent_id,
            finish_delegation_attempt,
            record_delegation_attempt,
        )
        if (asset_binding is None and start_immediately and not validate_only and not planned_dependency_ids
                and ctx.continue_owned_asset and (args.get("continue_process_id") or args.get("display_name"))):
            maintained = ctx.continue_owned_asset(args)
            if maintained is not None:
                return maintained
        task_description = str(args.get("task_description", "")).strip()
        criteria = [
            str(item) for item in (args.get("acceptance_criteria", []) or [])
            if str(item).strip()
        ]
        target_files = [
            str(item) for item in (args.get("target_files", []) or [])
            if str(item).strip()
        ]
        profile_id = str(
            args.get("capability_profile_id") or "development.workspace"
        )
        raw_task_kind = str(args.get("task_kind", "")).strip()
        draft_id = str(args.get("draft_id") or "")
        predecessor_id = str(args.get("continue_process_id") or args.get("supersedes_process_id") or "")
        if (not draft_id and args.get("supersedes_process_id") and not args.get("continue_process_id")
                and recorded_scope_change(process, predecessor_id)):
            try:
                if validate_only or not start_immediately or args.get("continuation_mode") not in (None, "", "remaining"):
                    raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_SCOPE_RETIRED",
                        "Use a direct remaining-work reassignment for an adopted withdrawal.")
                predecessor = process._manager.get(predecessor_id)
                if predecessor is None:
                    raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_STALE", "The original worker is unavailable.")
                draft_id = preserve_closed_scope(process._manager, process, predecessor)
                if not draft_id:
                    raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_STALE", "The adopted withdrawal is no longer current.")
                args = {key: value for key, value in args.items() if key not in {"supersedes_process_id", "continuation_mode"}}
            except AssignmentHandoffError as exc:
                return {"delegated": False, **error_payload(exc.code, message=str(exc))}
            predecessor_id = ""
        if draft_id:
            try:
                if predecessor_id or args.get("continuation_mode"):
                    raise AssignmentHandoffError("ASSIGNMENT_HANDOFF_SCOPE_UNSUPPORTED",
                        "Use only draft_id when selecting a fresh executor for a draft.")
                predecessor_id = draft_event(process, draft_id)["source_process_id"]
            except AssignmentHandoffError as exc:
                return {"delegated": False, **error_payload(exc.code, message=str(exc))}
        required_for_parent = bool(
            args.get("required_for_parent_completion", True)
        )
        if "required_for_parent_completion" not in args:
            predecessor_contract = process.delegated_contracts.get(predecessor_id)
            if predecessor_contract is not None:
                # Attempt accounting and actual successor admission must agree.
                # Omission retains an optional predecessor; it must not invent
                # a root minimum that the optional successor cannot satisfy.
                required_for_parent = bool(predecessor_contract.get("required_for_parent_completion", True))
        intent_id = delegation_intent_id(
            task_description, target_files, criteria, draft_id=draft_id,
        )
        scoped_attempt = recorded_scope_change(process, predecessor_id) if draft_id else None
        def record_attempt():
            record_delegation_attempt(
                process, intent_id=intent_id, required=required_for_parent,
                profile_id=profile_id, task_kind=raw_task_kind,
                target_files=(scoped_attempt or {}).get("remaining", {}).get("target_files", target_files),
            )

        if not validate_only:
            record_attempt()

        def reject(name: str, message: str, *, details: dict | None = None,
                   next_actions: list[dict] | None = None) -> dict:
            if validate_only:
                record_attempt()
            payload = error_payload(
                name, message=message, details=details,
                next_actions=next_actions, state_changed=True,
            )
            finish_delegation_attempt(
                process, intent_id=intent_id, state="admission_failed",
                error_info=payload["error_info"],
            )
            return {
                "delegated": False,
                "intent_recorded": True,
                "intent_id": intent_id,
                **payload,
            }

        try:
            from backend.core.loop.task_contract import get_task_contract, routing_advice
            current_contract = get_task_contract(process)
            host_requirements = current_contract.get("host_requirements") or {}
            if (
                process.task_kind == "answer"
                and not current_contract.get("revision")
                and not bool(host_requirements.get("manual_B_creation"))
            ):
                return reject(
                    "DELEGATION_ADMISSION_FAILED",
                    "Automatic delegation requires a Host-validated task contract first; declare the semantic contract, then follow its routing advice.",
                    details={
                        "reason": "task_contract_not_declared",
                        "execution_state": "not_started",
                    },
                    next_actions=[{
                        "action": "declare_task_contract",
                        "reason": (
                            "Describe the deliverables, acceptance criteria, complexity, "
                            "independent workstreams and delegation rationale before routing."
                        ),
                    }],
                )
            route = routing_advice(current_contract)
            if (
                current_contract.get("revision")
                and
                current_contract.get("execution_mode") not in {"delegate", "either"}
                and not bool(host_requirements.get("manual_B_creation"))
            ):
                return reject(
                    "DELEGATION_ADMISSION_FAILED",
                    "The current contract explicitly keeps execution with the supervisor; revise execution_mode before delegating.",
                    details={"routing_advice": route},
                    next_actions=[
                        {"action": "request_self_execute", "profile_id": "development.workspace"},
                        {"action": "declare_task_contract", "patch": {"operation": "revise", "execution_mode": "delegate", "routing_transition": "delegate_initial"}},
                    ],
                )
            profile_error = CapabilityProfiles.worker_error(profile_id)
            if profile_error:
                info = profile_error["error_info"]
                return reject(info["name"], info["message"], details=info["details"],
                              next_actions=info["next_actions"])
            profile = CapabilityProfiles.get(profile_id)
            task_kind = raw_task_kind or (
                "action" if profile.allows_self_execution else "answer"
            )
            if task_kind not in {"answer", "plan", "action"}:
                return reject(
                    "DELEGATION_ADMISSION_FAILED",
                    "delegate_task only accepts answer, plan, or action task kinds.",
                    details={
                        "attempted_value": task_kind,
                        "valid_task_kinds": ["answer", "plan", "action"],
                    },
                    next_actions=[{
                        "action": "retry",
                        "patch": {"task_kind": (
                            "action" if profile.allows_self_execution else "answer"
                        )},
                    }],
                )
            if task_kind == "action" and not profile.allows_self_execution:
                return reject(
                    "DELEGATION_ADMISSION_FAILED",
                    f"Capability profile {profile_id} cannot satisfy an action task.",
                    details={"profile_id": profile_id, "task_kind": task_kind},
                    next_actions=[{
                        "action": "retry",
                        "patch": {
                            "capability_profile_id": "development.workspace",
                            "task_kind": "action",
                        },
                    }],
                )
            if not task_description:
                return reject(
                    "DELEGATION_ADMISSION_FAILED",
                    "task_description is required.",
                    details={"field": "task_description"},
                )
            criteria_line = task_description.count("\n") + 2 if criteria else None
            if criteria:
                task_description += "\n\nAcceptance criteria:\n- " + "\n- ".join(criteria)
            explicit_required_tests = [
                str(item) for item in (args.get("required_test_ids", []) or [])
                if str(item).strip()
            ]
            from backend.core.loop.test_manifest import extract_declared_test_ids
            declared_required_tests = extract_declared_test_ids(task_description)
            inherited_required_tests = (
                list(process.required_test_ids)
                if task_kind == "action" else []
            )
            required_tests = list(dict.fromkeys(
                explicit_required_tests
                + declared_required_tests
                + inherited_required_tests
            ))
            required_tool_calls = [
                dict(item or {})
                for item in (args.get("required_tool_calls", []) or [])
            ]
            allowed_tools = [
                str(item) for item in (args.get("allowed_tools", []) or [])
                if str(item).strip()
            ]
            from backend.core.loop.interface_contract import (
                capture_declared_contract,
                normalise_interface_ref,
            )
            input_interfaces = list(dict.fromkeys(
                normalise_interface_ref(item)
                for item in (args.get("input_interfaces") or [])
            ))
            output_interfaces = list(dict.fromkeys(
                normalise_interface_ref(item)
                for item in (args.get("output_interfaces") or [])
            ))
            interface_contract = dict(args.get("_interface_contract") or {})
            if not interface_contract and (input_interfaces or output_interfaces):
                interface_contract = capture_declared_contract(
                    Path(workspace_path or process.worktree_path).resolve(),
                    [{
                        "node_id": "direct",
                        "input_interfaces": input_interfaces,
                        "output_interfaces": output_interfaces,
                    }],
                )
            child = _spawn_child(
                task_description=task_description,
                profile_id=profile_id,
                task_kind=task_kind,
                max_steps=int(args.get("max_steps", 50) or 50),
                target_files=target_files,
                acceptance_criteria=criteria,
                criteria_line=criteria_line,
                allowed_tools=allowed_tools,
                tool_scope_mode=str(args.get("tool_scope_mode", "profile")),
                required_test_ids=required_tests,
                required_tool_calls=required_tool_calls,
                depends_on=[
                    str(item) for item in (args.get("depends_on", []) or [])
                ],
                input_interfaces=input_interfaces,
                output_interfaces=output_interfaces,
                interface_contract=interface_contract,
                required_for_parent_completion=required_for_parent,
                required_for_parent_completion_explicit="required_for_parent_completion" in args,
                supersedes_process_id=str(args.get("supersedes_process_id", "")),
                continue_process_id=str(args.get("continue_process_id", "")),
                continuation_mode=str(args.get("continuation_mode", "")),
                draft_id=draft_id,
                display_name=str(args.get("display_name", "")),
                budget_request=dict(args.get("budget_request") or {}),
                validate_only=validate_only,
                planned_dependency_ids=planned_dependency_ids,
                start_immediately=start_immediately,
                asset_session=asset_session,
                asset_binding=asset_binding,
                use_accepted_workspace=(start_immediately and not validate_only and asset_binding is None
                                        and not predecessor_id and not draft_id and "depends_on" not in args),
            )
            if validate_only:
                return {"validated": True, "budget_node": child}
            finish_delegation_attempt(
                process, intent_id=intent_id, state="running" if start_immediately else "prepared",
                child_process_id=child.process_id,
            )
            basis = get_task_contract(child).get("accepted_workspace_basis") or {}
            return {
                "delegated": True,
                "intent_id": intent_id,
                "process_id": child.process_id,
                "session_id": child.session.session_id,
                "display_name": child.session.display_name,
                "status": child.status.value,
                "execution_state": "started" if start_immediately else "prepared",
                "profile_id": profile_id,
                "budget_lease": dict(child.budget_lease or {}),
                **({"workspace_version": basis["result_commit"]} if basis else {}),
                "continuation": dict((child.context_snapshot.get("task_contract") or {}).get("continuation") or {}),
            }
        except (TypeError, ValueError, PermissionError, RuntimeError, OSError) as exc:
            if isinstance(exc, AssignmentHandoffError):
                return reject(exc.code, str(exc))
            if isinstance(exc, TaskBudgetExceeded) and exc.code == "TASK_TREE_CHILD_ESCROW_UNAVAILABLE":
                return reject(exc.code, str(exc), details=exc.details,
                              next_actions=child_escrow_next_actions(exc.details))
            failure = reject(
                "DELEGATION_ADMISSION_FAILED",
                str(exc),
                details={
                    "profile_id": profile_id,
                    "task_kind": raw_task_kind,
                    "valid_worker_profiles": CapabilityProfiles.describe(
                        actor_kind="worker"
                    ),
                    **({"continuation_code": exc.code} if hasattr(exc, "code") else {}),
                },
                next_actions=getattr(exc, "next_actions", None),
            )
            retained = list(getattr(exc, "retained_process_ids", []))
            if retained:
                failure.update(retained_process_ids=retained, execution_state="recovery_required",
                               automatic_replay_suppressed=True, recovery_checkpointed=False)
                # This is a new recovery checkpoint, never a retry of the
                # uncertain history write. fork has released its admission lock.
                store = getattr(ctx.manager, "session_store", None)
                try:
                    if store is None:
                        raise RuntimeError("Recovery checkpoint store is unavailable")
                    for retained_id in retained:
                        retained_child = ctx.manager.get(retained_id)
                        if retained_child is None:
                            raise RuntimeError("Retained admission identity is unavailable: " + retained_id)
                        store.save_process_checkpoint(retained_child)
                    store.save_process_checkpoint(process)
                    failure["recovery_checkpointed"] = True
                except Exception as persistence_exc:
                    failure["persistence_error"] = str(persistence_exc)
            return failure


    tools["delegate_task"] = AgentTool(
        execution_contract=data_broker("host.runtime.delegate_task"),
        name="delegate_task",
        prepare_args=bind_delegation,
        description=(
            load_prompt('tools/delegate_task')
            + (load_prompt('tools/delegate_task_owner')
               if process.runtime_preferences.get("agent_routing", "owner") == "owner"
               else load_prompt('tools/delegate_task_fresh'))
            + "display_name is an optional short human-readable worker name."
        ),
        parameters={
            "type": "object",
            "properties": {
                "task_description": {"type": "string"},
                "capability_profile_id": {
                    "type": "string",
                    "enum": list(CapabilityProfiles.ids(actor_kind="worker")),
                    "default": "development.workspace",
                },
                "task_kind": {
                    "type": "string",
                    "enum": ["answer", "plan", "action"],
                },
                "target_files": {"type": "array", "items": {"type": "string"},
                                 "description": "Include for new work. Omit for a pinned draft reassignment."},
                "acceptance_criteria": {"type": "array", "items": {"type": "string"},
                                       "description": "Include for new work. During a pinned reassignment add only new checks."},
                "required_test_ids": {"type": "array", "items": {"type": "string"}},
                "required_tool_calls": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "tool_name": {"type": "string"},
                            "min_calls": {"type": "integer"},
                            "max_calls": {"type": "integer"},
                            "include_composite_steps": {"type": "boolean"},
                        },
                        "required": ["tool_name"],
                    },
                },
                "depends_on": {"type": "array", "items": {"type": "string"},
                    "description": "Use explicit sibling dependencies, or [] for the original snapshot. Omit for new standalone workspace work on the current accepted version."},
                "input_interfaces": {"type": "array", "items": {"type": "string"}},
                "output_interfaces": {"type": "array", "items": {"type": "string"}},
                "allowed_tools": {"type": "array", "items": {"type": "string"}},
                "tool_scope_mode": {
                    "type": "string", "enum": ["profile", "test_only"],
                },
                "required_for_parent_completion": {"type": "boolean"},
                "supersedes_process_id": {"type": "string"},
                "continue_process_id": {"type": "string"},
                "draft_id": {"type": "string", "description": "Exact owned draft for reassigning remaining work to a fresh executor after closeout."},
                "continuation_mode": {"type": "string", "enum": ["remaining", "follow_up", "replace"],
                    "description": "Omit to retain unfinished obligations, or follow up after accepted success. remaining appends to the unfinished assignment. follow_up/replace require the previous outcome to be durably complete and approved; they cannot silently discard unfinished work."},
                "display_name": {"type": "string", "maxLength": 48},
                "max_steps": {"type": "integer"},
                "budget_request": {
                    "type": "object",
                    "description": (
                        "Optional child escrow request. Omit for the deterministic default; "
                        "request more only when the task contract explains why."
                    ),
                    "properties": {
                        "provider_calls": {"type": "integer", "minimum": 1},
                        "output_tokens": {"type": "integer", "minimum": 256},
                        "steps": {"type": "integer", "minimum": 1, "maximum": 200},
                    },
                    "additionalProperties": False,
                },
            },
            "required": ["task_description", "target_files", "acceptance_criteria"],
        },
        execute=delegate_task,
        read_only=True,
        effect=ToolEffect.READ,
        resources=("host:process-tree",),
    )

    tool = tools["delegate_task"]
    tool.advertised_parameters = {**tool.parameters, "required": ["task_description"]}
    ctx.delegate_task = delegate_task
