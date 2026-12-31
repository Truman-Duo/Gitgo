"""Project-owned document selection, with a separately authorized model pass."""
from __future__ import annotations

import json
import re
from threading import Event

from backend.core.knowledge import experience_intake as inventory
from backend.core.knowledge.experience_files import intake_document
from backend.core.llm_config import LLMConfigManager
from backend.core.prompt_templates import load_prompt
from backend.core.sandbox_read import ReadRoot
from backend.core.storage.models import ExperienceError
from backend.core.storage.redaction import redact_for_persistence
from backend.core.storage.repositories.experience_pending import encode, identity
from .experience_egress import is_on_device_provider, review_provider, selected_provider


_PURPOSE = "experience_document_intake"
_MAX_BATCH_SECTIONS = 8
_MAX_INPUT_BYTES = 22_000
_MAX_SEGMENTS = 5
_RANGE_FIELDS = {"section", "first_line", "last_line"}
_FENCED_JSON = re.compile(r"^\s*\x60{3}(?:json)?\s*\n(.*?)\n\x60{3}\s*$", re.I | re.S)


def local_provider() -> dict | None:
    config = LLMConfigManager.load()
    return next((provider for provider in config["providers"]
                 if provider["id"] == config.get("active_provider") and is_on_device_provider(provider)), None)


def _document(root, file):
    return intake_document(root, file["path"], file["scope"], file["kind"], file["version"])


def _unexamined(state: dict):
    sections = [(file, section) for file in state["files"].values()
                for section in file.get("sections", []) if section["state"] == "unexamined"]
    return sorted(sections, key=lambda item: (-item[1]["priority"], item[0]["path"], item[1]["first_line"]))


def has_sections(state: dict, target: str) -> bool:
    return any(section["state"] == target for file in state["files"].values() for section in file.get("sections", []))


def status(storage, after: str = "", limit: int = 50) -> dict:
    if not isinstance(after, str) or len(after) > 800 or type(limit) is not int or not 1 <= limit <= 100:
        raise ExperienceError("EXPERIENCE_INTAKE_PAGE_INVALID", "Select a document page of at most 100 entries.")
    ref, state = inventory.load_inventory(storage)
    files = state["files"]
    paths = [path for path in sorted(files) if path > after][:limit + 1]
    items = []
    for path in paths[:limit]:
        file = files[path]
        sections = file.get("sections", [])
        counts = {name: sum(section["state"] == name for section in sections)
                  for name in ("unexamined", "no_candidate", "selected", "nominated", "unavailable")}
        item = {key: value for key, value in file.items() if key not in {"stamp", "links", "sections"}}
        if file["state"] == "indexed":
            if counts["selected"]:
                item["state"] = "awaiting_capture"
            elif counts["unexamined"]:
                item["state"] = "awaiting_review"
            elif counts["unavailable"] or file["partial"]:
                item["state"] = "review_incomplete"
            elif counts["nominated"]:
                item["state"] = "reviewed_with_candidates"
            else:
                item["state"] = "reviewed_no_candidate"
        items.append({**item, "section_counts": counts,
                      "headings": list(dict.fromkeys(section["heading"] for section in sections if section["heading"]))[:16]})
    scanning = not ref or state.get("rescan") or any(file["state"] == "unexamined" for file in files.values())
    return {"project_id": storage.paths.project_id, "version": ref,
            "state": "scanning" if scanning else "indexed",
            "directories": state["directories"], "discovery": state["discovery"], "files": items,
            "next_after": paths[limit - 1] if len(paths) > limit else None}


def prepare_batch(storage, state: dict, provider: dict) -> dict:
    """Make the exact, inspectable application payload. No provider call occurs."""
    prompt = load_prompt("knowledge/experience_document_intake")
    route = {"provider_id": provider["id"], "provider_revision": LLMConfigManager.revision(provider),
             "base_url": provider["base_url"], "model": provider["model_id"],
             "protocol": provider.get("protocol", "openai_chat")}
    sections = [] if state.get("rescan") else _unexamined(state)
    items, selections = _read_batch(storage, sections)
    messages = [{"role": "system", "content": prompt}, {"role": "user", "content": encode(items)}]
    approval_id = identity("document_intake", storage.paths.project_id, _PURPOSE, encode(route), encode(messages))
    return {"approval_id": approval_id, "destination": route, "messages": messages, "selections": selections}


