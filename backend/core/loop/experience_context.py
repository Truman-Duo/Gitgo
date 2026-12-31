"""Keep verbatim experience quotes subject to the original input boundary.

Only the current request can supply a visible source. An assistant turn can
persist its local transcript plus copy coordinates, never a grant. Summary
generation and handoff have no implicit permission to reuse that input.
"""
from __future__ import annotations

import json

from backend.core.prompt_templates import render_prompt
from .provider_protocol import deterministic_hash


def material_messages(materials, recalled):
    """Use the same serialization for admission pressure and actual dispatch."""
    messages = []
    if materials is not None:
        messages.append({
            "role": "user", "message_type": "host_project_materials", "context_purpose": "task_materials",
            "host_authority": True,
            "content": render_prompt("runtime/project_materials", materials=json.dumps(
                materials, ensure_ascii=False, separators=(",", ":"),
            )).rstrip("\n"),
        })
    if recalled:
        messages.append({
            "role": "user", "message_type": "host_experience_references", "context_purpose": "experience_recall",
            "host_authority": True,
            "content": render_prompt("runtime/experience_references", references=json.dumps(
                recalled, ensure_ascii=False, separators=(",", ":"),
            )).rstrip("\n"),
        })
    return messages


def pending_material_characters(process):
    """Measure queued reads *before* deciding whether to compact this turn."""
    preferences = process.runtime_preferences
    if not (preferences.get("experience_recall") or preferences.get("experience_binding")):
        return 0
    from backend.core.application.experience_recall import requested_materials
    from backend.core.knowledge.experience_bindings import current_task_binding, model_materials
    from backend.core.storage.models import ExperienceError, StorageBlocked
    route = preferences.get("effective_provider_id", "")
    try:
        materials = None
        if current_task_binding(process):
            materials = model_materials(process, process.bound_storage.paths.workspace, provider_id=route)
        messages = material_messages(materials, requested_materials(process, route))
    except (ExperienceError, StorageBlocked):
        # Invalid bindings must go through the existing provider failure boundary.
        # This estimate neither approves an input nor caches a readable copy.
        return 0
    return sum(len(m["content"]) for m in messages)


_TEXT_FIELDS = frozenset({"excerpt", "excerpt_preview", "title", "text", "reason", "question",
                          "note", "conditions", "description", "relation", "given", "check"})
_WIDTH = 16
_OMITTED = "[experience quotation withheld]"


def _texts(value, *, material=False):
    if isinstance(value, dict):
        for key, item in value.items():
            if not material and key == "arguments" and isinstance(item, str):
                # Native tool arguments can contain escaped newlines or Unicode.
                try:
                    decoded = json.loads(item)
                except (ValueError, RecursionError):
                    pass
                else:
                    yield from _texts(decoded)
            if not material or key in _TEXT_FIELDS or isinstance(item, (dict, list)):
                yield from _texts(item, material=material)
    elif isinstance(value, list):
        for item in value:
            yield from _texts(item, material=material)
    elif isinstance(value, str) and value:
        yield value


class ExperienceCopies:
    """Request-local exact-copy detector. No prose, authority or index is checkpointed.

    Track runs of at least 16 equal characters, or a whole shorter field of
    8+ characters. Common short words, paraphrases and conclusions inferred
    by the model are not mechanically classified as quotations.
    """
    def __init__(self, materials, recalled):
        self.sources = set()
        self._windows = {}
        self._fields = set()
        supplied = [r for r in recalled if r["status"] == "available"]
        if materials is not None:
            supplied.append(materials)
        for item in supplied:
            origin = deterministic_hash(item)
            self.sources.add(origin)
            for text in _texts(item, material=True):
                size = min(_WIDTH, len(text))
                if size < 8:
                    continue
                self._fields.add(hash(text))
                window = self._windows.setdefault(size, {})
                for i in range(len(text) - size + 1):
                    piece = text[i:i + size]
                    if not piece.isspace():
                        # Process-local fingerprints are only a matching aid.
                        # Grant checks use the full, versioned response digest.
                        window[hash(piece)] = origin

    def spans(self, text):
        for size, window in self._windows.items():
            current = None
            for i in range(len(text) - size + 1):
                origin = window.get(hash(text[i:i + size]))
                if origin is None:
                    continue
                if current and current[1] >= i and current[2] == origin:
                    current[1] = i + size
                else:
                    if current:
                        yield current
                    current = [i, i + size, origin]
            if current:
                yield current

    def _argument_sources(self, arguments):
        # A tool call cannot be partly rewritten. A short common substring
        # inside a larger unrelated code block is weak evidence of a copied
        # argument. Match whole fields, delimited quotes and longer passages.
        for value in _texts({"arguments": arguments}):
            for start, stop, origin in self.spans(value):
                if (stop - start >= 32 or hash(value[start:stop]) in self._fields
                        or (start == 0 and stop == len(value))
                        or (start and value[start-1] in "'\"‘“「`" and stop < len(value)
                            and value[stop] in "'\"’”」`")):
                    yield origin

    def mark(self, message, state=None):
        spans = sorted(self.spans(message.get("content") or ""))
        if spans:
            message["_experience_quotes"] = spans
        if not state:
            return
        native = {}
        for key, field in state.items():
            if key == "reasoning_content" and isinstance(field, str):
                matches = sorted(self.spans(field))
                if matches:
                    message["_experience_reasoning"] = matches
            elif key == "tool_calls":
                for call in field:
                    args = call.get("function", call).get("arguments", "")
                    origins = sorted(set(self._argument_sources(args)))
                    if origins:
                        message.setdefault("_experience_calls", {})[call["id"]] = origins
            else:
                origins = {span[2] for text in _texts(field) for span in self.spans(text)}
                if origins:
                    native[key] = sorted(origins)
        if native:
            message["_experience_native"] = native


def quoted_content(message, visible=()):
    """Project only currently authorized spans, preserving surrounding prose."""
    return _project(message.get("content") or "", message.get("_experience_quotes", ()), visible)


def _project(text, spans, visible):
    end = 0
    parts = []
    for start, stop, origin in spans:
        if origin in visible or stop <= end:
            continue
        if start >= end:
            parts.extend((text[end:start], _OMITTED))
        end = stop
    return "".join((*parts, text[end:])) if end else text


def project_replay(message, state, visible):
    """Project a copy of this turn. Never alter persisted transactions.

    Omit only dependent tool calls. Suppress native blocks that would repeat
    those arguments or private signed content. Adapters can still serialize
    independent canonical calls and pair them with their actual receipts.
    """
    result = dict(state)
    reasoning = message.get("_experience_reasoning", ())
    if reasoning and "reasoning_content" in state:
        result["reasoning_content"] = _project(state["reasoning_content"], reasoning, visible)
    calls = message.get("_experience_calls", {})
    withheld = {k for k, origins in calls.items() if any(s not in visible for s in origins)}
    if withheld:
        result["tool_calls"] = [c for c in state.get("tool_calls", ()) if c.get("id") not in withheld]
        if not result["tool_calls"]:
            result.pop("tool_calls")
        for key in ("response_output_items", "anthropic_content_blocks", "provider_artifacts"):
            result.pop(key, None)
    for key, origins in message.get("_experience_native", {}).items():
        if any(s not in visible for s in origins):
            result.pop(key, None)
    return result


def handoff_result(messages, result):
    """The completed-task result can repeat a prior assistant response."""
    for message in messages:
        for start, stop, _ in message.get("_experience_quotes", ()):
            copy = message["content"][start:stop]
            if copy and copy in result:
                result = result.replace(copy, _OMITTED)
    return result
