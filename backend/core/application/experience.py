"""Owner review, project-bound grants and the local experience read surface."""
from __future__ import annotations

from bisect import bisect_right
from datetime import datetime, timezone
import re
from urllib.parse import urlsplit
from pathlib import Path
from threading import Event, Lock

from backend.core.config import ConfigManager
from backend.core.knowledge import experience_intake as document_index
from backend.core.knowledge import experience_domains as domains
from backend.core.knowledge.experience_bindings import list_bindings, register_binding, select_for_task
from backend.core.knowledge.experience_files import list_documents, open_document
from backend.core.llm_config import LLMConfigManager
from backend.core.storage import StorageReferenceMissing, get_storage, resolve_existing_storage_paths
from backend.core.storage.bindings import get_shared_knowledge_storage
from backend.core.storage.experience_index import normalize_index_contrasts, normalize_index_hints, normalize_index_topics
from backend.core.storage.models import ExperienceError
from backend.core.storage.redaction import redact_for_persistence
from backend.core.storage.repositories.experience_pending import RUN, SHARE, USE, encode, identity
from . import experience_intake as document_review
from .experience_evidence import ExperienceEvidence
from .experience_egress import derive_excerpt, selected_provider

_ACCESS = {"discover", "excerpt", "original"}
_MAX_AUDIENCE = 16
_MAX_ORIGINALS = 16
_PURPOSES = ("summary", "embedding")
_EGRESS_PURPOSES = (*_PURPOSES, "model_read")
_USE_OUTCOMES = ("adopted", "adapted", "rejected", "idea")
_KEEP_RETENTION = object()


def _text(value: str, size: int, name: str, *, required: bool = False) -> str:
    if not isinstance(value, str) or len(value.strip()) > size or (required and not value.strip()):
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", f"Use up to {size} characters for {name}.")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", f"Use valid Unicode for {name}.") from exc
    return redact_for_persistence(value.strip())


def validate_use_edit(patch: dict, *, require_note_text: bool = True) -> dict:
    if not isinstance(patch, dict) or not patch or patch.keys() - {"note", "outcome"}:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Edit the note or outcome on this use draft.")
    changes = dict(patch)
    if "note" in changes:
        changes["note"] = _text(changes["note"], 2000, "use note", required=require_note_text)
    if "outcome" in changes and changes["outcome"] not in _USE_OUTCOMES:
        raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Choose adoption, adaptation, rejection or a saved idea.")
    return changes


def _search_terms(keywords: list[str]) -> list[str]:
    if not isinstance(keywords, list) or len(keywords) > 16:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Use at most 16 approved search terms.")
    return sorted({_text(item, 120, "search term", required=True) for item in keywords})


def _working_draft(kind: str, saved: dict, edits: dict | None) -> dict:
    """Make the send preview from editable fields only, within the saved evidence selection."""
    if edits is None:
        return saved
    if kind == USE:
        return {**saved, **validate_use_edit(edits, require_note_text=False)}
    if not isinstance(edits, dict) or not edits or edits.keys() - saved.keys():
        raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Edit only this candidate's draft fields.")
    draft = {**saved, **edits}
    if kind == RUN:
        first, last = draft["first_seq"], draft["last_seq"]
        if (type(first) is not int or type(last) is not int
                or not saved["first_seq"] <= first <= last <= saved["last_seq"]):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Select events within the reviewed range.")
        draft["reason"] = _text(draft["reason"], 2000, "reason")
    else:
        draft["title"] = _text(draft["title"], 160, "title")
        draft["excerpt"] = _text(draft["excerpt"], 4000, "excerpt")
        draft["keywords"] = _search_terms(draft["keywords"])
    return draft


def _missing_share() -> ExperienceError:
    return ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")