def _read_batch(storage, sections) -> tuple[list, list]:
    items, selections, documents = [], [], {}
    if not sections:
        return items, selections
    with ReadRoot(storage.paths.workspace) as root:
        for file, section in sections:
            path = file["path"]
            if path not in documents:
                documents[path] = _document(root, file).text.splitlines(keepends=True)
            first, last = section["first_line"], section["last_line"]
            lines = documents[path][first - 1:last]
            item = {"section": len(items) + 1, "path": path, "version": file["version"],
                    "kind": file["kind"], "first_line": first,
                    "lines": [redact_for_persistence(line) for line in lines]}
            if len(encode([*items, item]).encode()) > _MAX_INPUT_BYTES:
                break
            items.append(item)
            selections.append((file, section, lines))
            if len(items) >= _MAX_BATCH_SECTIONS:
                break
    return items, selections


def preview(storage, provider_id: str, provider_revision: str) -> dict:
    _, state = inventory.load_inventory(storage)
    batch = prepare_batch(storage, state, selected_provider(provider_id, provider_revision))
    return {"project_id": storage.paths.project_id, "purpose": _PURPOSE, "approval_id": batch["approval_id"],
            "destination": batch["destination"], "messages": batch["messages"],
            "section_count": len(batch["selections"])}


def _case_sources(case) -> tuple[str, list]:
    if not isinstance(case, dict):
        raise ValueError("invalid case fields")
    if case.keys() == _RANGE_FIELDS | {"reason"}:
        sources = [{key: case[key] for key in _RANGE_FIELDS}]
    elif case.keys() == {"reason", "sources"}:
        sources = case["sources"]
    else:
        raise ValueError("invalid case fields")
    reason = case["reason"]
    if not isinstance(reason, str) or not 1 <= len(reason.strip()) <= 240:
        raise ValueError("invalid retention reason")
    if not isinstance(sources, list) or not sources:
        raise ValueError("expected one or more sources")
    reason.encode("utf-8")
    return redact_for_persistence(reason.strip()), sources


def _record_pick(chosen, selections, source, reason: str, reason_group: int | None) -> None:
    if not isinstance(source, dict) or source.keys() != _RANGE_FIELDS:
        raise ValueError("invalid source fields")
    index, first, last = (source[key] for key in ("section", "first_line", "last_line"))
    if type(index) is not int or not 1 <= index <= len(selections):
        raise ValueError("unknown input section")
    _, section, lines = selections[index - 1]
    if (type(first) is not int or type(last) is not int
            or not section["first_line"] <= first <= last <= section["last_line"] or last - first >= 24):
        raise ValueError("invalid retained selection")
    offset = first - section["first_line"]
    if not any(line.strip() for line in lines[offset:offset + last - first + 1]):
        raise ValueError("empty retained selection")
    picks = chosen.setdefault(index, [])
    if any(first <= pick["last_line"] and pick["first_line"] <= last for pick in picks):
        raise ValueError("overlapping selections")
    pick = {"first_line": first, "last_line": last, "reason": reason}
    if reason_group is not None:
        pick["reason_group"] = reason_group
    picks.append(pick)


def _parse(answer, selections: list) -> dict:
    try:
        if not isinstance(answer, str) or len(answer) > 16_000:
            raise ValueError("expected bounded JSON")
        match = _FENCED_JSON.fullmatch(answer)
        payload = json.loads(match[1] if match else answer)
        cases = payload.get("cases") if isinstance(payload, dict) and set(payload) == {"cases"} else None
        if not isinstance(cases, list) or len(cases) > _MAX_SEGMENTS:
            raise ValueError("expected bounded cases")
        chosen, count = {}, 0
        for group, case in enumerate(cases, 1):
            reason, sources = _case_sources(case)
            count += len(sources)
            if count > _MAX_SEGMENTS:
                raise ValueError("too many selected segments")
            reason_group = group if len(sources) > 1 else None
            for source in sources:
                _record_pick(chosen, selections, source, reason, reason_group)
        return chosen
    except (TypeError, ValueError, RecursionError) as exc:
        raise ExperienceError("EXPERIENCE_INTAKE_INVALID_REVIEW", "The model returned an invalid document review.") from exc


