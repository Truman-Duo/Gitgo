"""Verify the declared evidence behind saved claims at the point of reading."""
from __future__ import annotations

from backend.core.storage import StorageBlocked, StorageReferenceMissing, get_storage, resolve_existing_storage_paths
from backend.core.storage.bindings import get_shared_knowledge_storage
from backend.core.storage.models import ExperienceError


def _merge(result: dict[str, set[str]], other: dict[str, set[str]]) -> None:
    for origin, issues in other.items():
        result.setdefault(origin, set()).update(issues)


def _report(facts: dict[str, set[str]]) -> dict:
    issues = sorted({issue for states in facts.values() for issue in states})
    origins = [states for key, states in facts.items() if key.startswith("observation_")]
    return {"status": "needs_review" if issues else "available" if facts else "recorded",
            "issues": issues, "origin_count": len(origins),
            "available_origin_count": sum(not states for states in origins)}


def _missing_case(exc: Exception) -> bool:
    if isinstance(exc, ExperienceError):
        return exc.code in {"EXPERIENCE_CASE_NOT_FOUND", "EXPERIENCE_SOURCE_NOT_FOUND", "EXPERIENCE_VERSION_CHANGED"}
    return isinstance(exc, StorageReferenceMissing) or str(exc) == "cas_object_digest_mismatch"


