"""Project owner's library. Creating a draft never chooses a reader or grants access."""
from __future__ import annotations

from backend.core.llm_config import LLMConfigManager
from backend.core.storage.bindings import get_shared_knowledge_storage
from backend.core.storage.models import ExperienceError
from backend.core.storage.repositories.experience_pending import identity
from .experience import ExperienceApplication, _identifier, _source_available
from .experience_egress import is_on_device_provider
from .experience_recall import RecallReader, discovery_setting, reference, requests_for_task
from ..knowledge.experience_bindings import current_task_binding


def _suggest(app, storage, request_id, case_id, version, *, title=None, excerpt=None,
             excerpt_sources=None, index_hints=None):
    _identifier(request_id, "request ID")
    reference({"case_id": case_id, "version": version})
    owner = storage.paths.project_id
    current = app._evidence(storage.paths).local_projection(storage, case_id, version)
    saved = current.get("use")
    case = storage.open_experience(case_id)
    if case["version"] != version:
        raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select the current project case.")
    if current.get("review", {}).get("status") == "needs_review":
        raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review this use before sharing it.")
    if excerpt is None:
        excerpt = saved["note"] if saved else case["reason"]
    if title is None:
        heading = (saved["question"] if saved else excerpt).strip().splitlines()
        title = heading[0][:160] if heading else case["created_at"]
    if not saved and excerpt and not excerpt_sources:
        pages = [{"seq": event["seq"], "source": index}
                 for event in case["events"] for index, src in enumerate(event["sources"])
                 if src["state"] == "available" and src["kind"] in {"file_content", "document_text", "tool_output"}]
        if len(pages) == 1:
            excerpt_sources = pages
    if index_hints is None and excerpt:
        # A use may describe an entirely new method. Do not inherit the
        # original capture's suggestions when the user reviews that use.
        origin = storage.read_experience_use(case_id, version) if saved else case.get("nomination")
        index_hints = (origin or {}).get("index_hints")
    payload = app._share_payload(
        storage, case_id, version, title, [], None, excerpt, None,
        [c["id"] for c in saved["claims"]] if saved else None,
        index_hints,
        unassigned=True, excerpt_sources=excerpt_sources,
    )

    def check_source(selected):
        if not _source_available(storage, selected):
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected source is unavailable.")

    shared = get_shared_knowledge_storage(storage.paths.state_home, create=True)
    result = shared.prepare_experience_share(owner, request_id, payload, check_source)
    return {k: result[k] for k in ("project_id", "pending_id", "version", "kind", "status", "summary")}


def suggest_opened_case(process, proposal, *, index_hints=None):
    """Recheck the exact project case. Model input cannot assign recipients or publish."""
    if (not isinstance(proposal, dict) or not {"case_id", "version", "title", "excerpt"} <= proposal.keys()
            or proposal.keys() - {"case_id", "version", "title", "excerpt", "excerpt_sources"}
            or not all(isinstance(proposal[key], str) and proposal[key].strip() for key in ("title", "excerpt"))):
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Select an opened project case and propose a title and excerpt.")
    ref = reference({k: proposal[k] for k in ("case_id", "version")})
    opened = next((r for r in requests_for_task(process) if r["operation"] == "open" and r["reference"] == ref), None)
    if not opened:
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Open this case from the current project first.")
    reader = RecallReader(process.bound_storage, process.runtime_preferences.get("effective_provider_id", ""),
                          current_task_binding(process))
    visible = reader.open(ref)
    selected = proposal.get("excerpt_sources")
    if selected is not None:
        pages = [{"seq": s["seq"], "source": s["source"]} for s in visible.get("sources", [])]
        if not isinstance(selected, list) or any(item not in pages for item in selected):
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Use source coordinates shown by open.")
    result = _suggest(reader.app, reader.storage, identity("proposal", opened["request_id"]),
                      **proposal, index_hints=index_hints)
    return {k: result[k] for k in ("pending_id", "version", "status")}


class ExperienceLibrary:
    def __init__(self, app: ExperienceApplication):
        self.app = app

    def page(self, project: str, expected_project_id: str, before: int | None = None) -> dict:
        storage = self.app._scope(project, expected_project_id)
        page = storage.list_experiences(before=before, limit=20)
        items = []
        for row in page["cases"]:
            item = {k: row[k] for k in ("case_id", "version", "created_at", "integrity", "reason")}
            current = self.app._evidence(storage.paths).local_projection(storage, row["case_id"], row["version"])
            saved = current.get("use")
            if saved:
                item.update(reason=saved["note"], question=saved["question"], outcome=saved["outcome"])
            item["needs_review"] = current.get("review", {}).get("status") == "needs_review"
            items.append(item)
        return {"project_id": expected_project_id, "items": items, "next": page["next_before"],
                "discovery": discovery_setting(storage)}

    def suggest(self, project: str, expected_project_id: str, request_id: str, case_id: str, version: str) -> dict:
        return _suggest(self.app, self.app._scope(project, expected_project_id), request_id, case_id, version)

    def outgoing(self, project: str, expected_project_id: str, after: list[str] | None = None) -> dict:
        storage = self.app._scope(project, expected_project_id)
        if after is not None and (not isinstance(after, list) or len(after) != 2
                                  or not all(isinstance(x, str) and len(x) <= 128 for x in after)):
            raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Choose an outgoing page.")
        self.app._clean_removed_sharing(storage)
        shared = get_shared_knowledge_storage(storage.paths.state_home)
        result = shared.outgoing_experiences(expected_project_id, tuple(after or ("", "")), 20) if shared else {
            "items": [], "next": None}
        config = LLMConfigManager.load()
        provider = next((p for p in config["providers"] if p["id"] == config["active_provider"]), None)
        route = None
        if provider and not is_on_device_provider(provider):
            route = {"provider_id": provider["id"], "provider_revision": LLMConfigManager.revision(provider),
                     "model": provider["model_id"], "endpoint": provider["base_url"]}
        return {"project_id": expected_project_id, **result, "route": route}
