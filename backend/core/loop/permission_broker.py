"""Task-scoped user permission requests and exact resource grants.

This is deliberately not an OS sandbox.  It is the authority bridge between a
model-visible request, a durable user decision, and ToolPipeline's canonical
invocation boundary.  Product intent is shown first; API details remain
available for audit and cryptographic binding.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from copy import deepcopy
from functools import wraps
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from backend.core.errors import error_payload


PATH_ARGUMENTS = ("path", "cwd")
_GRANT_LOCK = threading.RLock()


def _locked_grants(fn):
    @wraps(fn)
    def guarded(*args, **kwargs):
        with _GRANT_LOCK:
            return fn(*args, **kwargs)
    return guarded


def arguments_digest(arguments: dict) -> str:
    public = {
        str(key): value for key, value in dict(arguments or {}).items()
        if not str(key).startswith("_")
    }
    encoded = json.dumps(
        public, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _runtime_implementation_digest() -> str:
    from backend.core.implementation_identity import runtime_implementation_digest
    return runtime_implementation_digest()


def tool_contract_digests(tools: dict) -> dict:
    """One installed-code observation for one catalog comparison, not a grant."""
    implementation = _runtime_implementation_digest()
    return {name: _tool_contract_digest(tool, implementation) for name, tool in tools.items()}


def tool_contract_digest(tool) -> str:
    """Bind approval to the Host definition, including authored source version."""
    return _tool_contract_digest(tool, _runtime_implementation_digest())


def _tool_contract_digest(tool, implementation) -> str:
    spec = dict(getattr(tool, "composite_spec", None) or {})
    contract = {
        "name": tool.name,
        "runner_name": getattr(tool, "runner_name", ""),
        "timeout": tool.timeout, "timeout_argument": tool.timeout_argument,
        "timeout_default": tool.timeout_default,
        "approval": str(tool.approval), "approval_per_invocation": tool.approval_per_invocation,
        "execution_contract": (
            tool.execution_contract.to_dict()
            if getattr(tool, "execution_contract", None) is not None else None
        ),
        "runtime_implementation": implementation,
        "implementation_artifacts": [item.identity() for item in getattr(tool, "implementation_artifacts", ())],
        "parameters": tool.parameters,
        "advertised_parameters": getattr(tool, "advertised_parameters", None),
        "effect": getattr(getattr(tool, "effect", ""), "value", str(getattr(tool, "effect", ""))),
        "resources": sorted(getattr(tool, "resources", None) or []),
        "version": spec.get("version"),
        "source_sha256": spec.get("source_sha256"),
        "definition_digest": spec.get("digest"),
    }
    return hashlib.sha256(json.dumps(contract, sort_keys=True, default=str,
                                    separators=(",", ":")).encode()).hexdigest()


def _approval_in_time(record: dict) -> bool:
    try:
        deadline = datetime.fromisoformat(record.get("expires_at"))
        return deadline.tzinfo is not None and deadline > datetime.now(timezone.utc)
    except (TypeError, ValueError, OverflowError):
        return False


def pending_for_display(pending: dict | None, process=None) -> dict | None:
    """Annotate a projection only. Neither snapshots nor UI fields confer authority."""
    if not pending:
        return None
    view = dict(pending)
    request = pending.get("permission_request")
    if pending.get("kind") != "permission" or not isinstance(request, dict):
        return view
    reason = ""
    if not _approval_in_time(request):
        reason = "expired"
    elif request.get("read_binding") is not None:
        # The open object belongs to this daemon. Durable state alone cannot
        # reconstitute it, even when the spelling of the path has not changed.
        from .read_approval import current_pin
        if process is None or current_pin(process, request) is None:
            reason = "read_binding_lost"
    if reason:
        view["display_context"] = {**(pending.get("display_context") or {}),
                                   "approval_unavailable": reason}
    return view


def project_stored_permissions(processes: dict) -> dict:
    """Mark cold pending cards before the daemon overlays its live process rows."""
    result = dict(processes)
    for key, row in processes.items():
        pending = row.get("pending_decision") if isinstance(row, dict) else None
        if isinstance(pending, dict) and pending.get("kind") == "permission":
            result[key] = {**row, "pending_decision": pending_for_display(pending)}
    return result


def grant_is_current(grant: dict, process, tool=None) -> bool:
    # Old checkpoints remain readable, but unbound/undated approvals never
    # confer execution authority. Require a new user decision instead.
    if not isinstance(grant, dict) or grant.get("process_id") != process.process_id:
        return False
    if grant.get("grant_id") and grant["grant_id"] == getattr(process, "_saving_grant_id", None):
        return False
    digest = grant.get("tool_contract_digest")
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        return False
    if not _approval_in_time(grant):
        return False
    if tool is not None and digest != tool_contract_digest(tool):
        return False
    from .read_approval import current_pin, requires_read_binding
    if grant.get("read_binding") is not None or (tool is not None and requires_read_binding(tool)):
        if current_pin(process, grant) is None:
            return False
    return True


def _applies_to_call(grant, process, approval=None):
    # A task grant can be reused within its normal scope. Its queue fields
    # identify the originally approved call only for receipt attribution.
    if grant.get("scope") == "task":
        return True
    if not any(key in grant for key in ("queued_decision_id", "queued_execution_id", "queued_call_index")):
        return True  # Explicit advance permission without a queued call.
    if not grant.get("queued_execution_id") or not grant.get("queued_decision_id"):
        return False
    if approval is None:
        from .native_invocation_scope import current_queued_approval
        approval = current_queued_approval(process)
    return approval == (grant["queued_execution_id"], grant["queued_decision_id"])


@_locked_grants
def bind_resumed_approval(process, batch, calls):
    """Only the queued occurrence can carry its approval across later pauses.

    Provider IDs and arguments can repeat. A suffix can also be reindexed.
    Attach the Host decision to the approved call before any further slicing.
    """
    index = batch.get("permission_call_index")
    if type(index) is not int or not 0 <= index < len(calls):
        return
    decision = batch.get("decision_id")
    if decision and any(item.get("queued_decision_id") == decision
                        and item.get("queued_execution_id") == batch.get("execution_id")
                        and item.get("queued_call_index") == index
                        for item in process.approval_grants):
        calls[index]["_host_approval_id"] = decision


@_locked_grants
def retire_unspent_approval(process, execution_id, decision_id):
    """A terminal result (including a skip) closes any unspent one-shot pin."""
    for grant in process.approval_grants:
        if (grant.get("queued_execution_id") == execution_id
                and grant.get("queued_decision_id") == decision_id
                and grant.get("remaining_uses") == 1):
            grant["remaining_uses"] = 0
            if grant.get("read_binding") is not None:
                from .read_approval import revoke_read_request
                revoke_read_request(process, grant["request_id"])


def _has_remaining_uses(grant: dict) -> bool:
    if "remaining_uses" not in grant:
        return False
    uses = grant.get("remaining_uses")
    return (uses is None and grant.get("scope") == "task") or (type(uses) is int and uses > 0)


@_locked_grants
def matching_grant(process, tool_name: str, arguments: dict, *, per_invocation: bool,
                   consume: bool = False, tool=None, task_approval: str = "",
                   queued_approval=None) -> dict | None:
    """Find one task-bound grant using the same rule at preflight and execute.

    Keeping this match in one function prevents the Host suspension gate and
    ToolPipeline from disagreeing about whether a decision already authorizes
    the exact call.
    """
    digest = arguments_digest(arguments)
    task_id = process.active_task_id or process.process_id
    grant = next((item for item in list(process.approval_grants or []) if (
        grant_is_current(item, process, tool)
        and _applies_to_call(item, process, queued_approval)
        and item.get("tool_name") == tool_name
        and item.get("task_id") == task_id
        and item.get("task_approval", "") == task_approval
        and (
            item.get("arguments_digest") == digest
            if per_invocation or task_approval or item.get("read_binding") is not None
            else (item.get("scope") == "task" or item.get("arguments_digest") == digest)
        )
        and _has_remaining_uses(item)
    )), None)
    if consume and grant is not None and grant.get("remaining_uses") is not None:
        grant["remaining_uses"] = max(0, int(grant["remaining_uses"]) - 1)
    return grant


def prior_permission_denial(process, tool, arguments, *, task_approval="", resource=None):
    """Find an exact refusal since the last Host-recorded user instruction.

    This suppresses another question, never grants access or installs a rule.
    Match both halves of the decision in the existing journal. The model's
    purpose, a clarification, or inspecting previous decisions cannot reset it.
    """
    task = process.active_task_id or process.process_id
    answers = {}
    digest = None
    for event in reversed(process.session.host_ledger):
        if event.get("process_id") != process.process_id or event.get("task_id") != task:
            continue
        if event.get("event") == "task_user_instruction_received":
            break
        key = event.get("decision_id")
        if event.get("kind") != "permission" or not isinstance(key, str) or not key:
            continue
        if event.get("event") == "user_decision_received":
            answers.setdefault(key, event.get("selected_action"))
            continue
        if event.get("event") != "user_decision_requested" or key not in answers:
            continue
        prior = event.get("permission_request")
        if (not isinstance(prior, dict) or prior.get("tool_name") != tool.name
                or prior.get("task_approval", "") != task_approval
                or (resource is not None and prior.get("resource") != resource)):
            continue
        digest = digest or arguments_digest(arguments)
        if (prior.get("arguments_digest") == digest
                and prior.get("tool_contract_digest") == tool_contract_digest(tool)):
            return key if answers[key] == "deny" else None
    return None


def prior_denial_result(decision_id):
    return {**error_payload("TOOL_PERMISSION_DENIED",
        message="The user already denied this same operation. It did not start. No new question was sent. "
                "Do not retry it. Carry out any requested independent alternative and report the refusal.",
        details={"previous_decision_id": decision_id, "execution_state": "not_started"},
        next_actions=[{"action": "continue_requested_alternative"}]),
        "authority_granted": False, "execution_state": "not_started", "effect_state": "not_committed"}


def needs_permission_card(process, tool, arguments, policy, *, queued_approval=None):
    """A prior refusal goes through ToolPipeline as an error, not a new pause."""
    return (policy.requires_user and matching_grant(
        process, tool.name, arguments, per_invocation=bool(getattr(tool, "approval_per_invocation", False)),
        tool=tool, task_approval=policy.task_approval, queued_approval=queued_approval,
    ) is None and prior_permission_denial(
        process, tool, arguments, task_approval=policy.task_approval,
    ) is None)


def automatic_permission_request(process, tool, arguments: dict, workspace_path: str) -> dict:
    """Create the user-facing decision for a concrete model-requested call."""
    tool_name = str(getattr(tool, "name", "tool"))
    query = str(arguments.get("query") or "").strip()
    purpose = f'use {tool_name} to continue the current task'
    purpose_context = {"purpose_template": "use_tool"}
    if tool_name == "web_search" and query:
        purpose = f'search the public web for “{query[:160]}” to continue the current task'
        purpose_context = {"purpose_template": "web_search", "purpose_query": query[:160]}
    declared = [
        str(item) for item in list(getattr(tool, "resources", []) or [])
        if str(item).strip()
    ]
    if tool_name == "promote_agent_changes":
        purpose = "publish the selected child changes into your project"
        purpose_context = {"purpose_template": "publish_changes"}
        declared = [f"capability://project-publication/{Path(workspace_path).name}"]
    return create_permission_request(process, {
        "purpose": purpose,
        "tool_name": tool_name,
        "arguments": dict(arguments),
        "resource": declared[0] if declared else f"capability://{tool_name}",
    }, {tool_name: tool}, workspace_path, purpose_context=purpose_context)


def _canonical_resource(raw: str) -> Path | str:
    value = str(raw or "").strip()
    if not value:
        raise ValueError("resource is required")
    if "://" in value or value.startswith(("network:", "process:", "capability:")):
        return value
    path = Path(value).resolve(strict=False)
    if path == Path(path.anchor):
        raise ValueError("a filesystem root cannot be approved")
    return path


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def remap_project_paths(process, arguments: dict, effective_workspace: str, *, lexical=False) -> dict:
    """Map logical project-root paths into a B's isolated worktree.

    This is deterministic Host work, not a permission escalation.  A model may
    remember the user checkout's absolute path while the B is correctly running
    in an isolated worktree; both name the same logical project resource.
    """
    args = dict(arguments or {})
    effective = Path(effective_workspace).resolve(strict=False)
    project_root_raw = str(getattr(process, "workspace_root", "") or "")
    if not project_root_raw:
        return args
    project_root = Path(project_root_raw).resolve(strict=False)
    if project_root == effective:
        return args
    for key in PATH_ARGUMENTS:
        raw = args.get(key)
        if not isinstance(raw, str) or not raw.strip():
            continue
        candidate = Path(raw)
        if not candidate.is_absolute():
            continue
        resolved = candidate if lexical else candidate.resolve(strict=False)
        if _is_within(resolved, project_root):
            args[key] = str(effective / resolved.relative_to(project_root))
    return args


def out_of_scope_resources(arguments: dict, effective_workspace: str) -> list[str]:
    workspace = Path(effective_workspace).resolve(strict=False)
    outside: list[str] = []
    for key in (*PATH_ARGUMENTS, "_publish_source_path", "_publish_target_path", "_publish_trial_path", "_publish_export_path", "_publish_import_path", "_publish_history_path"):
        raw = arguments.get(key)
        if not isinstance(raw, str) or not raw.strip():
            continue
        candidate = Path(raw)
        if not candidate.is_absolute():
            continue
        resolved = candidate.resolve(strict=False)
        if not _is_within(resolved, workspace):
            outside.append(str(resolved))
    return list(dict.fromkeys(outside))


def create_permission_request(process, args: dict, tools: dict, workspace_path: str, *,
                              purpose_context: dict | None = None) -> dict:
    tool_name = str(args.get("tool_name") or "").strip()
    tool = tools.get(tool_name)
    if tool is None:
        visible = sorted(str(name) for name in tools if str(name) != "request_permission")
        raise ValueError(
            f"unknown tool for permission request: {tool_name}; "
            f"available tools: {', '.join(visible[:80])}"
        )
    from backend.core.loop.operation_policy import (
        PolicyDisposition, decide_tool_operation,
    )
    policy = decide_tool_operation(tool, dict(args.get("arguments") or {}), process=process)
    if policy.disposition == PolicyDisposition.DENY and policy.rule_revision:
        raise ValueError("TASK_EXECUTION_POLICY_DENIED: " + policy.reason)
    if policy.disposition == PolicyDisposition.ALLOW and str(
        getattr(getattr(tool, "effect", ""), "value", getattr(tool, "effect", ""))
    ) == "external_read":
        # A model may still follow an older prompt and explicitly ask before a
        # public read.  Return a useful no-op instead of manufacturing a card
        # or forcing an error-driven retry.
        return {
            "status": "not_required", "allowed": True,
            "tool_name": tool_name, "reason": policy.reason,
        }
    invocation_args = dict(args.get("arguments") or {})
    purpose = str(args.get("purpose") or "").strip()
    if not purpose:
        raise ValueError("purpose is required")
    resource = str(args.get("resource") or "").strip()
    contract = getattr(tool, "execution_contract", None)
    if getattr(contract, "file_action", "") in ("read_existing_file", "read_resource"):
        from .tool_pipeline import validate_read_arguments
        try:
            validate_read_arguments(tool, invocation_args)
        except ValueError as exc:
            return {"error": "INVALID_TOOL_ARGUMENTS", "authority_granted": False, "message": str(exc)}
    if preview := getattr(tool, "approval_preview", None):
        # The caller's stated purpose/resource cannot substitute for the
        # operation saved by the service. Do not create an opaque approval.
        try:
            purpose, resource, purpose_context = preview(dict(invocation_args))
        except (KeyError, TypeError, ValueError, OSError, RuntimeError):
            return {"error": "TOOL_NOT_STARTED", "authority_granted": False,
                    "message": "Cannot verify the saved action and target. Refresh the item and plan revision before requesting approval."}
    if (tool_name == "configure_capability"
            and getattr(contract, "broker", "") == "host.runtime.configure_capability"):
        # The declared setting applies to this Gitgo configuration across
        # projects. Neither a model-supplied path nor the Host cwd identifies it.
        resource = tool.resources[0]
        if invocation_args.get("capability") == "web_search":
            mode = invocation_args.get("mode")
            if mode in ("disabled", "auto", "provider", "searxng"):
                purpose_context = {**(purpose_context or {}), "setting_mode": mode}
                if purpose_context.get("purpose_template") == "use_tool":
                    purpose = f"set web search to {mode} for all projects using this Gitgo configuration"
                    purpose_context["purpose_template"] = "configure_web_search"
    if not resource:
        for key in PATH_ARGUMENTS:
            if invocation_args.get(key):
                resource = str(invocation_args[key])
                break
    if not resource:
        declared = [
            str(item) for item in list(getattr(tool, "resources", []) or [])
            if str(item).strip()
        ]
        resource = declared[0] if declared else f"capability://{tool_name}"
    from .read_approval import requires_read_binding
    bind_read = requires_read_binding(tool)
    if bind_read:
        tool.validate_execution_contract()
    effective = Path(workspace_path).resolve(strict=False)
    if bind_read:
        # Display and authorize the actual remapped leaf, not a capability URI
        # or a relative resource accidentally interpreted against the Host cwd.
        mapped = remap_project_paths(process, invocation_args, workspace_path, lexical=True)
        raw_path = Path(str(mapped.get("path") or ""))
        target = raw_path if raw_path.is_absolute() else effective / raw_path
        if "://" not in resource:
            scope = Path(str(remap_project_paths(process, {"path": resource},
                workspace_path, lexical=True)["path"]))
            scope = scope if scope.is_absolute() else effective / scope
            if not _is_within(target, scope):
                raise ValueError("requested resource does not contain the read target")
    else:
        target = _canonical_resource(resource)
    if isinstance(target, Path) and _is_within(target, effective) and not (bind_read and policy.requires_user):
        raise ValueError("resource is already inside the current execution scope")
    effect = getattr(getattr(tool, "effect", "read"), "value", str(getattr(tool, "effect", "read")))
    refused = prior_permission_denial(process, tool, invocation_args,
        task_approval=policy.task_approval, resource=str(target))
    if refused:
        return prior_denial_result(refused)
    invocation_only = bool(getattr(tool, "approval_per_invocation", False) or policy.task_approval)
    outside_workspace = isinstance(target, Path) and not _is_within(target, effective)
    if policy.task_approval:
        approval_reason = "task_rule"
        explanation = policy.reason
    elif outside_workspace:
        approval_reason = "resource_scope"
        explanation = "The target is outside the current project scope and requires explicit approval."
    elif bind_read:
        approval_reason = "file_read"
        explanation = "This tool requires approval for the displayed file read."
    elif policy.requires_user:
        approval_reason = "tool_contract"
        explanation = "The tool contract requires approval for the displayed operation."
    else:
        approval_reason = "explicit_request"
        explanation = "Gitgo is asking for your approval for the displayed operation."
    request_id = str(uuid.uuid4())
    technical = {
        "request_id": request_id,
        "tool_contract_digest": tool_contract_digest(tool),
        "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat(),
        "tool_name": tool_name,
        "effect": effect,
        "resource": str(target),
        "arguments_digest": arguments_digest(invocation_args),
        "approval_scope": "exact_invocation" if invocation_only else "resource_or_task",
        **({"task_approval": policy.task_approval} if policy.task_approval else {}),
    }
    from backend.core.loop.decision_support import create_user_decision
    decision_args = {
        "kind": "permission",
        "state_topic": f"permission:{tool_name}:{target}",
        "question": f"Allow Gitgo to {purpose}?",
        "why_user_must_decide": explanation,
        "options": [
            {
                "label": "Allow once",
                "principle": "Grant only this exact invocation.",
                "immediate_effect": f"Gitgo may use {tool_name} on {target} once.",
                "downstream_effect": "A later invocation must ask again.",
                "risks": f"The operation has effect={effect} on the stated resource.",
                "reversibility": f"Valid for one attempt, no later than {technical['expires_at']}.",
                "recommended": effect == "read",
                "action": "allow_once",
            },
            *([] if invocation_only else [{
                "label": "Allow for this task",
                "principle": "Grant the same tool and exact resource until the earlier of task end "
                             f"and the original request deadline ({technical['expires_at']}).",
                "immediate_effect": f"Repeated {tool_name} calls may use {target}.",
                "downstream_effect": "The grant is not inherited by other tasks or processes.",
                "risks": "Repeated access within the displayed scope is possible.",
                "reversibility": "Stop the task to revoke the remaining grant.",
                "recommended": False,
                "action": "allow_task",
            }]),
            {
                "label": "Deny",
                "principle": "Keep the current project boundary unchanged.",
                "immediate_effect": "The requested operation will not run.",
                "downstream_effect": "Gitgo must adjust the plan or report the limitation.",
                "risks": "The requested task may remain incomplete.",
                "reversibility": "A new, narrower permission can be requested later.",
                "recommended": effect != "read",
                "action": "deny",
            },
        ],
        "allow_free_form": False,
        "permission_request": {
            **technical,
            "purpose": purpose,
            "api_details": f"{tool_name} · {effect} · {target}",
            "arguments_preview": _arguments_preview(invocation_args),
        },
    }
    def publish_permission(owner, request):
        result = create_user_decision(owner, request, display_template="permission",
            display_context={**(purpose_context or {}), "approval_reason": approval_reason,
                             "read_approval": bool(bind_read and not outside_workspace)})
        # The tool result is a view. Its nested options and permission request
        # must not remain mutable aliases of the Host's pending card.
        return deepcopy(result)
    if not bind_read:
        return publish_permission(process, decision_args)
    from .read_approval import publish_read_request
    prepared = remap_project_paths(process, invocation_args, workspace_path, lexical=True)
    prepared = {**prepared, "_workspace": workspace_path,
                "_allowed_roots": [str(target)] if isinstance(target, Path) else []}
    return publish_read_request(process, decision_args, prepared, publish_permission)


def _current_permission_card(process, pending: dict) -> dict | None:
    """Return the authoritative card, never grant from a tool result or snapshot."""
    current = process.pending_decision
    if (not isinstance(current, dict) or current.get("kind") != "permission"
            or not current.get("decision_id") or current.get("process_id") != process.process_id
            or current.get("task_id") != (process.active_task_id or process.process_id)):
        return None
    if not isinstance(current.get("permission_request"), dict):
        return None
    if pending is current:
        return current
    # A read pin is tied to the live card, not even an identical snapshot.
    if not isinstance(pending, dict) or current["permission_request"].get("read_binding") is not None:
        return None
    # create_user_decision also returns a public envelope. Only its exact
    # awaiting_user marker may be added. Compare all other fields in full.
    if pending == current or ("status" not in current and pending == {"status": "awaiting_user", **current}):
        return current
    return None


def permission_decision_is_current(process, pending: dict) -> bool:
    return _current_permission_card(process, pending) is not None


@_locked_grants
def grant_from_decision(process, pending: dict, action: str, *, checkpoint: bool = False) -> dict | None:
    if getattr(process, "_saving_grant_id", None) is not None:
        return None
    pending = _current_permission_card(process, pending)
    if pending is None:
        return None
    request = dict(pending.get("permission_request") or {})
    request_id = request.get("request_id")
    # Check and append under the same grant lock. A consumed grant still
    # represents a reply to this request and must never be replenished.
    if (not isinstance(request_id, str) or not request_id
            or any(item.get("request_id") == request_id for item in process.approval_grants)):
        return None
    if action not in {"allow_once", "allow_task"}:
        from .read_approval import revoke_read_request
        revoke_read_request(process, request_id)
        return None
    if request.get("read_binding") is not None:
        from .read_approval import current_pin
        if pending is not process.pending_decision or current_pin(process, request) is None:
            return None
    if request.get("approval_scope") == "exact_invocation" and action != "allow_once":
        return None
    grant = {
        "grant_id": str(uuid.uuid4()),
        "request_id": request_id,
        "task_id": pending["task_id"],
        "process_id": pending["process_id"],
        "tool_name": str(request.get("tool_name") or ""),
        "effect": str(request.get("effect") or ""),
        "resource": str(_canonical_resource(str(request.get("resource") or ""))),
        "arguments_digest": str(request.get("arguments_digest") or ""),
        "scope": "once" if action == "allow_once" else "task",
        "remaining_uses": 1 if action == "allow_once" else None,
        "tool_contract_digest": str(request.get("tool_contract_digest") or ""),
        "expires_at": str(request.get("expires_at") or ""),
        "created_at": datetime.now(timezone.utc).isoformat(),
        **({"task_approval": request["task_approval"]} if request.get("task_approval") else {}),
    }
    batch = getattr(process, "pending_tool_batch", None)
    if isinstance(batch, dict):
        index = batch.get("permission_call_index")
        execution_id = batch.get("execution_id")
        if (batch.get("decision_id") != pending["decision_id"]
                or not isinstance(execution_id, str) or not execution_id
                or type(index) is not int or not 0 <= index < len(batch.get("tool_calls") or [])):
            return None
        call = batch["tool_calls"][index]
        # A nested permission describes a component, not the outer wrapper.
        if not batch.get("nested_permission") and (
                not isinstance(call, dict) or call.get("name") != grant["tool_name"]
                or not isinstance(call.get("args", {}), dict)
                or arguments_digest(call.get("args", {})) != grant["arguments_digest"]):
            return None
        grant.update(queued_execution_id=execution_id, queued_decision_id=pending["decision_id"],
                     queued_call_index=index)
    if request.get("read_binding") is not None:
        grant["resource"] = request["resource"]
        grant["read_binding"] = request["read_binding"]
        grant["approval_scope"] = request["approval_scope"]
        from .read_approval import bind_read_grant
        if not bind_read_grant(process, grant):
            return None
    if not grant_is_current(grant, process):
        return None
    # Let the existing checkpoint serialize the grant. Do not hold a global
    # grant lock during storage I/O or admit the call before that I/O commits.
    if checkpoint:
        process._saving_grant_id = grant["grant_id"]
    process.approval_grants.append(grant)
    return grant


@_locked_grants
def finish_grant_checkpoint(process, grant: dict, *, committed: bool) -> None:
    """Resolve only this decision's preparation, never rewind other consumption."""
    if process._saving_grant_id != grant["grant_id"]:
        raise RuntimeError("PERMISSION_CHECKPOINT_MISMATCH")
    if not committed:
        process.approval_grants[:] = [item for item in process.approval_grants
                                      if item.get("grant_id") != grant["grant_id"]]
        if grant.get("read_binding") is not None:
            from .read_approval import rollback_read_grant
            rollback_read_grant(process, grant)
    process._saving_grant_id = None


