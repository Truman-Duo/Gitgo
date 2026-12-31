"""Record an Agent's capture decision for its current run."""
from backend.core.loop.agent_tool import AgentTool
from backend.core.loop.experience_conversation import search_user_messages, select_user_message
from backend.core.loop.execution_contract import data_broker
from backend.core.prompt_templates import load_prompt
from backend.core.storage.experience_index import (
    INDEX_CONTRASTS_SCHEMA, INDEX_HINTS_SCHEMA, INDEX_TOPICS_SCHEMA, normalize_index_hints,
)
from backend.core.storage.models import ExperienceError
from backend.core.storage.redaction import redact_for_persistence
from backend.core.storage.repositories.experience import MAX_EVENTS


_EVIDENCE = {"tool_result", "task_admitted"}
_CONTROL_TOOLS = {"experience_nominate", "experience_recall", "capability_status", "report_progress",
                  "task_mechanism", "harness_mechanism", "lesson_search", "lesson_list", "lesson_harvest",
                  "lesson_verify", "lesson_discard", "lesson_promote", "lesson_checker",
                  "recall_grep", "recall_semantic", "recall_rag"}
_RECENT = 1500


def _owned_by(process, record):
    return (record.get("process_id") == process.process_id
            and (record.get("agent_task_id") or record.get("task_id")) == process.active_task_id)


def _can_nominate(record):
    return record.get("event") in _EVIDENCE and record.get("tool_name") not in _CONTROL_TOOLS


def _recent_sources(process, *, lookback=_RECENT):
    storage = process.bound_storage
    trace_id = process.runtime_preferences.get("experience_trace_id")
    if storage is None or not trace_id:
        return []
    last = storage.trace_last_sequence(trace_id)
    page = storage.read_trace_events(trace_id, after_seq=max(0, last - lookback), limit=lookback,
                                     process_id=process.process_id, include_deltas=False)
    return [event for event in page["events"] if _owned_by(process, event) and _can_nominate(event)]


def _source_reference(event):
    reference = {field: event[field] for field in ("seq", "event", "tool_name", "tool_call_id", "is_error")
                 if field in event}
    if event.get("tool_name") in {"read_file", "document_open"}:
        preview = event.get("argument_preview")
        if isinstance(preview, dict) and isinstance(preview.get("path"), str):
            reference["path"] = preview["path"]
    return reference


def _selection(process, trace_id, first, last, *, require_evidence):
    if first is None and last is None:
        if not require_evidence:
            return {"trace_id": trace_id}
        events = _recent_sources(process)
        if not events:
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "No retained observation from this task is available.")
        first = last = events[-1]["seq"]
    else:
        last = first if last is None else last
        if type(first) is not int or type(last) is not int or not 1 <= first <= last < 1 << 63:
            raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Select recorded event numbers from this task.")
        width = last - first + 1
        if width > MAX_EVENTS:
            raise ExperienceError("EXPERIENCE_SELECTION_TOO_LARGE", f"Select at most {MAX_EVENTS} events.")
        page = process.bound_storage.read_trace_events(trace_id, after_seq=first - 1, limit=width)
        selected = [event for event in page["events"] if event["seq"] <= last]
        if len(selected) != width or not all(_owned_by(process, event) for event in selected):
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "Select a retained range from this Agent's current task.")
        if not any(_can_nominate(event) for event in selected):
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "Select a recorded observation from this task. Recall and control results are references only.")
    return {"trace_id": trace_id, "first_seq": first, "last_seq": last}


def capture_assessment(process):
    """Project the task's decision from the normal durable tool receipts."""
    trace_id = process.runtime_preferences.get("experience_trace_id")
    if not trace_id or process.role == "btw-sidecar" or process.bound_storage is None:
        return None
    skipped = None
    for receipt in reversed(process.tool_receipts):
        decision = receipt.get("experience_capture")
        if (not decision or receipt.get("task_id") != process.active_task_id
                or receipt.get("process_id") != process.process_id
                or receipt.get("committed") is not True or receipt.get("succeeded") is not True):
            continue
        if decision["status"] == "proposed":
            return {**decision, "receipt_id": receipt["receipt_id"]}
        if decision["status"] == "skipped" and skipped is None:
            skipped = {**decision, "receipt_id": receipt["receipt_id"]}
    if skipped is not None:
        return skipped
    if process.tool_registry is not None and process.tool_registry.has("experience_nominate"):
        return {"status": "unassessed"}
    return None


