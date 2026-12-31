"""Project experience reads for the current task's model route."""
from __future__ import annotations

import json
from itertools import chain
from pathlib import Path
import re

from backend.core.config import ConfigManager
from backend.core.knowledge.experience_bindings import current_task_binding, require_current, require_model_route
from backend.core.knowledge.experience_domains import ModelDomainFiles
from backend.core.llm_config import LLMConfigManager
from backend.core.storage.experience_index import (
    Contrast, contrast_projection, definition_headers, index_score, lexical_score, matched_index_contrasts,
    matched_index_topics, normalize_index_contrasts, normalize_index_topics, referenced_definitions,
)
from backend.core.storage.models import ExperienceError, StorageBlocked, StorageReferenceMissing
from backend.core.storage.redaction import redact_for_persistence
from backend.core.storage.repositories.experience_pending import identity
from .experience_egress import is_on_device_provider


_MAX_MATCHES = 6
_MAX_PREVIEW_CHARS = 160
_MAX_DEFINITION_LEADS = 2
_MAX_LOCAL_CASES = 100
_RECENT_REQUESTS = 3
_MAX_READ_REQUESTS = 3
_MAX_APPROVALS = 8
_MAX_USE_REFERENCES = 16
_REFERENCE_KEYS = {"case_id", "share_id", "version", "seq", "source", "offset"}
_TEXT_SOURCE_KINDS = {"document_text", "file_content", "tool_output"}
_PREVIEW_BOUNDARY = re.compile(r"\n\s*|(?<=[.!?])\s+|(?<=[。！？])\s*")
_DISCOVERY_NAMESPACE = "experience.model_discovery"


def discovery_setting(storage) -> dict:
    version = storage.get_state_ref(_DISCOVERY_NAMESPACE, "project")
    enabled = json.loads(storage.read_blob(version, repair=False))["enabled"] if version else False
    return {"enabled": enabled is True, "version": version}


def configure_discovery(storage, enabled: bool, expected_version: str | None) -> dict:
    if type(enabled) is not bool:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Choose whether to allow approved shared excerpts.")
    value = json.dumps({"enabled": enabled}).encode("utf-8")
    version = storage.put_blob(value, media_type="application/json")
    if storage.get_state_ref(_DISCOVERY_NAMESPACE, "project") != version and not storage.compare_state_ref(
        _DISCOVERY_NAMESPACE, "project", version, expected_ref=expected_version,
    ):
        raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Read the current model discovery setting before changing it.")
    return {"enabled": enabled, "version": version}


def reference(value: dict) -> dict:
    if not isinstance(value, dict) or value.keys() - _REFERENCE_KEYS:
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select a case or share and its exact version.")
    ids = [key for key in ("case_id", "share_id") if key in value]
    version = value.get("version")
    if (len(ids) != 1 or not isinstance(value[ids[0]], str)
            or not re.fullmatch(r"(?:case|share)_[a-f0-9]{64}", value[ids[0]])
            or not isinstance(version, str) or not 1 <= len(version) <= 120):
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select a case or share and its exact version.")
    if not value[ids[0]].startswith(ids[0].removesuffix("_id") + "_"):
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select a reference in the stated experience scope.")
    result = {ids[0]: value[ids[0]], "version": version}
    if value.keys() & {"seq", "source", "offset"}:
        seq, source, offset = value.get("seq"), value.get("source"), value.get("offset", 0)
        if (type(seq) is not int or not 1 <= seq < 1 << 63 or type(source) is not int or source < 0
                or type(offset) is not int or offset < 0):
            raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select an exact source and page.")
        result.update(seq=seq, source=source, offset=offset)
    return result


def binding_references(values) -> list[dict]:
    if not isinstance(values, list) or len(values) > _MAX_APPROVALS:
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select up to eight exact experience references.")
    selected = [reference(value) for value in values]
    if any(("case_id" in item) != ("seq" in item) for item in selected):
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Select exact local source pages or approved shared excerpts.")
    return selected