@_locked_grants
def discard_uncertain_grants(process) -> None:
    """An unknown commit admits no local grant, including a pending preparation."""
    process.approval_grants = []
    process._saving_grant_id = None


@_locked_grants
def consume_exact_grant(process, tool_name: str, arguments: dict) -> dict | None:
    """Consume one exact, task-bound approval at a non-ToolPipeline admission gate.

    Privileged tool registration has to validate source integrity before any
    code is run.  This helper keeps that special admission step on the same
    durable grant model as ordinary sensitive tool invocations.
    """
    digest = arguments_digest(arguments)
    task_id = process.active_task_id or process.process_id
    grant = next((item for item in list(process.approval_grants or []) if (
        grant_is_current(item, process)
        and _applies_to_call(item, process)
        and item.get("task_id") == task_id
        and item.get("tool_name") == tool_name
        and item.get("arguments_digest") == digest
        and _has_remaining_uses(item)
    )), None)
    if grant is None:
        return None
    if grant.get("remaining_uses") is not None:
        grant["remaining_uses"] = max(0, int(grant["remaining_uses"]) - 1)
    return grant


def _arguments_preview(arguments: dict, *, limit: int = 1200) -> str:
    """Bounded, stable text shown to the user before approving an invocation."""
    public = {
        str(key): value for key, value in dict(arguments or {}).items()
        if not str(key).startswith("_")
    }
    rendered = json.dumps(public, ensure_ascii=False, sort_keys=True, indent=2, default=str)
    return rendered if len(rendered) <= limit else rendered[:limit] + "\n…"


