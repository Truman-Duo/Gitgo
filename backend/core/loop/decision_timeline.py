"""Public decision cards derived from the durable Host ledger, not a second log."""
from __future__ import annotations


def approved_stop(message: dict, task_id: str) -> dict | None:
    """Use only an exact Host pre-launch receipt from this task's message journal."""
    receipt = message.get("receipt")
    if (message.get("message_type") != "tool_result" or message.get("role") != "tool"
            or message.get("is_error") is not True or not isinstance(receipt, dict)
            or receipt.get("succeeded") is not False or receipt.get("execution_state") != "not_started"
            or receipt.get("error_code") != "TASK_EXECUTION_POLICY_DENIED"
            or receipt.get("launch_state") not in (None, "not_started") or receipt.get("native_invocations")):
        return None
    proof = receipt.get("approval_before_policy_denial")
    if not isinstance(proof, dict) or not task_id or proof.get("task_id") != task_id:
        return None
    call = proof.get("tool_call_id")
    decision = proof.get("decision_id")
    tool = receipt.get("tool_name")
    revision = proof.get("policy_revision")
    if (not all(isinstance(key, str) and key for key in (call, decision, tool))
            or message.get("tool_call_id") != call or message.get("_tool_name") != tool
            or proof.get("execution_state") != "not_started" or type(revision) is not int or revision < 1
            or proof.get("user_action") not in ("allow_once", "allow_task")):
        return None
    return {"decision_id": decision, "task_id": task_id, "tool_call_id": call, "tool_name": tool,
            "execution_state": "not_started", "user_action": proof["user_action"], "policy_revision": revision}


def decision_timeline(ledger: list[dict], *, stopped: dict[str, dict | None] | None = None) -> list[dict]:
    requests: dict[str, dict] = {}
    answers: dict[str, dict] = {}
    cancellations: dict[str, dict] = {}
    materials: dict[str, list] = {}
    for event in ledger:
        identity = str(event.get("decision_id") or "")
        if not identity:
            continue
        if event.get("event") == "user_decision_requested":
            requests.setdefault(identity, event)
        elif event.get("event") == "user_decision_received":
            answers[identity] = event
        elif event.get("event") == "user_decision_cancelled":
            cancellations[identity] = event
        elif event.get("event") == "user_decision_material_attached":
            materials.setdefault(identity, []).append({key: event.get(key) for key in
                ('reference', 'summary', 'source', 'authority_granted')})
    cards = []
    for identity, request in requests.items():
        answer = answers.get(identity)
        cancellation = cancellations.get(identity)
        public_request = {key: request.get(key) for key in (
            "decision_id", "process_id", "task_id", "question", "why_user_must_decide",
            "options", "allow_free_form", "created_at", "decision_sequence", "context_epoch",
            "kind", "state_topic", "supersedes_decision_id", "permission_request",
            "source_process_id", "source_actor_kind", "source_display_name",
            "owner_process_id", "questions", "manual_unit", "recommendation", "answer_mode",
            "display_template", "display_context",
        )}
        if answer and request.get('answer_mode') == 'incremental':
            answered = [q for q in request.get('questions', []) if q['node_id'] in (answer.get('answers') or {})]
            if answered:
                public_request['questions'] = answered
                public_request['question'] = '\n'.join(q['question'] for q in answered)
                if len(answered) == 1:
                    public_request.update({key: value for key, value in answered[0].items() if key != 'node_id'})
        if materials.get(identity):
            public_request['materials'] = materials[identity]
        cards.append({
            "message_id": f"decision:{identity}", "turn_id": str(request.get("task_id") or ""),
            "role": "assistant", "kind": "decision", "visibility": "public", "final": True,
            "content": str(public_request.get("question") or ""),
            "timestamp": str(request.get("created_at") or ""),
            "sequence": int(request.get("message_sequence", 2**31 - 1)),
            "decision_sequence": int(request.get("decision_sequence", 0) or 0),
            "decision": public_request,
            "decision_answer": str(answer.get("answer") or "") if answer else None,
            "decision_cancellation": str(cancellation.get("reason") or "") if cancellation else None,
            "status": "answered" if answer else "cancelled" if cancellation else "awaiting_user",
        })
        # An answer remains an answer. Its subsequent outcome appears only on
        # the read-only message, never in the request or its actionable options.
        stop = stopped.get(identity) if stopped else None
        permission = request.get("permission_request")
        if (stop and answer and not cancellation and request.get("kind") == answer.get("kind") == "permission"
                and identity == stop["decision_id"] and answer.get("approval_grant_id")
                and request.get("process_id") and request["process_id"] == answer.get("process_id")
                and request.get("task_id") == answer.get("task_id") == stop["task_id"]
                and isinstance(permission, dict) and permission.get("tool_name") == stop["tool_name"]
                and answer.get("selected_action") == stop["user_action"]):
            cards[-1]["decision_stop"] = {**stop, "process_id": request["process_id"]}
    return sorted(cards, key=lambda item: (
        int(item.get("decision_sequence", 0) or 0), str(item.get("timestamp") or ""),
        str(item.get("message_id") or ""),
    ))