def _identifier(value: str, name: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", value):
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", f"Supply a stable {name}.")
    return value


def _location(item: dict) -> dict:
    if not isinstance(item, dict) or set(item) != {"seq", "source"} or (
        type(item["seq"]) is not int or not 1 <= item["seq"] < 1 << 63
        or type(item["source"]) is not int or item["source"] < 0
    ):
        raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", "Select a source by sequence and source number.")
    return dict(item)


def _use_references(sources: list[dict]) -> list[dict]:
    if not isinstance(sources, list) or not 1 <= len(sources) <= 8:
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Select between 1 and 8 shared materials.")
    selections = {}
    for item in sources:
        if not isinstance(item, dict) or len(item) != 3 or not {"share_id", "version"} <= item.keys():
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Select an exact revision and shared material.")
        reference = {field: _identifier(item[field], field) for field in ("share_id", "version")}
        if "original" in item:
            location = _location(item["original"])
            reference["original"] = [location["seq"], location["source"]]
        elif "claim_id" in item:
            reference["claim_id"] = _identifier(item["claim_id"], "claim ID")
        elif item.get("view") in ("metadata", "excerpt"):
            reference["view"] = item["view"]
        else:
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Select metadata, an excerpt, an original or a claim.")
        key = identity("reference", encode(reference))
        selections[key] = {"id": key, **reference}
    return [selections[key] for key in sorted(selections)]


def _use_claims(claims: list[dict] | None, *, choose_source: bool = False) -> list[dict]:
    if claims is None:
        return []
    if not isinstance(claims, list) or len(claims) > 8:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Write up to 8 claims in this use.")
    selected = {}
    for item in claims:
        required = {"id", "kind", "text"}
        optional = {"evidence", "inspiration", "observation"}
        if not isinstance(item, dict) or not required <= item.keys() or item.keys() - required - optional:
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Supply the claim identity, kind and text.")
        key = _identifier(item["id"], "claim ID")
        kind = item["kind"]
        if key in selected or kind not in ("judgment", "action", "observation"):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Use unique claim IDs and a valid claim kind.")
        claim = {"id": key, "kind": kind, "text": _text(item["text"], 1200, "claim", required=True)}
        for relation in ("evidence", "inspiration"):
            references = item.get(relation, [])
            if not isinstance(references, list) or len(references) > 8:
                raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Link up to 8 selected materials per relation.")
            claim[relation] = sorted({_identifier(ref, "reference ID") for ref in references})
        if "observation" in item:
            observation = item["observation"]
            if not isinstance(observation, dict):
                raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Include the location and local observation conditions.")
            if choose_source and observation.keys() == {"seq", "conditions"}:
                location = {"seq": _location({"seq": observation["seq"], "source": 0})["seq"]}
            elif observation.keys() == {"seq", "source", "conditions"}:
                location = _location({name: observation[name] for name in ("seq", "source")})
            else:
                raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Include the location and local observation conditions.")
            claim["observation"] = {
                **location,
                "conditions": _text(observation["conditions"], 1200, "observation conditions", required=True),
            }
        elif kind in ("action", "observation"):
            raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Attach actual local output for a recorded action or observation.")
        selected[key] = claim
    return [selected[key] for key in sorted(selected)]


def nominate_use(storage, selection: dict, reason: str, nomination: dict, use: dict, *,
                 resolve_reference, index_hints=None) -> dict:
    if not isinstance(use, dict) or use.keys() != {"question", "outcome", "sources", "claims"}:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Give the current question, outcome, sources and claims.")
    question = _text(use["question"], 1000, "current question", required=True)
    outcome = use["outcome"]
    if outcome not in _USE_OUTCOMES:
        raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Choose adoption, adaptation, rejection or a saved idea.")
    sources = use["sources"]
    if not isinstance(sources, list) or not 1 <= len(sources) <= 8:
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Select between 1 and 8 shared materials.")
    by_label = {}
    for source in sources:
        if not isinstance(source, dict) or not {"id", "recall_ref"} <= source.keys() <= {"id", "recall_ref", "claim_id"}:
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Copy use_source from an opened experience.")
        label = _identifier(source.get("id"), "source label")
        if label in by_label:
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Give each source a unique label.")
        label_ref = _identifier(source["recall_ref"], "recall reference")
        claim = _identifier(source["claim_id"], "claim ID") if "claim_id" in source else None
        selected = resolve_reference(label_ref, claim)
        by_label[label] = _use_references([selected])[0]
    claims = _use_claims(use["claims"], choose_source=True)
    if not claims:
        raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Record a claim about what changed in this project.")
    for claim in claims:
        for relation in ("inspiration", "evidence"):
            if any(label not in by_label for label in claim[relation]):
                raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Link claims to the selected source labels.")
            claim[relation] = sorted({by_label[label]["id"] for label in claim[relation]})
    if not any(claim["inspiration"] or claim["evidence"] for claim in claims):
        raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Explain how at least one shared source affected the work.")
    references = {reference["id"]: reference for reference in by_label.values()}
    evidence = ExperienceEvidence(storage.paths.state_home, _active_workspaces())
    for reference in references.values():
        evidence.verify_current(storage.paths.project_id, reference)
    draft = {"outcome": outcome, "note": _text(reason, 240, "use outcome", required=True), "claims": claims}
    if index_hints:
        draft["index_hints"] = index_hints
    return storage.prepare_experience_use_draft(selection, question, list(references.values()), draft, nomination)


def _active_workspaces() -> set[str]:
    result = set()
    for item in ConfigManager.load().projects:
        if item.archived or not item.workspace_path:
            continue
        try:
            result.add(str(Path(item.workspace_path).resolve()))
        except (OSError, ValueError):
            continue
    return result


def _verify_source(storage, payload: dict) -> None:
    try:
        case = storage.open_experience(payload["case_id"])
        if case["version"] != payload["case_version"]:
            raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select sources from the current case version.")
        for sequence, index in payload["originals"] + payload.get("excerpt_sources", []):
            storage.read_experience_source(case["case_id"], sequence, index)
    except StorageReferenceMissing as exc:
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected original is unavailable.") from exc


def _source_available(storage, payload: dict) -> bool:
    return storage.experience_case_discoverability(payload["case_id"], payload["case_version"]) != "unavailable"


class ExperienceApplication:
    def __init__(self, project_lookup, *, on_pending=None, stop_event=None):
        self._project_lookup = project_lookup
        self._maintenance_after = ""
        self._intake_lock = Lock()
        self._intake_stop = stop_event if stop_event is not None else Event()
        self._on_pending = on_pending or (lambda _project, _project_id: None)

    def _paths(self, project: str, expected_project_id: str):
        if not isinstance(project, str) or not isinstance(expected_project_id, str) or not expected_project_id:
            raise ExperienceError("EXPERIENCE_PROJECT_REQUIRED", "Select a registered project and its current identity.")
        _, configured = self._project_lookup(project)
        if configured.archived:
            raise ExperienceError("EXPERIENCE_PROJECT_ARCHIVED", "This project is archived.")
        paths = resolve_existing_storage_paths(configured.workspace_path)
        if paths is None or paths.project_id != expected_project_id:
            raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "Enter the project and read its current identity.")
        return paths

    def _scope(self, project: str, expected_project_id: str):
        paths = self._paths(project, expected_project_id)
        runtime = get_storage(paths.workspace)
        if runtime.paths.project_id != paths.project_id or runtime.paths.state_home != paths.state_home:
            raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "The project storage binding changed.")
        return runtime

    def capture_prepare(self, project: str, expected_project_id: str, trace_id: str,
                        first_seq: int, last_seq: int, reason: str = "") -> dict:
        return self._scope(project, expected_project_id).prepare_experience(trace_id, first_seq, last_seq, reason)

    def domains_list(self, project: str, expected_project_id: str) -> dict:
        return domains.list_domains(self._scope(project, expected_project_id))

    def domains_register(self, project: str, expected_project_id: str, domain_id: str, root: str,
                         expected_revision: str | None, order: int = 100) -> dict:
        return domains.register(self._scope(project, expected_project_id), domain_id, root, order, expected_revision)

    def domains_revoke(self, project: str, expected_project_id: str, domain_id: str,
                       expected_revision: str) -> dict:
        return domains.revoke(self._scope(project, expected_project_id), domain_id, expected_revision)

    def domains_egress(self, project: str, expected_project_id: str, domain_id: str, path: str, file_id: str,
                       version: str, provider_id: str, provider_revision: str, allow: bool,
                       expected_revision: str | None) -> dict:
        return domains.configure_egress(self._scope(project, expected_project_id), domain_id=domain_id,
                                        path=path, file_id=file_id, version=version, provider_id=provider_id,
                                        provider_revision=provider_revision, allow=allow, expected_revision=expected_revision)

    def files_list(self, project: str, expected_project_id: str, directory: str = ".",
                   domain_id: str | None = None) -> dict:
        if domain_id is not None:
            return domains.list_files(self._scope(project, expected_project_id), domain_id, directory)
        return list_documents(self._paths(project, expected_project_id).workspace, directory)

    def files_open(self, project: str, expected_project_id: str, path: str,
                   directory: str = ".", version: str | None = None, domain_id: str | None = None) -> dict:
        if domain_id is not None:
            return domains.read_file(self._scope(project, expected_project_id), domain_id, path, version)
        document = open_document(self._paths(project, expected_project_id).workspace, directory, path, version)
        return {**document.metadata(), "text": document.text}

    def files_capture(self, project: str, expected_project_id: str, path: str, version: str, reason: str,
                      directory: str = ".", domain_id: str | None = None) -> dict:
        if not isinstance(version, str) or not version:
            raise ExperienceError("EXPERIENCE_FILE_VERSION_CHANGED", "Select the exact file version to retain.")
        storage = self._scope(project, expected_project_id)
        if domain_id is not None:
            metadata = domains.read_file(storage, domain_id, path, version)
            body = metadata.pop("text")
            return storage.capture_experience_document(metadata, body, _text(reason, 2000, "capture reason"))
        document = open_document(storage.paths.workspace, directory, path, version)
        return storage.capture_experience_document(document.metadata(), document.text,
                                                   _text(reason, 2000, "capture reason"))

    def intake_status(self, project: str, expected_project_id: str, after: str = "", limit: int = 50) -> dict:
        return document_review.status(self._scope(project, expected_project_id), after, limit)

    def intake_configure(self, project: str, expected_project_id: str, directories: list[str]) -> dict:
        if not self._intake_lock.acquire(blocking=False):
            raise ExperienceError("EXPERIENCE_INTAKE_BUSY", "A document batch is in progress. Try again shortly.")
        try:
            storage = self._scope(project, expected_project_id)
            return {"project_id": expected_project_id,
                    "workspace": str(storage.paths.workspace),
                    "directories": document_index.configure_directories(storage, directories)}
        finally:
            self._intake_lock.release()

    def intake_preview(self, project: str, expected_project_id: str, provider_id: str,
                       provider_revision: str) -> dict:
        return document_review.preview(self._scope(project, expected_project_id), provider_id, provider_revision)

    def intake_review(self, project: str, expected_project_id: str, provider_id: str,
                      provider_revision: str, approval_id: str, approved: bool) -> dict:
        if approved is not True or not isinstance(approval_id, str) or not approval_id:
            raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "Approve the displayed document input, purpose and model.")
        if not self._intake_lock.acquire(blocking=False):
            raise ExperienceError("EXPERIENCE_INTAKE_BUSY", "A document batch is in progress. Try again shortly.")
        try:
            storage = self._scope(project, expected_project_id)
            ref, state = document_index.load_inventory(storage)
            checked = document_review.review(
                storage, ref, state, selected_provider(provider_id, provider_revision), self._intake_stop,
                approval_id=approval_id, approved=True,
                validate_project=lambda: self._paths(project, expected_project_id),
            )
            nominated = document_review.publish_selected(
                storage, self._intake_stop, lambda owner: self._on_pending(project, owner),
            )
            return {"project_id": expected_project_id, "sections_reviewed": checked, "nominated": nominated}
        finally:
            self._intake_lock.release()

    def scan_project_documents(self, project: str, workspace: str) -> int | None:
        """Run one bounded unit of background work. Return the next delay."""
        if not self._intake_lock.acquire(blocking=False):
            return 5
        try:
            try:
                _, configured = self._project_lookup(project)
            except Exception as exc:
                if getattr(exc, "code", None) == "PROJECT_NOT_FOUND":
                    return None
                raise
            if configured.archived or Path(configured.workspace_path).resolve() != Path(workspace).resolve():
                return None
            storage = get_storage(workspace)
            owner = storage.paths.project_id

            def current():
                self._paths(project, owner)

            def notify(owner):
                self._on_pending(project, owner)

            current()
            document_review.publish_selected(storage, self._intake_stop, notify)
            ref, previous = document_index.load_inventory(storage)
            state = document_index.scan(storage, previous, self._intake_stop)
            if self._intake_stop.is_set():
                return None
            current()
            ref = document_index.save_inventory(storage, ref, state)
            provider = document_review.local_provider() if document_review.has_sections(state, "unexamined") else None
            if provider and not document_review.has_sections(state, "selected"):
                checked = document_review.review(storage, ref, state, provider, self._intake_stop,
                                                 validate_project=current)
                current()
                document_review.publish_selected(storage, self._intake_stop, notify)
                if checked:
                    return 5
            return 5 if any(file["state"] == "unexamined" for file in state["files"].values()) else 60
        finally:
            self._intake_lock.release()

    def binding_register(self, project: str, expected_project_id: str, binding_id: str, target_path: str,
                         expected_version: str | None = None, sample_path: str | None = None,
                         check: dict | None = None, experience_sources: list[dict] | None = None) -> dict:
        return register_binding(self._scope(project, expected_project_id), binding_id, target_path,
                                expected_version=expected_version, sample_path=sample_path, check=check,
                                experience_sources=experience_sources)

    def binding_list(self, project: str, expected_project_id: str, after: str = "", limit: int = 30) -> dict:
        return list_bindings(self._scope(project, expected_project_id), after, limit)

    def bind_task(self, project: str, expected_project_id: str, selection: dict, task_id: str) -> dict:
        return select_for_task(self._scope(project, expected_project_id), selection, task_id)

    def case_configure(self, project: str, expected_project_id: str, case_id: str, version: str,
                       *, cold: bool | None = None, retain_until=_KEEP_RETENTION) -> dict:
        if cold is not None and type(cold) is not bool:
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Choose an active or cold experience.")
        update_deadline = retain_until is not _KEEP_RETENTION
        if update_deadline and retain_until is not None:
            try:
                if not isinstance(retain_until, str) or len(retain_until) > 40:
                    raise ValueError
                deadline = datetime.fromisoformat(retain_until)
                if deadline.tzinfo is None:
                    raise ValueError
                retain_until = deadline.astimezone(timezone.utc).isoformat()
            except (ValueError, OverflowError) as exc:
                raise ExperienceError("EXPERIENCE_RETENTION_INVALID", "Specify a deadline with a time zone.") from exc
        storage = self._scope(project, expected_project_id)
        return storage.configure_experience_lifetime(case_id, version, cold, retain_until if update_deadline else None,
                                                    update_deadline=update_deadline)

    def case_delete(self, project: str, expected_project_id: str, case_id: str, version: str) -> dict:
        storage = self._scope(project, expected_project_id)
        result = storage.remove_experience(case_id, version)
        self._clean_removed_sharing(storage, case_id=case_id)
        return result

    @staticmethod
    def _clean_removed_sharing(storage, *, case_id: str | None = None) -> None:
        case_ids = storage.removed_experience_sharing(case_id)
        if not case_ids:
            return
        shared = get_shared_knowledge_storage(storage.paths.state_home)
        for case_id in case_ids:
            if shared is not None:
                shared.forget_experience_views(storage.paths.project_id, case_id)
            storage.mark_experience_sharing_cleaned(case_id)

    def maintain(self) -> None:
        """Advance the existing retention/GC policy for a bounded slice of registered stores."""
        workspaces = sorted({project.workspace_path for project in ConfigManager.load().projects
                             if project.workspace_path})
        start = bisect_right(workspaces, self._maintenance_after)
        page = (workspaces[start:] + workspaces[:start])[:4]
        homes = set()
        for workspace in page:
            try:
                paths = resolve_existing_storage_paths(workspace)
            except FileNotFoundError:
                continue
            if paths is None or not paths.state_db.is_file():
                continue
            storage = get_storage(paths.workspace)
            if storage.paths.project_id != paths.project_id or storage.paths.state_home != paths.state_home:
                continue
            storage.maintain_cas()
            self._clean_removed_sharing(storage)
            homes.add(paths.state_home)
        for home in homes:
            shared = get_shared_knowledge_storage(home)
            if shared is not None:
                shared.expire_experience_share_drafts()
        if page:
            # A retry must revisit the failed slice, including shared cleanup.
            self._maintenance_after = page[-1]

    def pending_list(self, project: str, expected_project_id: str) -> dict:
        runtime = self._scope(project, expected_project_id)
        self._clean_removed_sharing(runtime)
        shared = get_shared_knowledge_storage(runtime.paths.state_home)
        items = runtime.list_experience_pending(expected_project_id, RUN)
        items += runtime.list_experience_pending(expected_project_id, USE, lambda candidate: "draft" in candidate)
        if shared is not None:
            items += shared.list_experience_pending(expected_project_id, SHARE,
                                                    lambda candidate: _source_available(runtime, candidate))
        items.sort(key=lambda item: item["created_at"], reverse=True)
        return {"project_id": expected_project_id, "items": items}

    @staticmethod
    def _pending_store(runtime, pending_id: str):
        if isinstance(pending_id, str) and re.fullmatch(r"(?:run|use)_[a-f0-9]{64}", pending_id):
            return runtime
        if isinstance(pending_id, str) and re.fullmatch(r"share_[a-f0-9]{64}", pending_id):
            shared = get_shared_knowledge_storage(runtime.paths.state_home)
            if shared is not None:
                return shared
        raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No such pending experience in this project.")

    def pending_open(self, project: str, expected_project_id: str, pending_id: str, version: str) -> dict:
        runtime = self._scope(project, expected_project_id)
        store = self._pending_store(runtime, pending_id)
        if store is runtime and pending_id.startswith("run_"):
            result = runtime.open_experience_capture(pending_id, version)
            return self._use_parent_preview(runtime, result) if result["kind"] == USE else result
        self._clean_removed_sharing(runtime)
        result = store.open_experience_pending(expected_project_id, pending_id, version)
        if result["status"] == "pending":
            candidate = result["candidate"]
            if store is runtime and "draft" not in candidate:
                raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "Open this candidate through experience use.")
            if store is not runtime and not _source_available(runtime, candidate):
                raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected source is unavailable.")
            case = runtime.open_experience(candidate["case_id"])
            if case["version"] != candidate["case_version"]:
                raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select the exact case version.")
            result["preview"] = case
            if store is not runtime and candidate.get("claim_ids"):
                projection = self._evidence(runtime.paths).local_projection(
                    runtime, candidate["case_id"], candidate["case_version"])
                result["selected_claims"] = [
                    claim for claim in projection.get("use", {}).get("claims", ())
                    if claim["id"] in candidate["claim_ids"]
                ]
        return self._use_parent_preview(runtime, result) if store is runtime else result

    def _use_parent_preview(self, runtime, result: dict) -> dict:
        if result["status"] != "pending":
            return result
        evidence = self._evidence(runtime.paths)
        parents = []
        for reference in result["candidate"]["sources"]:
            parent = {key: reference[key] for key in ("id", "share_id")}
            try:
                evidence.verify_current(runtime.paths.project_id, reference)
                view, _, _ = evidence.binding(runtime.paths.project_id, reference["share_id"], reference["version"])
            except ExperienceError as exc:
                if exc.code not in {"EXPERIENCE_SOURCE_UNAVAILABLE", "EXPERIENCE_SHARE_NOT_FOUND",
                                    "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED"}:
                    raise
                parent["available"] = False
            else:
                parent.update(title=view["title"], available=True)
            parents.append(parent)
        return {**result, "parents": parents}

    def pending_source(self, project: str, expected_project_id: str, pending_id: str, version: str,
                       seq: int, source: int, offset: int = 0) -> dict:
        runtime = self._scope(project, expected_project_id)
        store = self._pending_store(runtime, pending_id)
        if store is runtime and pending_id.startswith("run_"):
            return runtime.read_experience_capture_source(pending_id, version, seq, source, offset)
        entry = store.open_experience_pending(expected_project_id, pending_id, version)
        if entry["status"] != "pending":
            raise ExperienceError("EXPERIENCE_PENDING_INACTIVE", "This experience candidate is no longer pending.")
        candidate = entry["candidate"]
        if store is runtime and "draft" not in candidate:
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "Open this candidate through experience use.")
        page = runtime.read_experience_source(candidate["case_id"], seq, source, offset)
        if page["version"] != candidate["case_version"]:
            raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select the exact case version.")
        return page

    def pending_revise(self, project: str, expected_project_id: str, pending_id: str,
                       version: str, patch: dict) -> dict:
        runtime = self._scope(project, expected_project_id)
        store = self._pending_store(runtime, pending_id)
        if store is runtime:
            entry = store.open_experience_pending(expected_project_id, pending_id, version)
            if entry["kind"] == USE:
                return runtime.revise_experience_use_draft(pending_id, version, validate_use_edit(patch))
        fields = {"first_seq", "last_seq", "reason"} if store is runtime else {
            "title", "excerpt", "keywords", "audience", "originals", "claim_ids", "index_hints", "excerpt_sources"}
        if not isinstance(patch, dict) or not patch or set(patch) - fields:
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Edit only fields on the selected candidate.")
        if store is runtime:
            return store.revise_experience_capture(pending_id, version, patch)
        entry = self.pending_open(project, expected_project_id, pending_id, version)
        if entry["status"] != "pending":
            raise ExperienceError("EXPERIENCE_PENDING_INACTIVE", "This experience candidate is no longer pending.")
        candidate = entry["candidate"]
        draft = {field: candidate[field] for field in fields if field in candidate}
        for field in ("originals", "excerpt_sources"):
            if field in candidate:
                draft[field] = [{"seq": seq, "source": index} for seq, index in candidate[field]]
        draft.update(patch)
        if not draft.get("excerpt"):
            draft.pop("excerpt_sources", None)
            draft.pop("index_hints", None)
            audience = draft.get("audience")
            if isinstance(audience, list) and all(isinstance(grant, dict) and grant.get("access") == "discover"
                                                  for grant in audience):
                draft.pop("claim_ids", None)
                draft.pop("originals", None)
        elif draft.get("excerpt_sources") in (None, []):
            # Downgrading original access must not erase the excerpt's provenance.
            dependencies = candidate.get("excerpt_sources") or (candidate["originals"] if candidate["excerpt"] else [])
            if dependencies:
                draft["excerpt_sources"] = [{"seq": seq, "source": index} for seq, index in dependencies]
        payload = self._share_payload(runtime, candidate["case_id"], candidate["case_version"],
                                      **draft, unassigned=True)
        return store.revise_experience_share(expected_project_id, pending_id, version, payload,
                                             lambda selected: _verify_source(runtime, selected))

    def pending_btw_context(self, project: str, expected_project_id: str, pending_id: str, version: str,
                            working_draft: dict | None = None) -> dict:
        runtime = self._scope(project, expected_project_id)
        review = self.pending_open(project, expected_project_id, pending_id, version)
        if review["status"] != "pending":
            raise ExperienceError("EXPERIENCE_PENDING_INACTIVE", "This experience candidate is no longer pending.")
        config = LLMConfigManager.load()
        provider_id = config.get("active_provider")
        active = next((item for item in config["providers"] if item["id"] == provider_id), None)
        if active is None:
            raise ExperienceError("EXPERIENCE_PROVIDER_REQUIRED", "Choose a configured model for BTW.")
        revision = LLMConfigManager.revision(active)
        selected_provider(provider_id, revision)
        candidate = review["candidate"]
        if review["kind"] == USE:
            saved = candidate["draft"]
            draft = _working_draft(USE, {field: saved[field] for field in ("note", "outcome")}, working_draft)
            claims = [{key: claim[key] for key in ("kind", "text", "observation") if key in claim}
                      for claim in saved["claims"]]
            provenance = {"question": candidate["question"], "claims": claims}
            locations = dict.fromkeys((claim["observation"]["seq"], claim["observation"]["source"])
                                      for claim in claims if "observation" in claim)
            evidence = []
            for seq, source in locations:
                page = self.pending_source(project, expected_project_id, pending_id, version, seq, source)
                evidence.append({"seq": seq, "source": source, "excerpt": str(page.get("text") or "")[:600]})
        elif review["kind"] == RUN:
            preview = review["preview"]
            draft = _working_draft(RUN, {"first_seq": candidate["first_seq"], "last_seq": candidate["last_seq"],
                                         "reason": preview["reason"]}, working_draft)
            evidence, provenance = runtime.read_experience_capture_evidence(
                pending_id, version, first_seq=draft["first_seq"], last_seq=draft["last_seq"])
        else:
            draft = _working_draft(SHARE, {field: candidate[field] for field in ("title", "excerpt", "keywords")},
                                   working_draft)
            evidence = []
            for seq, source in candidate["originals"][:4]:
                page = runtime.read_experience_source(candidate["case_id"], seq, source)
                if page["version"] != candidate["case_version"]:
                    raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select the exact case version.")
                evidence.append({"seq": seq, "source": source, "excerpt": str(page.get("text") or "")[:600]})
            provenance = {key: candidate[key] for key in ("case_id", "case_version")}
            if "nomination" in review["preview"]:
                provenance["nomination"] = review["preview"]["nomination"]
        context = {"kind": review["kind"], "draft": draft, "evidence": evidence, "provenance": provenance}
        return {"project_id": expected_project_id, "pending_id": pending_id, "version": version,
                "provider_id": provider_id, "provider_revision": revision,
                "model": active["model_id"], "service": urlsplit(active["base_url"]).hostname, "context": context,
                "context_id": identity("experience_review", expected_project_id, pending_id, version,
                                       provider_id, revision, encode(context))}

    def pending_resolve(self, project: str, expected_project_id: str, pending_id: str,
                        version: str, action: str) -> dict:
        if action not in ("accept", "discard"):
            raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Choose accept or discard for this candidate.")
        runtime = self._scope(project, expected_project_id)
        store = self._pending_store(runtime, pending_id)
        if store is runtime:
            entry = runtime.open_experience_pending(expected_project_id, pending_id, version)
            if entry["kind"] == USE:
                if entry["status"] == "pending":
                    if "draft" not in entry["candidate"]:
                        raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "Open this candidate through experience use.")
                    if action == "accept":
                        self._verify_use_sources(runtime, entry["candidate"]["sources"])
                return runtime.resolve_experience_use(pending_id, version, {"action": action})
            return runtime.resolve_experience_capture(pending_id, version, action)

        def verify(payload):
            if not payload["audience"]:
                raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", "Choose receiving projects before sharing.")
            if payload["workspace"] != str(runtime.paths.workspace):
                raise ExperienceError("EXPERIENCE_PROJECT_CHANGED", "The case's workspace binding changed.")
            _verify_source(runtime, payload)
            for grant in payload["audience"]:
                self._audience_paths(grant, runtime)
            self._evidence(runtime.paths).verify_publication(payload, expected_project_id)

        return store.resolve_experience_share(expected_project_id, pending_id, version, action, verify)

    def _audience_paths(self, grant: dict, owner):
        paths = self._paths(grant["project"], grant["project_id"])
        if paths.state_home != owner.paths.state_home or paths.project_id == owner.paths.project_id:
            raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", "Choose another project in the same profile.")
        return paths

    def share_prepare(self, project: str, expected_project_id: str, request_id: str,
                      case_id: str, case_version: str, title: str, audience: list[dict],
                      keywords: list[str] | None = None, excerpt: str = "",
                      originals: list[dict] | None = None, claim_ids: list[str] | None = None,
                      index_hints: list[dict] | None = None, excerpt_sources: list[dict] | None = None) -> dict:
        _identifier(request_id, "request ID")
        runtime = self._scope(project, expected_project_id)
        payload = self._share_payload(runtime, case_id, case_version, title, audience, keywords, excerpt,
                                      originals, claim_ids, index_hints, excerpt_sources)
        shared = get_shared_knowledge_storage(runtime.paths.state_home, create=True)

        def confirm_source(selected):
            if not _source_available(runtime, selected):
                raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected source is unavailable.")

        return shared.prepare_experience_share(expected_project_id, request_id, payload, confirm_source)

    def _share_payload(self, runtime, case_id: str, case_version: str, title: str, audience: list[dict],
                       keywords: list[str] | None = None, excerpt: str = "",
                       originals: list[dict] | None = None, claim_ids: list[str] | None = None,
                       index_hints: list[dict] | None = None, excerpt_sources: list[dict] | None = None,
                       *, unassigned: bool = False) -> dict:
        title = _text(title, 160, "title", required=True)
        excerpt = _text(excerpt, 4000, "excerpt")
        if keywords is None:
            keywords = []
        terms = _search_terms(keywords)
        if not isinstance(audience, list) or len(audience) > _MAX_AUDIENCE or (not audience and not unassigned):
            raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", f"Select up to {_MAX_AUDIENCE} receiving projects.")
        grants: dict[str, dict] = {}
        for grant in audience:
            if (not isinstance(grant, dict) or set(grant) != {"project", "project_id", "access"}
                    or not isinstance(grant["access"], str) or grant["access"] not in _ACCESS):
                raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", "Select discover, excerpt or original for each project.")
            paths = self._audience_paths(grant, runtime)
            if paths.project_id in grants:
                raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", "Select each receiving project once.")
            grants[paths.project_id] = dict(grant)
        access = {grant["access"] for grant in grants.values()} or {"excerpt"}
        if (grants and "excerpt" in access and not excerpt) or (access == {"discover"} and excerpt):
            raise ExperienceError("EXPERIENCE_EXCERPT_INVALID", "Supply an approved excerpt only for an authorized audience.")
        selected = self._originals(originals)
        if bool(selected) != ("original" in access):
            raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", "Select the exact originals that the audience may read.")
        payload = {
            "workspace": str(runtime.paths.workspace), "case_id": case_id, "case_version": case_version,
            "title": title, "keywords": terms, "excerpt": excerpt,
            "originals": selected, "audience": [grants[key] for key in sorted(grants)],
        }
        dependencies = self._originals(excerpt_sources)
        if dependencies:
            if not excerpt:
                raise ExperienceError("EXPERIENCE_EXCERPT_INVALID", "Select an excerpt for these evidence references.")
            payload["excerpt_sources"] = dependencies
        _verify_source(runtime, payload)
        if claim_ids is not None and (not isinstance(claim_ids, list) or len(claim_ids) > 8):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Select up to 8 claims from this case.")
        claims = sorted({_identifier(claim, "claim ID") for claim in (claim_ids or [])})
        use = runtime.read_experience_use(case_id, case_version) if claims or excerpt else None
        available = {claim["id"] for claim in use["claims"]} if use else set()
        if claims and (access == {"discover"} or not set(claims) <= available):
            raise ExperienceError("EXPERIENCE_CLAIM_NOT_FOUND", "Select claims in this case and give recipients read access.")
        if excerpt and available and not claims:
            raise ExperienceError("EXPERIENCE_CLAIM_REQUIRED", "Select the recorded claims supporting this excerpt.")
        if claims:
            payload["claim_ids"] = claims
        hints = normalize_index_hints(index_hints)
        if hints:
            if not excerpt:
                raise ExperienceError("EXPERIENCE_INDEX_INVALID", "Share a read-authorized excerpt with its search hints.")
            payload["index_hints"] = hints
        return payload

    @staticmethod
    def _originals(originals: list[dict] | None) -> list[list[int]]:
        if originals is None:
            return []
        if not isinstance(originals, list) or len(originals) > _MAX_ORIGINALS:
            raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", f"Select up to {_MAX_ORIGINALS} original sources.")
        selected = set()
        for item in originals:
            if (not isinstance(item, dict) or set(item) != {"seq", "source"}
                    or type(item["seq"]) is not int or item["seq"] < 1
                    or type(item["source"]) is not int or item["source"] < 0):
                raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", "Select sources by event sequence and source number.")
            selected.add((item["seq"], item["source"]))
        return [list(source) for source in sorted(selected)]

    def share_revoke(self, project: str, expected_project_id: str, share_id: str, version: str,
                     target_project_id: str | None = None) -> dict:
        if target_project_id is not None and (not isinstance(target_project_id, str)
                or not re.fullmatch(r"[0-9a-f-]{36}", target_project_id)):
            raise ExperienceError("EXPERIENCE_AUDIENCE_INVALID", "Select the receiving project by identity.")
        runtime = self._scope(project, expected_project_id)
        shared = get_shared_knowledge_storage(runtime.paths.state_home)
        if shared is None or not isinstance(share_id, str):
            raise _missing_share()
        return shared.revoke_experience_share(expected_project_id, share_id, version, target_project_id)

    def recall_status(self, project: str, expected_project_id: str) -> dict:
        from .experience_recall import discovery_setting
        return {"project_id": expected_project_id, **discovery_setting(self._scope(project, expected_project_id))}

    def recall_configure(self, project: str, expected_project_id: str, enabled: bool,
                         expected_version: str | None = None) -> dict:
        from .experience_recall import configure_discovery
        settings = configure_discovery(self._scope(project, expected_project_id), enabled, expected_version)
        return {"project_id": expected_project_id, **settings}

    def shared_search(self, project: str, expected_project_id: str, query: str = "", limit: int = 10,
                      include_cold: bool = False, relation: str = "", topics: list[str] | tuple[str, ...] | None = None,
                      contrasts=None) -> dict:
        if (not isinstance(query, str) or len(query) > 1000 or type(limit) is not int or not 1 <= limit <= 50
                or type(include_cold) is not bool or not isinstance(relation, str) or len(relation) > 240):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Use a short query and request up to 50 matches.")
        paths = self._paths(project, expected_project_id)
        evidence = self._evidence(paths)
        shared = evidence.shared
        selected_topics = normalize_index_topics(topics)
        selected_contrasts = normalize_index_contrasts(contrasts)
        return {"items": shared.search_shared_experiences(expected_project_id, query, limit,
                                                          evidence.active_workspaces, evidence.source_state,
                                                          model_discoverable=evidence.locally_discoverable,
                                                          include_cold=include_cold, relation=relation,
                                                          topics=selected_topics, contrasts=selected_contrasts)
                if shared is not None else []}

    def shared_open(self, project: str, expected_project_id: str, share_id: str, version: str) -> dict:
        paths = self._paths(project, expected_project_id)
        return self._shared_view(paths, expected_project_id, share_id, version)

    @staticmethod
    def _shared_view(paths, viewer: str, share_id: str, version: str) -> dict:
        if not isinstance(share_id, str) or not isinstance(version, str):
            raise _missing_share()
        evidence = ExperienceApplication._evidence(paths)
        view, payload, owner = evidence.binding(viewer, share_id, version)
        reviews = evidence.shared_reviews(view, payload, owner)
        shared = evidence.shared
        if shared is None:
            raise _missing_share()
        approved = shared.read_shared_experience(viewer, share_id, version, _active_workspaces())
        if view["access"] != approved["access"]:
            raise _missing_share()
        state = evidence.source_state(payload, owner)
        if state == "unavailable":
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected source is unavailable.")
        if state == "cold":
            approved["cold"] = True
        if reviews.get("review", {}).get("status") == "needs_review":
            approved.pop("excerpt", None)
            approved.pop("index_hints", None)
        return {**approved, **reviews}

    @staticmethod
    def _evidence(paths) -> ExperienceEvidence:
        return ExperienceEvidence(paths.state_home, _active_workspaces())

    def _verify_use_sources(self, runtime, references) -> None:
        evidence = self._evidence(runtime.paths)
        for reference in references:
            evidence.verify_current(runtime.paths.project_id, reference)

    def use_prepare(self, project: str, expected_project_id: str, request_id: str, trace_id: str,
                    question: str, sources: list[dict]) -> dict:
        runtime = self._scope(project, expected_project_id)
        payload = {"trace_id": _identifier(trace_id, "local trace ID"),
                   "question": _text(question, 1000, "current question", required=True),
                   "sources": _use_references(sources)}

        return runtime.prepare_experience_use(_identifier(request_id, "request ID"), payload,
                                              lambda references: self._verify_use_sources(runtime, references))

    def use_list(self, project: str, expected_project_id: str) -> dict:
        runtime = self._scope(project, expected_project_id)
        return {"project_id": expected_project_id, "items": runtime.list_experience_pending(expected_project_id, USE)}

    @staticmethod
    def _use_id(pending_id: str) -> str:
        if not isinstance(pending_id, str) or not re.fullmatch(r"(?:run|use)_[a-f0-9]{64}", pending_id):
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No such pending use in this project.")
        return pending_id

    def use_open(self, project: str, expected_project_id: str, pending_id: str, version: str) -> dict:
        runtime = self._scope(project, expected_project_id)
        result = runtime.open_experience_pending(expected_project_id, self._use_id(pending_id), version)
        if result["kind"] != USE:
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No such pending use in this project.")
        return result

    def use_resolve(self, project: str, expected_project_id: str, pending_id: str, version: str,
                    action: str, outcome: str = "", note: str = "", first_seq: int | None = None,
                    last_seq: int | None = None, claims: list[dict] | None = None) -> dict:
        if action not in ("accept", "discard"):
            raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Choose accept or discard for this use.")
        decision = {"action": action}
        if action == "accept":
            if outcome not in _USE_OUTCOMES:
                raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Choose adoption, adaptation, rejection or a saved idea.")
            decision.update(outcome=outcome, note=_text(note, 2000, "use outcome", required=True),
                            first_seq=first_seq, last_seq=last_seq, claims=_use_claims(claims))
        runtime = self._scope(project, expected_project_id)
        pending_id = self._use_id(pending_id)
        if action == "accept":
            entry = runtime.open_experience_pending(expected_project_id, pending_id, version)
            if entry["status"] == "pending" and entry["kind"] == USE:
                self._verify_use_sources(runtime, entry["candidate"]["sources"])
        return runtime.resolve_experience_use(pending_id, version, decision)

    def use_read(self, project: str, expected_project_id: str, case_id: str, version: str) -> dict:
        runtime = self._scope(project, expected_project_id)
        use = runtime.read_experience_use(case_id, version)
        if use is None:
            raise ExperienceError("EXPERIENCE_USE_NOT_FOUND", "This case has no saved shared-material use.")
        return self._evidence(runtime.paths).local_use(runtime.paths, case_id, version, use)

    def correct(self, project: str, expected_project_id: str, case_id: str, version: str,
                selection: dict, reason: str) -> dict:
        if isinstance(selection, dict) and set(selection) == {"claim_id"}:
            selected = {"claim_id": _identifier(selection["claim_id"], "claim ID")}
        else:
            selected = _location(selection)
        return self._scope(project, expected_project_id).record_experience_correction(
            case_id, version, selected, _text(reason, 2000, "correction", required=True),
        )

    def replay(self, project: str, expected_project_id: str, case_id: str, version: str) -> dict:
        return self._scope(project, expected_project_id).replay_experience(case_id, version)

    def shared_replay(self, project: str, expected_project_id: str, share_id: str, version: str) -> dict:
        evidence = self._evidence(self._paths(project, expected_project_id))
        view, payload, owner = evidence.binding(expected_project_id, share_id, version)
        if view["access"] != "original":
            raise _missing_share()
        sequences = {seq for seq, source in payload["originals"] if source == 0}
        replay = evidence.owner_storage(payload["workspace"], owner).replay_experience(
            payload["case_id"], payload["case_version"], sequences,
        )
        if self._evidence(self._paths(project, expected_project_id)).binding(
            expected_project_id, share_id, version,
        )[0]["access"] != "original":
            raise _missing_share()
        return replay

    def shared_source(self, project: str, expected_project_id: str, share_id: str, version: str,
                      seq: int, source: int, offset: int = 0) -> dict:
        paths = self._paths(project, expected_project_id)
        shared = get_shared_knowledge_storage(paths.state_home)
        if (shared is None or not isinstance(share_id, str) or not isinstance(version, str)
                or type(seq) is not int or type(source) is not int):
            raise _missing_share()
        active = _active_workspaces()
        binding = shared.read_shared_experience(expected_project_id, share_id, version, active, original=(seq, source))
        try:
            owner = resolve_existing_storage_paths(binding["workspace"])
            if owner is None or owner.project_id != binding["owner_id"] or owner.state_home != paths.state_home:
                raise _missing_share()
            storage = get_storage(owner.workspace)
            if storage.paths.project_id != owner.project_id:
                raise _missing_share()
            page = storage.read_experience_source(binding["case_id"], seq, source, offset)
            if page["version"] != binding["case_version"]:
                raise _missing_share()
        except (FileNotFoundError, StorageReferenceMissing) as exc:
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected original is unavailable.") from exc
        shared.read_shared_experience(expected_project_id, share_id, version, _active_workspaces(), original=(seq, source))
        self._evidence(paths).binding(expected_project_id, share_id, version)
        if storage.experience_source_state(binding["case_id"], binding["case_version"], seq, source)[1]:
            raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review the selected original before reading it.")
        return {**page, "share_id": share_id, "share_version": version}

    def egress_configure(self, project: str, expected_project_id: str, share_id: str, version: str,
                         target_project_id: str, purpose: str, provider_id: str,
                         provider_revision: str, allow: bool, replace: bool = True) -> dict:
        if (purpose not in _EGRESS_PURPOSES or type(allow) is not bool or type(replace) is not bool
                or not all(isinstance(item, str) and item for item in
                           (share_id, version, target_project_id, provider_id, provider_revision))):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Choose a target, service revision and generation purpose.")
        paths = self._paths(project, expected_project_id)
        shared = get_shared_knowledge_storage(paths.state_home)
        if shared is None:
            raise _missing_share()
        if allow:
            selected_provider(provider_id, provider_revision)
        return shared.configure_experience_egress(expected_project_id, share_id, version, target_project_id,
                                                  purpose, provider_id, provider_revision, allow=allow, replace=replace)

    def approved_model_excerpt(self, project: str, expected_project_id: str, share_id: str, version: str,
                               provider_id: str, provider_revision: str) -> str:
        paths = self._paths(project, expected_project_id)
        evidence = self._evidence(paths)
        shared = evidence.shared
        if shared is None:
            raise _missing_share()

        def approved():
            return shared.authorized_experience_excerpt(
                expected_project_id, share_id, version, "model_read", provider_id, provider_revision,
                evidence.active_workspaces, evidence.source_state,
            )

        approved()
        if self._shared_view(paths, expected_project_id, share_id, version).get("review", {}).get("status") == "needs_review":
            raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review the shared evidence before sending it.")
        return approved()

    def shared_derive(self, project: str, expected_project_id: str, share_id: str, version: str,
                      purpose: str, provider_id: str, provider_revision: str) -> dict:
        if (purpose not in _PURPOSES or not all(isinstance(item, str) and item for item in
                                               (share_id, version, provider_id, provider_revision))):
            raise ExperienceError("EXPERIENCE_ARGUMENT_INVALID", "Choose a shared revision, service and generation purpose.")
        paths = self._paths(project, expected_project_id)

        def approved_input():
            current = self._paths(project, expected_project_id)
            shared = get_shared_knowledge_storage(current.state_home)
            if shared is None or current.state_home != paths.state_home:
                raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This project has no approved input.")
            def allowed_excerpt():
                evidence = self._evidence(current)
                return shared.authorized_experience_excerpt(
                    expected_project_id, share_id, version, purpose, provider_id, provider_revision,
                    evidence.active_workspaces, evidence.source_state,
                )

            allowed_excerpt()
            if self._shared_view(current, expected_project_id, share_id, version).get("review", {}).get("status") == "needs_review":
                raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review the shared evidence before sending it.")
            return allowed_excerpt()

        result = derive_excerpt(purpose, provider_id, provider_revision, approved_input)
        return {**result, "share_id": share_id, "share_version": version}