def _select_external_resources(process, tool_name: str, effect: str, arguments: dict,
                                 resources: list[str], *, tool=None, task_approval="") -> tuple[list[str], list[dict], dict | None]:
    if not resources:
        return [], [], None
    digest = arguments_digest(arguments)
    allowed: list[str] = []
    matched: list[dict] = []
    for raw_resource in resources:
        target = Path(raw_resource).resolve(strict=False)
        grant = next((item for item in list(process.approval_grants or []) if (
            grant_is_current(item, process, tool)
            and _applies_to_call(item, process)
            and item.get("task_id") == (process.active_task_id or process.process_id)
            and item.get("tool_name") == tool_name
            and item.get("effect") == effect
            and item.get("task_approval", "") in {"", task_approval}
            and _is_within(target, Path(str(item.get("resource") or "")).resolve(strict=False))
            and (item.get("scope") == "task" or item.get("arguments_digest") == digest)
            and _has_remaining_uses(item)
        )), None)
        if grant is None:
            info = error_payload(
                "RESOURCE_SCOPE_APPROVAL_REQUIRED",
                details={
                    "tool_name": tool_name, "effect": effect,
                    "resource": str(target), "arguments_digest": digest,
                },
                next_actions=[{
                    "action": "request_permission",
                    "tool_name": tool_name,
                    "resource": str(target),
                }],
            )
            return [], [], info["error_info"]
        matched.append(grant)
        allowed.append(str(Path(str(grant["resource"])).resolve(strict=False)))
    return list(dict.fromkeys(allowed)), matched, None


