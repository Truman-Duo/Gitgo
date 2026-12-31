"""Look up original user messages in the Agent's current conversation."""
import re

from backend.core.storage.models import ExperienceError, StorageReferenceMissing
from backend.core.storage.redaction import redact_for_persistence

from .trace import normalize_trace_id


_USER_INSTRUCTION = "task_user_instruction_received"
_MAX_RESULTS = 6
_PREVIEW_CHARS = 480


def _previous_turns(process):
    session = process.session
    if session is None or not session.session_id:
        return
    with session._mechanism_lock:
        ledger = tuple(session.host_ledger)
    current = next((index for index, entry in enumerate(ledger) if entry.get("event") == _USER_INSTRUCTION
                    and entry.get("task_id") == process.active_task_id
                    and entry.get("process_id") == process.process_id), None)
    if current is None:
        return
    for entry in reversed(ledger[:current]):
        task_id, process_id, content = (entry.get(key) for key in ("task_id", "process_id", "content"))
        if (entry.get("event") != _USER_INSTRUCTION or task_id == process.active_task_id
                or not all(isinstance(value, str) and value for value in (task_id, process_id, content))):
            continue
        try:
            trace_id = normalize_trace_id(task_id)
        except ValueError:
            continue
        yield {"trace_id": trace_id, "task_id": task_id, "process_id": process_id,
               "instruction": redact_for_persistence(content)}


def _original_message(process, turn, *, seq=None):
    storage = process.bound_storage
    page = storage.read_trace_events(turn["trace_id"], process_id=turn["process_id"], event_type="task_admitted",
                                     after_seq=seq - 1 if seq is not None else 0,
                                     limit=1 if seq is not None else 64)
    for event in page["events"]:
        if (event.get("session_id") != process.session.session_id or event.get("task_id") != turn["task_id"]
                or (seq is not None and event["seq"] != seq) or not event.get("detail_ref")):
            continue
        try:
            detail = storage.read_trace_detail(event["detail_ref"])
        except StorageReferenceMissing:
            continue
        if isinstance(detail, dict) and detail.get("instruction") == turn["instruction"]:
            return event
    return None


def search_user_messages(process, query):
    """Return bounded excerpts from retained user admissions in this session."""
    if not isinstance(query, str) or len(query.strip()) > 240:
        raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Use short keywords or omit query for recent user messages.")
    patterns = [re.compile(re.escape(keyword), re.IGNORECASE) for keyword in query.split()]
    results, seen = [], set()
    for turn in _previous_turns(process):
        text = turn["instruction"]
        matches = [pattern.search(text) for pattern in patterns]
        if None in matches:
            continue
        event = _original_message(process, turn)
        if event is None:
            continue
        key = turn["trace_id"], event["seq"]
        if key in seen:
            continue
        seen.add(key)
        start = max(0, min((match.start() for match in matches), default=0) - 120)
        end = start + _PREVIEW_CHARS
        results.append({"source_ref": {"trace_id": turn["trace_id"], "seq": event["seq"]},
                        "role": "user", "excerpt": text[start:end],
                        "truncated": start > 0 or end < len(text)})
        if len(results) == _MAX_RESULTS:
            break
    return results


def select_user_message(process, reference):
    """Revalidate the selected event against the live session and retained trace."""
    if (not isinstance(reference, dict) or set(reference) != {"trace_id", "seq"}
            or not isinstance(reference["trace_id"], str)
            or type(reference["seq"]) is not int or not 1 <= reference["seq"] < 1 << 63):
        raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Use a source_ref returned by conversation search.")
    trace_id, seq = reference["trace_id"], reference["seq"]
    for turn in _previous_turns(process):
        if turn["trace_id"] == trace_id and (event := _original_message(process, turn, seq=seq)) is not None:
            return {"trace_id": trace_id, "first_seq": seq, "last_seq": seq}, event["detail_ref"]
    raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The original user message is unavailable in this conversation.")