def queue_request(process, args) -> dict:
    operation = args.get("operation", "search")
    if operation == "search":
        query, scope, before = args.get("query", ""), args.get("scope", "all"), args.get("before")
        relation = args.get("relation", "")
        topics = normalize_index_topics(args.get("topics"))
        contrasts = normalize_index_contrasts(args.get("contrasts"))
        offset = args.get("offset", 0)
        if (args.keys() - {"operation", "query", "relation", "topics", "contrasts", "scope", "before", "offset"}
                or not isinstance(query, str) or len(query.strip()) > 240
                or not isinstance(relation, str) or len(relation.strip()) > 240
                or scope not in ("all", "instance", "abstract", "files")
                or ("offset" in args and (scope != "files" or type(offset) is not int or offset < 0))
                or ((topics or contrasts) and (scope in ("instance", "files") or before is not None))
                or (before is not None and (scope in ("abstract", "files") or type(before) is not int or before <= 0))):
            raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Use a short query and topics within the shared search scope.")
        request = {"operation": "search", "query": query.strip(), "scope": scope, "before": before}
        if offset:
            request["offset"] = offset
        if relation.strip():
            request["relation"] = relation.strip()
        if topics:
            request["topics"] = topics
        if contrasts:
            request["contrasts"] = contrasts
    elif operation in ("open", "source") and "file_id" in args:
        version, offset = args.get("version"), args.get("offset", 0)
        if (args.keys() - {"operation", "file_id", "version", "offset"}
                or not isinstance(args["file_id"], str) or not re.fullmatch(r"file_[a-f0-9]{64}", args["file_id"])
                or not isinstance(version, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", version)
                or type(offset) is not int or offset < 0):
            raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Open the exact memory file version and page.")
        request = {"operation": "open", "reference": {"file_id": args["file_id"], "version": version, "offset": offset}}
    elif operation in ("open", "source"):
        selected = reference({key: value for key, value in args.items() if key != "operation"})
        if ("seq" in selected) != (operation == "source"):
            raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Open a recorded version or select one exact source page.")
        request = {"operation": operation, "reference": selected}
    else:
        raise ExperienceError("EXPERIENCE_RECALL_INVALID", "Choose search, open, or source.")
    task_id = process.active_task_id or process.process_id
    request_id = identity("recall", task_id, json.dumps(request, ensure_ascii=False, sort_keys=True))
    with process._coordination_lock:
        state = _task_recall(process)
        entry = {**request, "request_id": request_id}
        items = [item for item in state.get("requests", ()) if item["request_id"] != request_id]
        items.append(entry)
        # Keep exact read requests beyond the recent window so searches cannot evict them.
        # The Provider envelope still resolves each reference against current access.
        read_ids = [item["request_id"] for item in items if item["operation"] in {"open", "source"}]
        retained_reads = set(read_ids[-_MAX_READ_REQUESTS:])
        older_reads = [item for item in items[:-_RECENT_REQUESTS] if item["request_id"] in retained_reads]
        references = list(state.get("use_references", ()))
        if operation in {"open", "source"} and "share_id" in request["reference"]:
            references = [item for item in references if item["request_id"] != request_id]
            references.append(entry)
        process.runtime_preferences["experience_recall"] = {
            "task_id": task_id, "requests": [*older_reads, *items[-_RECENT_REQUESTS:]],
            "use_references": references[-_MAX_USE_REFERENCES:],
        }
    return {"status": "requested", "request_id": request_id,
            "result_location": "Experience references in the next model request"}


def _task_recall(process) -> dict:
    record = process.runtime_preferences.get("experience_recall") or {}
    return record if record.get("task_id") == (process.active_task_id or process.process_id) else {}


def requests_for_task(process) -> list[dict]:
    return list(_task_recall(process).get("requests", ()))


def _use_reference_id(request: dict) -> str:
    return "read_" + request["request_id"][-12:]


def resolve_use_reference(process, label: str, claim_id: str | None = None) -> dict:
    """Resolve a shared result referenced by this task and check access again."""
    candidates = [item for item in _task_recall(process).get("use_references", ())
                  if _use_reference_id(item) == label]
    if len(candidates) != 1:
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Reopen the shared material and use its current use_source.")
    request = candidates[0]
    ref = request["reference"]
    provider_id = process.runtime_preferences.get("effective_provider_id", "")
    reader = RecallReader(process.bound_storage, provider_id, current_task_binding(process))
    source = {key: ref[key] for key in ("share_id", "version")}
    if request["operation"] == "open":
        opened = reader.open(ref)
        if claim_id is not None:
            if not any(claim["id"] == claim_id for claim in opened.get("claims", ())):
                raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Select a claim shown in the opened material.")
            return {**source, "claim_id": claim_id}
        return {**source, "view": "excerpt" if opened.get("excerpt") else "metadata"}
    if claim_id is not None:
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Use the reference for the opened claim or the exact original page.")
    reader.source(ref)
    return {**source, "original": {key: ref[key] for key in ("seq", "source")}}


def _material_id(ref) -> tuple[str, str]:
    return ref.get("case_id") or ref["share_id"], ref["version"]


def _shared_open_arguments(ref: dict) -> dict:
    return {"operation": "open", "share_id": ref["share_id"], "version": ref["version"]}


def _public_page(page) -> dict:
    fields = ("text", "offset", "next_offset", "has_more", "sha256", "version")
    return {key: page[key] for key in fields if key in page}


def _historical_source(case: dict) -> dict:
    source = case["source"]
    result = {key: source[key] for key in ("trace_id", "first_seq", "last_seq")}
    result["authority"] = "historical_reference"
    if "document" in source:
        document = source["document"]
        result["document"] = {key: document[key] for key in ("path", "version", "first_line", "last_line")
                              if key in document}
    return result


def _relevant(row, query) -> bool:
    terms = query.casefold().split()
    text = " ".join([row.get("reason", ""), row.get("title", ""), row.get("excerpt_preview", ""),
                     *row.get("keywords", [])]).casefold()
    return not terms or any(term in text for term in terms)


def _use_text(use: dict) -> str:
    return "\n".join([use["note"], use["question"], use["outcome"],
                      *(claim["text"] for claim in use["claims"] if "text" in claim)])


def _indented_previews(excerpt: str, question: str):
    """Keep a complete block heading with the line that matched the question."""
    if not question:
        return
    lines = [(len(line) - len(line.lstrip()), line.strip()) for line in excerpt.splitlines() if line.strip()]
    for index, (indent, heading) in enumerate(lines[:-1]):
        if not heading.endswith((":", "：")):
            continue
        heading_matches = lexical_score(heading, question)
        body_indent = lines[index + 1][0]
        if body_indent <= indent:
            continue
        end = index + 2
        while end < len(lines) and lines[end][0] >= body_indent:
            end += 1
        if end == index + 2:
            continue  # The ordinary window can show the single body line in place.
        for position in range(end - 1, index, -1):
            body = lines[position][1]
            joiner = "\n" if position == index + 1 else "\n…\n"
            remainder = "\n…" if position < end - 1 else ""
            preview = f"{heading}{joiner}{body}{remainder}"
            if len(preview) <= _MAX_PREVIEW_CHARS and lexical_score(body, question):
                yield preview, heading_matches


def _excerpt_preview(excerpt: str, query: str, relation: str, hints) -> str:
    """Select bounded text from the Provider-approved excerpt."""
    question = " ".join((query, relation)).strip()
    indexed = " ".join(hint["relation"] for hint in hints or ()).strip()
    if len(excerpt) <= _MAX_PREVIEW_CHARS or not (question or indexed):
        return excerpt[:_MAX_PREVIEW_CHARS]
    starts = [0, *(match.end() for match in _PREVIEW_BOUNDARY.finditer(excerpt))]
    windows = ((excerpt[start:start + _MAX_PREVIEW_CHARS].rstrip(), 0) for start in starts if start < len(excerpt))

    def score(candidate):
        text, heading_matches = candidate
        has_heading = bool(question) and any(
            line.rstrip().endswith((":", "：")) for line in text.splitlines()
        )
        return (lexical_score(text, question) + heading_matches, heading_matches,
                lexical_score(text, indexed), has_heading)

    return max(chain(windows, _indented_previews(excerpt, question)), key=score)[0]


class RecallReader:
    def __init__(self, storage, provider_id, binding):
        from .experience import ExperienceApplication
        from .services import _project

        if storage is None:
            raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "Use the current registered project.")
        self.storage = storage
        config = ConfigManager.load()
        project = next((p for p in config.projects if not p.archived and p.workspace_path
                        and Path(p.workspace_path).resolve() == storage.paths.workspace), None)
        if project is None:
            raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "Use the current registered project.")
        self.project = {"project": project.name, "expected_project_id": storage.paths.project_id}
        self.app = ExperienceApplication(_project)
        self.app._paths(**self.project)
        self.provider = next((p for p in LLMConfigManager.load()["providers"] if p["id"] == provider_id), None)
        self.local = self.provider is not None and is_on_device_provider(self.provider)
        self.domain_files = ModelDomainFiles(storage, self.provider, on_device=self.local)
        self.discovery = self.provider is not None and not self.local and discovery_setting(storage)["enabled"]
        self.approved = binding.get("experience_sources", []) if binding else []
        if binding and self.approved:
            require_current(storage, binding)
            require_model_route(binding, provider_id)
        if not self.local and not self.approved and not self.discovery and not self.domain_files.grants:
            raise ExperienceError("EXPERIENCE_MODEL_ACCESS_REQUIRED",
                                  "Select approved experience material or authorize a memory file for this model route.")

    def _approved_for(self, ref):
        return [item for item in self.approved if _material_id(item) == _material_id(ref)]

    def _instance(self, ref: dict) -> dict:
        view = self.storage.open_experience(ref["case_id"])
        if view["version"] != ref["version"]:
            raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Search for the current case version.")
        return view

    def _local_cases(self, before, query):
        page = self.storage.list_experiences(before=before, limit=_MAX_LOCAL_CASES, include_use=True)
        items = []
        for row in page["cases"]:
            saved_use = row.get("saved_use")
            if not saved_use:
                if not _relevant(row, query):
                    continue
                summary = {"reason": row["reason"]}
            else:
                # Match on the approved use, never on the superseded nomination.
                # A raw prefilter is not authority to return a result: withdrawn
                # or corrected text must not even yield a hit via its keywords.
                if not _relevant({"reason": _use_text(saved_use)}, query):
                    continue
                evidence = self.app._evidence(self.storage.paths)
                try:
                    current = evidence.local_projection(self.storage, row["case_id"], row["version"])
                except (ExperienceError, StorageReferenceMissing):
                    continue
                if not current:
                    continue
                visible = _use_text(current["use"])
                if not _relevant({"reason": visible}, query):
                    continue
                summary = {"reason": _excerpt_preview(visible, query, "", None),
                           "outcome": current["use"]["outcome"], "review": current["review"]}
            items.append({**{k: row[k] for k in ("case_id", "version", "scope", "created_at", "integrity")},
                          **summary})
            if len(items) > _MAX_MATCHES:
                break
        return items, page["next_before"]

    def _shared(self, ref: dict) -> dict:
        view = self.app.shared_open(**self.project, share_id=ref["share_id"], version=ref["version"])
        if not self.local:
            view["excerpt"] = self.app.approved_model_excerpt(
                **self.project, share_id=ref["share_id"], version=ref["version"],
                provider_id=self.provider["id"], provider_revision=LLMConfigManager.revision(self.provider),
            )
        return view

    def _approved_match(self, ref: dict, query: str, relation: str, topics: tuple[str, ...],
                        contrasts: tuple[Contrast, ...]) -> dict | None:
        if "share_id" in ref:
            view = self._shared(ref)
            excerpt = view["excerpt"]
            lexical = lexical_score(excerpt, query)
            hints = view.get("index_hints")
            indexed = index_score(hints, query, relation)
            matched_topics = matched_index_topics(hints, topics)
            matched_contrasts = matched_index_contrasts(hints, contrasts)
            if lexical or indexed or matched_topics or matched_contrasts or not (query or relation or topics or contrasts):
                result = {**{key: view[key] for key in ("share_id", "version", "scope", "access")},
                          "excerpt_preview": _excerpt_preview(excerpt, query, relation, hints)}
                if indexed or matched_topics or matched_contrasts:
                    result["match_basis"] = [kind for kind, hit in (
                        ("text", lexical), ("index", indexed), ("topic", matched_topics), ("contrast", matched_contrasts),
                    ) if hit]
                if matched_topics:
                    result["matched_topics"] = matched_topics
                if matched_contrasts:
                    result["matched_contrasts"] = contrast_projection(matched_contrasts)
                return result
        elif (query or not (relation or topics or contrasts)) and _relevant(
                {"excerpt_preview": self._instance_page(ref)["text"]}, query):
            return {"case_id": ref["case_id"], "version": ref["version"], "scope": "instance"}
        return None

    def _discovery_candidates(self, query: str, relation: str, topics: tuple[str, ...],
                              contrasts: tuple[Contrast, ...], *,
                              definitions: frozenset[str] = frozenset()) -> list[dict]:
        evidence = self.app._evidence(self.storage.paths)
        shared = evidence.shared
        if shared is None:
            return []
        route = None if self.local else (self.provider["id"], LLMConfigManager.revision(self.provider))
        matches = shared.search_shared_experiences(self.project["expected_project_id"], query, _MAX_MATCHES * 3,
                                                    evidence.active_workspaces, evidence.source_state,
                                                    model_route=route, relation=relation, topics=topics, contrasts=contrasts,
                                                    model_discoverable=evidence.model_discoverable, definitions=definitions)
        return [{key: item[key] for key in ("share_id", "version")} for item in matches]

    def search(self, query: str, scope: str, before, *, relation: str = "",
               topics: tuple[str, ...] = (), contrasts: tuple[Contrast, ...] = (), offset: int = 0) -> dict:
        items, next_before = [], None
        file_query = " ".join(part for part in (query, relation) if part)
        if scope == "files":
            items = self.domain_files.search(file_query, scope, _MAX_MATCHES + 1, offset=offset)
        elif self.local:
            if scope != "abstract" and (query or not (relation or topics or contrasts)):
                items, next_before = self._local_cases(before, query)
            if scope != "instance" and before is None:
                shared = self.app.shared_search(
                    **self.project, query=query, relation=relation, topics=topics, contrasts=contrasts, limit=_MAX_MATCHES,
                )["items"]
                items = shared[:3] + items + shared[3:]
        elif before is None:
            seen = set()
            discovered = (self._discovery_candidates(query, relation, topics, contrasts)
                          if self.discovery and scope != "instance" else [])
            for ref in [*self.approved, *discovered]:
                kind = "instance" if "case_id" in ref else "abstract"
                key = _material_id(ref)
                if key in seen or scope not in ("all", kind):
                    continue
                try:
                    summary = self._approved_match(ref, query, relation, topics, contrasts)
                except (ExperienceError, StorageReferenceMissing):
                    continue
                if summary is not None:
                    seen.add(key)
                    items.append(summary)
        if (scope != "files" and before is None and (file_query or not (topics or contrasts))
                and (self.local or self.domain_files.grants) and len(items) <= _MAX_MATCHES):
            items.extend(self.domain_files.search(file_query, scope, _MAX_MATCHES + 1 - len(items)))
        previews = items[:_MAX_MATCHES]
        for item in previews:
            if "share_id" in item:
                item["open_arguments"] = _shared_open_arguments(item)
        result = {"items": previews, "next_before": next_before,
                  "matches_truncated": len(items) > _MAX_MATCHES}
        if scope == "files" and result["matches_truncated"]:
            result["next_page"] = {"operation": "search", "scope": "files", "query": query,
                                   "relation": relation, "offset": offset + len(previews)}
        can_offer_recent = self.approved or (self.discovery and scope != "instance")
        if scope != "files" and not self.local and can_offer_recent and (query or relation or topics or contrasts) and not items and before is None:
            # Search the same authorized scope even when vocabulary differs.
            result["recent_approved"] = self.search("", scope, None)["items"][:2]
        return result

    def _definition_leads(self, ref: dict, excerpt: str) -> list[dict]:
        names = referenced_definitions(excerpt)
        if not names:
            return []
        discovered = (self._discovery_candidates("", "", (), (), definitions=names)
                      if self.local or self.discovery else [])
        seen = {_material_id(ref)}
        leads = []
        for other in chain(self.approved, discovered):
            if "share_id" not in other or _material_id(other) in seen:
                continue
            seen.add(_material_id(other))
            try:
                headers = definition_headers(self._shared(other).get("excerpt") or "")
            except (ExperienceError, StorageBlocked, StorageReferenceMissing):
                continue
            preview = "\n".join(header for name, header in headers.items() if name in names)
            if preview:
                leads.append({"excerpt_preview": preview[:_MAX_PREVIEW_CHARS],
                              "open_arguments": _shared_open_arguments(other)})
                if len(leads) == _MAX_DEFINITION_LEADS:
                    break
        return leads

    def open(self, ref: dict, *, include_definition_leads: bool = False) -> dict:
        if "file_id" in ref:
            return self.domain_files.open(ref)
        approved = self._approved_for(ref)
        if not self.local and not approved and not (self.discovery and "share_id" in ref):
            raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This case is outside the selected model input.")
        if "share_id" in ref:
            view = self._shared(ref)
            keys = ["share_id", "version", "access", "excerpt", "review"]
            if self.local:
                keys.append("title")
            result = {key: view[key] for key in keys if key in view}
            if self.local and "claims" in view:
                result["claims"] = [
                    claim if claim["review"]["status"] != "needs_review" else
                    {key: claim[key] for key in ("id", "kind", "review")} for claim in view["claims"]
                ]
            if self.local and "sources" in view:
                blocked = {(s["seq"], s["source"]) for s in view.get("source_reviews", ())
                           if s["review"]["status"] == "needs_review"}
                result["sources"] = [s for s in view["sources"] if (s["seq"], s["source"]) not in blocked]
            if include_definition_leads and view.get("excerpt"):
                leads = self._definition_leads(ref, view["excerpt"])
                if leads:
                    result["definition_leads"] = leads
            return result
        view = self._instance(ref)
        identity = {key: view[key] for key in ("case_id", "version")}
        if not self.local:
            evidence, selected = self._first_approved_page(approved)
            sources = [{key: item[key] for key in ("seq", "source", "offset")} for item in approved]
            return {**identity, "origin": _historical_source(view), "evidence": evidence, "sources": sources,
                    "read_archived_source": {"operation": "source", **selected}}
        sources = [{"seq": event["seq"], "source": index, "kind": source["kind"]}
                   for event in view["events"] for index, source in enumerate(event["sources"])
                   if source["state"] == "available"]
        sources.sort(key=lambda item: (item["kind"] not in _TEXT_SOURCE_KINDS, item["kind"] == "event",
                                       item["seq"], item["source"]))
        read_action = None
        if sources:
            read_action = {"operation": "source", **identity, "seq": sources[0]["seq"],
                           "source": sources[0]["source"], "offset": 0}
        projected = self.app._evidence(self.storage.paths).local_projection(self.storage, **identity)
        reason = projected["use"]["note"] if projected else view["reason"]
        return {**identity, **projected, "reason": reason, "integrity": view["integrity"], "origin": _historical_source(view),
                "read_archived_source": read_action,
                "sources": sources[:20], "sources_truncated": len(sources) > 20}

    def _first_approved_page(self, sources) -> tuple[dict, dict]:
        for ref in sources:
            try:
                page = self._instance_page(ref)
            except (ExperienceError, StorageReferenceMissing):
                continue
            return {"seq": ref["seq"], "source": ref["source"], **_public_page(page)}, ref
        raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "The selected source pages are unavailable or need review.")

    def _instance_page(self, ref: dict) -> dict:
        case_id, version, seq, source = (ref[key] for key in ("case_id", "version", "seq", "source"))
        _, issues = self.storage.experience_source_state(case_id, version, seq, source)
        if "corrected" in issues:
            raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review the corrected evidence before using the source.")
        page = self.storage.read_experience_source(case_id, seq, source, ref["offset"])
        if page["version"] != version:
            raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Search for the current case version.")
        return page

    def source(self, ref: dict) -> dict:
        seq, index, offset = ref["seq"], ref["source"], ref["offset"]
        if "share_id" in ref:
            if not self.local:
                raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "Use the shared excerpt approved for this provider.")
            # Recheck the exact selected original. A separate corrected excerpt
            # in the same view cannot revoke access to an independent action.
            page = self.app.shared_source(**self.project, share_id=ref["share_id"], version=ref["version"],
                                          seq=seq, source=index, offset=offset)
        else:
            if not self.local and ref not in self.approved:
                raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This source page is outside the selected model input.")
            page = self._instance_page(ref)
        return _public_page(page)