def review(storage, ref: str, state: dict, provider: dict, stop: Event, *,
           approval_id: str | None = None, approved: bool = False, validate_project=lambda: None) -> int:
    batch = prepare_batch(storage, state, provider)
    if approved is not True and (approval_id is not None or not is_on_device_provider(provider)):
        raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "Approve the displayed document input, purpose and model.")
    if approved is True and batch["approval_id"] != approval_id:
        raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "The approved document input or destination changed.")
    selections = batch["selections"]
    if not selections:
        return 0

    def authorize():
        validate_project()
        if (stop.is_set() or inventory.inventory_ref(storage) != ref
                or prepare_batch(storage, state, provider)["approval_id"] != batch["approval_id"]):
            raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "The approved document input changed.")
        if approved is not True:
            current = local_provider()
            if current is None or LLMConfigManager.revision(current) != batch["destination"]["provider_revision"]:
                raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "The active on-device model changed.")

    route = batch["destination"]
    client = review_provider(route["provider_id"], route["provider_revision"], authorize)
    try:
        answer = client.chat(batch["messages"], max_tokens=1100, timeout=25, max_retries=0,
                             cancel_event=stop, purpose=_PURPOSE)
    except ExperienceError:
        raise
    except Exception as exc:
        raise ExperienceError("EXPERIENCE_INTAKE_MODEL_UNAVAILABLE", "The model review could not finish.") from exc
    chosen = _parse(answer, selections)
    validate_project()
    for index, (_, section, _) in enumerate(selections, 1):
        picks = chosen.get(index)
        if picks:
            section.update(state="selected", picks=picks,
                           reviewer={"role": "document_intake", "provider_id": route["provider_id"],
                                     "provider_revision": route["provider_revision"],
                                     "review_id": batch["approval_id"]})
        else:
            section["state"] = "no_candidate"
    # Persist the semantic result before attempting any of the case writes.
    inventory.save_inventory(storage, ref, state)
    return len(selections)


def publish_selected(storage, stop: Event, on_pending) -> int:
    ref, state = inventory.load_inventory(storage)
    count, changed = 0, False
    if state.get("rescan"):
        return count
    selected = [(file, section) for file in state["files"].values()
                for section in file.get("sections", []) if section["state"] == "selected"]
    if not selected:
        return count
    with ReadRoot(storage.paths.workspace) as root:
        for file, section in selected:
            if stop.is_set():
                break
            try:
                document = _document(root, file)
            except ExperienceError as exc:
                if exc.code == "EXPERIENCE_FILE_VERSION_CHANGED":
                    section.update(state="unavailable", reason=exc.code)
                    changed = True
                continue
            lines = document.text.splitlines(keepends=True)
            for pick in section["picks"]:
                first, last = pick["first_line"], pick["last_line"]
                data = "".join(lines[first - 1:last])
                locator = {**document.metadata(), "first_line": first, "last_line": last}
                nomination = dict(section["reviewer"])
                if "reason_group" in pick:
                    nomination["reason_group"] = pick["reason_group"]
                try:
                    pending = storage.prepare_experience_document(locator, data, pick["reason"], nomination=nomination)
                except ExperienceError as exc:
                    if exc.code in {"EXPERIENCE_PENDING_LIMIT", "EXPERIENCE_BUDGET_EXCEEDED"}:
                        if changed:
                            inventory.save_inventory(storage, ref, state)
                        return count
                    raise
                if pending["created"]:
                    count += 1
                    on_pending(storage.paths.project_id)
            section["state"] = "nominated"
            section.pop("picks")
            section.pop("reviewer")
            changed = True
    if changed:
        inventory.save_inventory(storage, ref, state)
    return count