@_locked_grants
def authorize_external_resources(process, tool_name: str, effect: str, arguments: dict,
                                 resources: list[str], *, tool=None) -> tuple[list[str], dict | None]:
    """Preview scope without spending approval; admission must recheck it.

    This result is only for preflight. It does not authorize a later execution.
    """
    roots, _, error = _select_external_resources(process, tool_name, effect, arguments, resources, tool=tool)
    return roots, error


@_locked_grants
def admit_invocation_grants(process, tool, raw_arguments: dict, prepared_arguments: dict,
                            resources: list[str], *, require_explicit: bool, admission=None,
                            task_approval: str = "") -> tuple[list[str], dict | None]:
    """Recheck and spend the complete invocation selection under the grant lock.

    One grant may cover both explicit approval and several resource paths. All
    required grants must still be current before any is spent; each selected
    grant is spent once. This is in-process atomicity only, not durable launch
    admission or proof that an OS backend can enforce the resulting scope.
    """
    tool.validate_execution_contract()
    selected = []
    if require_explicit:
        grant = matching_grant(process, tool.name, raw_arguments,
            per_invocation=bool(tool.approval_per_invocation), tool=tool, task_approval=task_approval)
        if grant is None:
            return [], {"name": "APPROVAL_GRANT_INVALID", "message": "approval is no longer available"}
        selected.append(grant)
    effect = getattr(tool.effect, "value", str(tool.effect))
    roots, resource_grants, error = _select_external_resources(
        process, tool.name, effect, prepared_arguments, resources, tool=tool, task_approval=task_approval)
    if error is not None:
        return [], error
    selected.extend(resource_grants)
    from .read_approval import admit_read_binding
    error = admit_read_binding(process, tool, raw_arguments,
        {**prepared_arguments, "_allowed_roots": roots}, selected, admission)
    if error is not None:
        return [], error
    # Deduplicate the Host-owned record, not tool JSON or a supplied grant ID.
    unique = tuple({id(item): item for item in selected}.values())
    for grant in unique:
        if grant["remaining_uses"] is not None:
            grant["remaining_uses"] -= 1
    if admission is not None:
        admission.selected_grants = unique
    if admission is not None and tool.execution_contract.file_action in {'read_existing_file', 'read_resource'}:
        from .read_approval import NativeReadBinding
        admission.native_read = NativeReadBinding(process, {**prepared_arguments, '_allowed_roots': roots},
            list(unique), admission.read_binding)
        admission.callback(admission.native_read.close)
    return roots, None