def requested_materials(process, provider_id: str) -> list[dict]:
    requests = requests_for_task(process)
    if not requests:
        return []
    try:
        reader = RecallReader(process.bound_storage, provider_id, current_task_binding(process))
    except (ExperienceError, StorageBlocked) as exc:
        return [{"request_id": item["request_id"], **_unavailable(exc)} for item in requests]
    results = []
    for request in requests:
        operation = request["operation"]
        try:
            if operation == "search":
                value = reader.search(request["query"], request["scope"], request["before"],
                                      relation=request.get("relation", ""), topics=request.get("topics", ()),
                                      contrasts=normalize_index_contrasts(request.get("contrasts")),
                                      offset=request.get("offset", 0))
            elif operation == "open":
                value = reader.open(request["reference"], include_definition_leads=True)
            else:
                value = reader.source(request["reference"])
            if operation in {"open", "source"} and "share_id" in request["reference"]:
                source_id = _use_reference_id(request)
                value = {**value, "use_source": {"id": source_id, "recall_ref": source_id}}
            result = {"status": "available", "value": redact_for_persistence(value)}
        except (ExperienceError, StorageBlocked) as exc:
            result = _unavailable(exc)
        results.append({"request_id": request["request_id"], **result})
    return results


def _unavailable(exc) -> dict:
    return {"status": "unavailable", "code": getattr(exc, "code", "EXPERIENCE_SOURCE_UNAVAILABLE"),
            "message": str(exc) if isinstance(exc, ExperienceError) else "The selected source is unavailable."}