def install(ctx):
    process = ctx.process
    storage = process.bound_storage
    trace_id = process.runtime_preferences.get("experience_trace_id")
    if storage is None or process.role == "btw-sidecar":
        return

    def recall(args):
        from backend.core.application.experience_recall import queue_request
        try:
            return queue_request(process, {key: value for key, value in args.items() if key != "_allowed_roots"})
        except ExperienceError as exc:
            return {"error": str(exc), "error_code": exc.code}

    ctx.tools["experience_recall"] = AgentTool(
        name="experience_recall", execution_contract=data_broker("knowledge.experience_recall"),
        description=load_prompt("tools/experience_recall"),
        parameters={"type": "object", "additionalProperties": False, "properties": {
            "operation": {"type": "string", "enum": ["search", "open", "source"]},
            "query": {"type": "string", "maxLength": 240},
            "relation": {"type": "string", "maxLength": 240},
            "topics": INDEX_TOPICS_SCHEMA,
            "contrasts": INDEX_CONTRASTS_SCHEMA,
            "scope": {"type": "string", "enum": ["all", "instance", "abstract", "files"]},
            "before": {"type": "integer", "minimum": 1},
            "case_id": {"type": "string", "maxLength": 70},
            "file_id": {"type": "string", "maxLength": 69},
            "share_id": {"type": "string", "maxLength": 71},
            "version": {"type": "string", "maxLength": 120},
            "seq": {"type": "integer", "minimum": 1},
            "source": {"type": "integer", "minimum": 0},
            "offset": {"type": "integer", "minimum": 0},
        }},
        execute=recall, idempotent=True, immediate_interface=True,
    )
    if not trace_id:
        return

    def nominate(args):
        try:
            operation = args.get("operation", "propose")
            if operation == "share" or "share" in args:
                if operation != "share" or set(args) - {"operation", "share", "index_hints", "_allowed_roots"}:
                    raise ExperienceError("EXPERIENCE_SELECTION_INVALID",
                                          "Send operation=share, the share object and optional index_hints only. "
                                          "Omit reason, event selectors and recipients.")
                from backend.core.application.experience_library import suggest_opened_case
                result = suggest_opened_case(process, args.get("share"), index_hints=args.get("index_hints"))
                if result["status"] == "pending" and ctx.on_stream_event is not None:
                    ctx.on_stream_event({"event": "experience_pending_changed", "project_id": storage.paths.project_id,
                                         "process_id": process.process_id, "task_id": process.active_task_id})
                return {**result, "source": {k: args["share"][k] for k in ("case_id", "version")}}
            if "index_hints" in args and operation not in {"propose", "use"}:
                raise ExperienceError("EXPERIENCE_INDEX_INVALID", "Add search hints only to propose, use or share.")
            if ("use" in args) != (operation == "use"):
                raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Supply use details only with operation=use.")
            if "source_ref" in args and (operation != "propose" or {"first_seq", "last_seq"} & args.keys()):
                raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Choose a source_ref or a current task range for the proposal.")
            if operation == "search":
                return {"sources": search_user_messages(process, args.get("query", ""))}
            if "query" in args:
                raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Use operation=search with query.")
            if operation == "sources":
                return {"sources": [_source_reference(event) for event in _recent_sources(process)[-12:]]}
            reason = args.get("reason")
            if not isinstance(reason, str) or not reason.strip() or len(reason.strip()) > 240:
                raise ExperienceError("EXPERIENCE_REASON_INVALID", "Provide a top-level reason of 1 to 240 characters.")
            detail_ref = None
            if "source_ref" in args:
                source, detail_ref = select_user_message(process, args["source_ref"])
            else:
                source = _selection(process, trace_id, args.get("first_seq"), args.get("last_seq"),
                                    require_evidence=operation != "skip")
            if operation == "skip":
                try:
                    reason.encode("utf-8")
                except UnicodeEncodeError as exc:
                    raise ExperienceError("EXPERIENCE_REASON_INVALID", "Use valid Unicode for the reason.") from exc
                return {"status": "skipped", "reason": redact_for_persistence(reason.strip()), "source": source}
            nomination = {
                "process_id": process.process_id, "task_id": process.active_task_id,
                "role": "child" if process.parent_id else "main",
            }
            hints = normalize_index_hints(args.get("index_hints"))
            if operation == "use":
                from backend.core.application.experience import nominate_use
                from backend.core.application.experience_recall import resolve_use_reference
                result = nominate_use(storage, source, reason, nomination, args["use"], index_hints=hints,
                                      resolve_reference=lambda label, claim: resolve_use_reference(process, label, claim))
            else:
                if hints:
                    nomination["index_hints"] = hints
                result = storage.prepare_experience(**source, reason=reason, nomination=nomination,
                                                    expected_detail_ref=detail_ref)
        except ExperienceError as exc:
            return {"error": str(exc), "error_code": exc.code, "details": exc.details}
        if result["status"] == "pending" and ctx.on_stream_event is not None:
            ctx.on_stream_event({"event": "experience_pending_changed", "project_id": storage.paths.project_id,
                                 "process_id": process.process_id, "task_id": process.active_task_id})
        return {"status": result["status"], "pending_id": result.get("pending_id"), "version": result.get("version"),
                "source": source}

    ctx.tools["experience_nominate"] = AgentTool(
        name="experience_nominate", execution_contract=data_broker("knowledge.experience_nomination"),
        description=load_prompt("tools/experience_nominate"),
        parameters={"type": "object", "additionalProperties": False, "properties": {
            "operation": {"type": "string", "enum": ["propose", "skip", "sources", "search", "use", "share"]},
            "share": {"type": "object", "additionalProperties": False,
                      "required": ["case_id", "version", "title", "excerpt"], "properties": {
                          "case_id": {"type": "string", "maxLength": 70},
                          "version": {"type": "string", "maxLength": 120},
                          "title": {"type": "string", "maxLength": 160},
                          "excerpt": {"type": "string", "maxLength": 4000},
                          "excerpt_sources": {"type": "array", "maxItems": 16, "items": {
                              "type": "object", "additionalProperties": False, "required": ["seq", "source"],
                              "properties": {"seq": {"type": "integer", "minimum": 1},
                                             "source": {"type": "integer", "minimum": 0}}}}}},
            "query": {"type": "string", "maxLength": 240},
            "source_ref": {"type": "object", "additionalProperties": False, "required": ["trace_id", "seq"],
                           "properties": {"trace_id": {"type": "string", "maxLength": 128},
                                          "seq": {"type": "integer", "minimum": 1}}},
            "reason": {"type": "string", "minLength": 1, "maxLength": 240},
            "first_seq": {"type": "integer", "minimum": 1},
            "last_seq": {"type": "integer", "minimum": 1},
            "index_hints": INDEX_HINTS_SCHEMA,
            "use": {"type": "object", "additionalProperties": False,
                    "required": ["question", "outcome", "sources", "claims"], "properties": {
                "question": {"type": "string", "maxLength": 1000},
                "outcome": {"type": "string", "enum": ["adopted", "adapted", "rejected", "idea"]},
                "sources": {"type": "array", "minItems": 1, "maxItems": 8, "items": {
                    "type": "object", "required": ["id", "recall_ref"], "additionalProperties": False,
                    "properties": {"id": {"type": "string"}, "recall_ref": {"type": "string"},
                                   "claim_id": {"type": "string"}}}},
                "claims": {"type": "array", "minItems": 1, "maxItems": 8, "items": {
                    "type": "object", "required": ["id", "kind", "text"], "additionalProperties": False,
                    "properties": {"id": {"type": "string"},
                                   "kind": {"type": "string", "enum": ["judgment", "action", "observation"]},
                                   "text": {"type": "string", "maxLength": 1200},
                                   "inspiration": {"type": "array", "items": {"type": "string"}},
                                   "evidence": {"type": "array", "items": {"type": "string"}},
                                   "observation": {"type": "object", "additionalProperties": False,
                                                   "required": ["seq", "conditions"], "properties": {
                                                       "seq": {"type": "integer", "minimum": 1},
                                                       "source": {"type": "integer", "minimum": 0},
                                                       "conditions": {"type": "string", "maxLength": 1200}}}}}},
            }},
        }},
        execute=nominate, read_only=False, immediate_interface=True, resources=["project:experience_pending"],
    )
