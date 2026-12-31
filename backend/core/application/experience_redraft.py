"""Project review arguments are evidence. A BTW response can suggest a patch."""
import json
import re

from backend.core.prompt_templates import render_prompt
from backend.core.storage.models import ExperienceError
from backend.core.storage.repositories.experience_pending import RUN, SHARE, USE

from .experience import validate_use_edit

_CAPTURE_FIELDS = {"reason", "first_seq", "last_seq"}
_SHARE_FIELDS = {"title", "excerpt", "keywords"}
_EDITABLE_FIELDS = {RUN: _CAPTURE_FIELDS, SHARE: _SHARE_FIELDS, USE: {"note", "outcome"}}
_DRAFT_BLOCK = re.compile(r"^```(?:json)?[ \t]*\r?\n(.*?)\r?\n```[ \t]*\r?$", re.I | re.M | re.S)


def draft_instruction(kind: str) -> str:
    return render_prompt("knowledge/experience_redraft", fields=", ".join(sorted(_EDITABLE_FIELDS[kind]))).strip()


def draft_patch(context: dict, answer: str) -> dict | None:
    raw = answer.strip()
    blocks = _DRAFT_BLOCK.findall(raw)
    if len(blocks) > 1:
        return None
    try:
        draft = json.loads(blocks[0] if blocks else raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(draft, dict) or not draft:
        return None
    baseline = context["draft"]
    kind = context["kind"]
    if kind not in _EDITABLE_FIELDS or draft.keys() - _EDITABLE_FIELDS[kind]:
        return None
    if kind == USE:
        try:
            draft = validate_use_edit(draft)
        except ExperienceError:
            return None
    elif kind == RUN:
        first = draft.get("first_seq", baseline["first_seq"])
        last = draft.get("last_seq", baseline["last_seq"])
        if (type(first) is not int or type(last) is not int
                or not baseline["first_seq"] <= first <= last <= baseline["last_seq"]):
            return None
        if "reason" in draft and not _bounded_text(draft["reason"], 240, required=True):
            return None
    else:
        if "title" in draft and not _bounded_text(draft["title"], 160, required=True):
            return None
        if "excerpt" in draft and not _bounded_text(draft["excerpt"], 4000):
            return None
        if "keywords" in draft and (not isinstance(draft["keywords"], list) or len(draft["keywords"]) > 16
                                    or not all(_bounded_text(term, 120, required=True) for term in draft["keywords"])):
            return None
    return {field: value for field, value in draft.items() if value != baseline.get(field)} or None


def _bounded_text(value, limit: int, *, required: bool = False) -> bool:
    return isinstance(value, str) and len(value.strip()) <= limit and (not required or bool(value.strip()))