class ExperienceEvidence:
    def __init__(self, state_home, active_workspaces: set[str]):
        self.state_home = state_home
        self.active_workspaces = active_workspaces
        self._checked: dict[tuple[str, str], dict[str, set[str]]] = {}
        self._remaining = 256

    @property
    def shared(self):
        return get_shared_knowledge_storage(self.state_home)

    def binding(self, viewer: str, share_id: str, version: str):
        shared = self.shared
        if shared is None:
            raise ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")
        view, payload, owner = shared.read_experience_share_binding(viewer, share_id, version, self.active_workspaces)
        state = self.source_state(payload, owner)
        if state == "unavailable":
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected source is unavailable.")
        if state == "cold":
            view["cold"] = True
        return view, payload, owner

    def source_state(self, payload: dict, owner: str) -> str:
        try:
            storage = self.owner_storage(payload["workspace"], owner)
            return storage.experience_case_discoverability(payload["case_id"], payload["case_version"])
        except (ExperienceError, StorageBlocked, OSError):
            return "unavailable"

    def model_discoverable(self, view: dict, payload: dict, owner: str) -> bool:
        try:
            return self.shared_reviews(view, payload, owner).get("review", {}).get("status") != "needs_review"
        except (ExperienceError, StorageBlocked, StorageReferenceMissing):
            return False

    def locally_discoverable(self, view: dict, payload: dict, owner: str) -> bool:
        # Claim-bound local discovery searches only the separately authorized
        # title/keywords. Keep that route to independent claims in mixed views.
        return bool(payload.get("claim_ids")) or self.model_discoverable(view, payload, owner)

    def owner_storage(self, workspace, owner_id: str):
        paths = resolve_existing_storage_paths(workspace)
        if paths is not None and paths.project_id == owner_id and paths.state_home == self.state_home:
            storage = get_storage(paths.workspace)
            if storage.paths.project_id == owner_id and storage.paths.state_home == self.state_home:
                return storage
        raise ExperienceError("EXPERIENCE_CASE_NOT_FOUND", "The selected source is unavailable.")

    def verify_selection(self, viewer: str, reference: dict):
        view, payload, owner = self.binding(viewer, reference["share_id"], reference["version"])
        if "original" in reference:
            if view["access"] != "original" or reference["original"] not in payload["originals"]:
                raise ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")
        elif "claim_id" in reference:
            if view["access"] == "discover" or reference["claim_id"] not in payload.get("claim_ids", []):
                raise ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")
        elif reference["view"] == "excerpt" and (view["access"] == "discover" or not payload["excerpt"]):
            raise ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")
        return payload, owner

    def verify_current(self, viewer: str, reference: dict) -> None:
        """Check new selections without conflating revoked access and stale evidence in history."""
        payload, owner = self.verify_selection(viewer, reference)
        if reference.get("view") == "metadata":
            return
        if "original" in reference:
            dependencies, claims = [reference["original"]], []
        elif "claim_id" in reference:
            dependencies, claims = [], [reference["claim_id"]]
        else:
            dependencies, claims = self._excerpt_sources(payload), payload.get("claim_ids", [])
        self._require_current(payload, owner, dependencies, claims)

    def verify_publication(self, payload: dict, owner: str) -> None:
        selected = payload["originals"]
        dependencies = selected + [loc for loc in self._excerpt_sources(payload) if loc not in selected]
        self._require_current(payload, owner, dependencies, payload.get("claim_ids", []))

    def _require_current(self, payload, owner, dependencies, claims):
        result = self._material_reviews(payload, owner, dependencies, claims, visible=[])
        if result.get("review", {}).get("status") == "needs_review":
            raise ExperienceError("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", "Review the selected evidence before proceeding.")

    def _original(self, storage, case_id, version, original, fallback) -> dict[str, set[str]]:
        try:
            origin, issues = storage.experience_source_state(case_id, version, *original)
        except (StorageBlocked, ExperienceError) as exc:
            if not _missing_case(exc):
                raise
            return {fallback: {"source_unavailable"}}
        return {origin: issues}

    def _dependency(self, viewer: str, reference: dict, depth: int) -> dict[str, set[str]]:
        key = viewer, reference["id"]
        if key in self._checked:
            return self._checked[key]
        if depth >= 16 or self._remaining <= 0:
            return {reference["id"]: {"review_limit"}}
        self._remaining -= 1
        try:
            payload, owner = self.verify_selection(viewer, reference)
        except ExperienceError as exc:
            if exc.code == "EXPERIENCE_SOURCE_UNAVAILABLE":
                facts = {reference["id"]: {"source_unavailable"}}
            elif exc.code == "EXPERIENCE_SHARE_NOT_FOUND":
                shared = self.shared
                removed = shared is not None and shared.experience_share_source_removed(
                    reference["share_id"], reference["version"],
                )
                facts = {reference["id"]: {"source_unavailable" if removed else "permission_denied"}}
            else:
                raise
        else:
            try:
                storage = self.owner_storage(payload["workspace"], owner)
                case_id, version = payload["case_id"], payload["case_version"]
                if "original" in reference:
                    facts = self._original(storage, case_id, version, reference["original"], reference["id"])
                else:
                    use = storage.read_experience_use(case_id, version)
                    claim = next((item for item in use["claims"] if item["id"] == reference["claim_id"]), None) if use else None
                    if claim is None:
                        facts = {reference["id"]: {"source_unavailable"}}
                    else:
                        facts, _ = self._claim(storage, case_id, version, use, claim, depth + 1)
                        if not facts:
                            facts = {reference["id"]: {"unverified_claim"}}
            except (StorageBlocked, ExperienceError) as exc:
                if not _missing_case(exc):
                    raise
                facts = {reference["id"]: {"source_unavailable"}}
        self._checked[key] = facts
        return facts

    def _claim(self, storage, case_id, version, use, claim, depth):
        facts: dict[str, set[str]] = {}
        owner = storage.paths.project_id
        if storage.experience_claim_corrected(case_id, version, claim["id"]):
            facts[f"{case_id}:{claim['id']}"] = {"corrected"}
        observation = None
        if "observation" in claim:
            local = claim["observation"]
            observed = self._original(storage, case_id, version, (local["seq"], local["source"]),
                                      f"{case_id}:{local['seq']}:{local['source']}")
            _merge(facts, observed)
            observation = {**_report(observed), "conditions": local["conditions"]}
        sources = {ref["id"]: ref for ref in use["sources"]}
        for source in claim["evidence"]:
            _merge(facts, self._dependency(owner, sources[source], depth))
        return facts, observation

    def local_use(self, paths, case_id: str, version: str, use: dict) -> dict:
        claims = []
        for claim in use["claims"]:
            storage = self.owner_storage(paths.workspace, paths.project_id)
            facts, observation = self._claim(storage, case_id, version, use, claim, 0)
            claims.append({**claim, "review": _report(facts),
                           **({"local_observation_review": observation} if observation is not None else {})})
        return {**use, "claims": claims}

    def local_projection(self, storage, case_id: str, version: str) -> dict:
        """Project the reviewed use separately from its immutable capture and original rationale."""
        use = storage.read_experience_use(case_id, version)
        if use is None:
            return {}
        facts: dict[str, set[str]] = {}
        claims = []
        for claim in use["claims"]:
            selected, observation = self._claim(storage, case_id, version, use, claim, 0)
            _merge(facts, selected)
            review = _report(selected)
            item = {"id": claim["id"], "kind": claim["kind"], "review": review,
                    "has_inspiration": bool(claim["inspiration"]), "has_evidence": bool(claim["evidence"])}
            if review["status"] != "needs_review":
                item["text"] = claim["text"]
            if observation is not None:
                item["local_observation_review"] = observation
            claims.append(item)
        review = _report(facts)
        # A mixed note cannot safely be split into withdrawn and independent text.
        note = "" if review["status"] == "needs_review" else use["note"]
        return {"review": review, "use": {"question": use["question"], "outcome": use["outcome"],
                                         "note": note, "claims": claims}}

    @staticmethod
    def _excerpt_sources(payload: dict) -> list:
        # Dependencies belong to the owner's approved excerpt, independently of
        # which readers may see the originals. Legacy views used the originals
        # selection for both purposes. A standalone unlinked note stays independent.
        return payload.get("excerpt_sources") or payload["originals"]

    def shared_reviews(self, view: dict, payload: dict, owner: str) -> dict:
        if view["access"] == "discover":
            return {}
        visible = payload["originals"] if view["access"] == "original" else []
        return self._material_reviews(payload, owner, self._excerpt_sources(payload),
                                      payload.get("claim_ids", []), visible=visible)

    def _material_reviews(self, payload, owner, dependencies, claim_ids, *, visible):
        if not (claim_ids or dependencies):
            return {}
        combined: dict[str, set[str]] = {}
        case_id, version = payload["case_id"], payload["case_version"]
        source_reviews = []
        claims = []
        try:
            storage = self.owner_storage(payload["workspace"], owner)
            use = storage.read_experience_use(case_id, version) if claim_ids else None
        except (StorageBlocked, ExperienceError) as exc:
            if not _missing_case(exc):
                raise
            combined[case_id] = {"source_unavailable"}
        else:
            for seq, source in dependencies + [ref for ref in visible if ref not in dependencies]:
                facts = self._original(storage, case_id, version, (seq, source), f"{case_id}:{seq}:{source}")
                if [seq, source] in dependencies:
                    _merge(combined, facts)
                if [seq, source] in visible:
                    source_reviews.append({"seq": seq, "source": source, "review": _report(facts)})
            for claim in use["claims"] if use else ():
                if claim["id"] in claim_ids:
                    storage = self.owner_storage(payload["workspace"], owner)
                    facts, observation = self._claim(storage, case_id, version, use, claim, 0)
                    _merge(combined, facts)
                    review = _report(facts)
                    projection = {"id": claim["id"], "kind": claim["kind"], "review": review,
                                  "has_inspiration": bool(claim.get("inspiration"))}
                    if not {"source_unavailable", "permission_denied", "review_limit"}.intersection(review["issues"]):
                        projection["text"] = claim["text"]
                    if observation is not None:
                        projection["local_observation"] = observation
                    claims.append(projection)
            if len(claims) != len(claim_ids):
                combined[case_id] = {"source_unavailable"}
        return {"review": _report(combined), "claims": claims,
                **({"source_reviews": source_reviews} if visible else {})}
