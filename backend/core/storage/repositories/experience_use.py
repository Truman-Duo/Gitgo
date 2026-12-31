"""Destination-owned experience use, observations and source corrections."""
from __future__ import annotations

import json

from ..models import ExperienceError, StorageBlocked, StorageReferenceMissing
from ..support import _utc_now
from ..transactions import authoritative_transaction
from . import experience as cases
from . import experience_pending as transfers
from .ports import ExperiencePort


def prepare_use(storage: ExperiencePort, request_id: str, payload: dict, verify_sources) -> dict:
    storage._ensure_open()
    owner = storage.paths.project_id
    db = storage._state
    pending_id = transfers.identity("use", owner, request_id)
    subject = transfers.identity("selection", transfers.encode(payload))

    def receipt(row):
        if row["subject"] != subject:
            raise ExperienceError("EXPERIENCE_REQUEST_CONFLICT", "Use a new request ID for a different selection.")
        return transfers.open_pending(storage, owner, pending_id, row["version"])

    with storage._state_lock:
        row = transfers.find(db, owner, pending_id)
        if row is not None:
            return receipt(row)
    # Shared ACL reads never take place while holding the destination writer.
    verify_sources(payload["sources"])
    with storage._state_lock, authoritative_transaction(db):
        now = _utc_now()
        transfers.expire_locked(storage, owner, transfers.USE, now)
        row = transfers.find(db, owner, pending_id)
        if row is not None:
            return receipt(row)
        row = transfers.create_locked(storage, owner, pending_id, transfers.USE, subject,
                                      payload["question"][:240], payload, now)
        return transfers.public_item(row, detail=True)


def prepare_use_draft(storage: ExperiencePort, selection: dict, question: str, sources: list,
                      draft: dict, nomination: dict) -> dict:
    """Keep the local evidence and its proposed use in one pending transfer."""
    storage._ensure_open()
    owner = storage.paths.project_id
    db = storage._state
    with storage._state_lock, authoritative_transaction(db):
        selected = cases.capture_locked(storage, **selection, reason=draft["note"],
                                        nomination=nomination, pending=True)
        if selected["status"] in {"discarded", "expired"} or selected.get("kind") == transfers.USE:
            return selected
        if selected["status"] == "pending":
            entry = transfers.find(db, owner, selected["pending_id"])
            candidate = selected["candidate"]
            _, manifest = cases._load_case(storage, candidate["case_id"], state="pending")
            manifest = cases._reviewed_manifest(manifest, candidate)
            transfers.require_capacity(storage, owner, transfers.USE)
        else:
            entry = None
            case = selected["case"]
            pending_id = transfers.identity("use", owner, case["case_id"])
            existing = transfers.find(db, owner, pending_id)
            if existing is not None:
                return transfers.public_item(existing, detail=True)
            if read_use(storage, case["case_id"]) is not None:
                raise ExperienceError("EXPERIENCE_USE_EXISTS", "This case already has a saved use.")
            _, manifest = cases.load_version(storage, case["case_id"], case["version"])
            candidate = {**selection, "case_id": case["case_id"], "case_version": case["version"],
                         "integrity": manifest["integrity"], "event_count": len(manifest["events"])}
        if manifest["missing_sequences"]:
            raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "Select the recorded events for this use.")
        draft = {**draft, "claims": _checked_claims(storage, manifest, sources, draft["claims"])}
        candidate = {**candidate, "question": question, "sources": sources, "draft": draft}
        if entry is not None:
            return transfers.revise_locked(storage, entry, question[:240], candidate, kind=transfers.USE)
        row = transfers.create_locked(storage, owner, pending_id, transfers.USE, candidate["case_id"],
                                      question[:240], candidate, _utc_now())
        return transfers.public_item(row, detail=True)


def revise_use_draft(storage: ExperiencePort, pending_id: str, version: str, patch: dict) -> dict:
    storage._ensure_open()
    with storage._state_lock, authoritative_transaction(storage._state):
        row = transfers.find(storage._state, storage.paths.project_id, pending_id)
        transfers.require_pending(row, version)
        payload = json.loads(row["payload_json"])
        if row["kind"] != transfers.USE or "draft" not in payload:
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No prepared use draft for this candidate.")
        draft = {**payload["draft"], **patch}
        return transfers.revise_locked(storage, row, row["summary"], {**payload, "draft": draft})


def resolve_use(storage: ExperiencePort, pending_id: str, version: str, decision: dict) -> dict:
    storage._ensure_open()
    owner = storage.paths.project_id
    db = storage._state
    accept_draft = decision == {"action": "accept"}
    decision_version = transfers.identity("decision", transfers.encode(decision))
    with storage._state_lock, authoritative_transaction(db):
        transfers.expire_locked(storage, owner, transfers.USE, _utc_now())
        row = transfers.find(db, owner, pending_id)
        transfers.require_version(row, version)
        if row["kind"] != transfers.USE:
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No such pending use in this project.")
        if row["status"] == "pending":
            payload = json.loads(row["payload_json"])
            if decision["action"] == "accept":
                if accept_draft != ("draft" in payload):
                    raise ExperienceError("EXPERIENCE_ACTION_INVALID", "Confirm the current draft or supply a use decision.")
                if accept_draft:
                    decision = {"action": "accept", **payload["draft"],
                                **{key: payload[key] for key in ("first_seq", "last_seq")}}
                    decision_version = transfers.identity("decision", transfers.encode(decision))
                case = _commit_use(storage, row, payload, decision)
                transfers.finish_locked(db, pending_id, "committed",
                                        {"case": case, "decision_version": decision_version})
            else:
                if "draft" in payload and pending_id.startswith("run_"):
                    transfers.release_capture_locked(storage, row["subject"])
                transfers.finish_locked(db, pending_id, "discarded")
        result = transfers.public_item(transfers.find(db, owner, pending_id))
        if (result["status"] == "committed" and decision["action"] == "accept" and not accept_draft
                and result["decision_version"] != decision_version):
            raise ExperienceError("EXPERIENCE_REQUEST_CONFLICT", "This use was already saved with a different decision.")
        return result


def _checked_claims(storage: ExperiencePort, manifest: dict, sources: list, claims: list) -> list:
    selections = {source["id"]: source for source in sources}
    checked = []
    for claim in claims:
        if any(key not in selections for key in claim["inspiration"]):
            raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID", "Link inspiration to a selected material.")
        for key in claim["evidence"]:
            if key not in selections or "view" in selections[key]:
                raise ExperienceError("EXPERIENCE_EVIDENCE_INVALID",
                                      "Link evidence to an exact selected source or approved claim.")
        if "observation" in claim:
            local = claim["observation"]
            if "source" in local:
                _verify_observation(storage, manifest, local["seq"], local["source"])
            else:
                local = {**local, "source": _observation_source(storage, manifest, local["seq"])}
            claim = {**claim, "observation": local}
        checked.append(claim)
    return checked


def _commit_use(storage: ExperiencePort, entry, payload: dict, decision: dict) -> dict:
    pending_id = entry["pending_id"]
    if "draft" not in payload:
        case = cases.capture_locked(storage, payload["trace_id"], decision["first_seq"],
                                    decision["last_seq"], decision["note"])
    elif pending_id.startswith("run_"):
        case = cases.commit_pending_case(storage, entry)
    else:
        case, _ = cases.load_version(storage, payload["case_id"], payload["case_version"])
    _, manifest = cases.load_version(storage, case["case_id"], case["version"])
    if manifest["missing_sequences"]:
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "Select the recorded events for this use.")
    if read_use(storage, case["case_id"]) is not None:
        raise ExperienceError("EXPERIENCE_USE_EXISTS", "This case already has a saved use.")
    claims = _checked_claims(storage, manifest, payload["sources"], decision["claims"])
    encoded = transfers.encode({
        **{key: payload[key] for key in ("trace_id", "question", "sources")},
        "outcome": decision["outcome"], "note": decision["note"],
        **({"index_hints": decision["index_hints"]} if decision.get("index_hints") else {}),
        "claims": claims, "recorded_at": _utc_now(),
    })
    storage._reserve_authoritative_write(len(encoded.encode("utf-8")) + 1024)
    storage._state.execute("INSERT INTO experience_uses(case_id,pending_id,payload_json) VALUES(?,?,?)",
                           (case["case_id"], pending_id, encoded))
    return case


def _observation_source(storage: ExperiencePort, manifest: dict, seq: int) -> int:
    event = next((event for event in manifest["events"] if event["record"]["seq"] == seq), None)
    for index, source in enumerate(event["sources"] if event else ()):
        if source["kind"] not in {"detail", "file_content", "tool_output"} or not _available(storage, source):
            continue
        _verify_observation(storage, manifest, seq, index)
        return index
    raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Choose a completed local tool result from the selected events.")


def read_use(storage: ExperiencePort, case_id: str) -> dict | None:
    storage._ensure_open()
    with storage._state_lock:
        row = storage._state.execute("SELECT payload_json FROM experience_uses WHERE case_id=?", (case_id,)).fetchone()
    return json.loads(row["payload_json"]) if row is not None else None


def _available(storage: ExperiencePort, descriptor: dict) -> bool:
    if descriptor["state"] == "missing":
        return False
    if descriptor["kind"] == "event":
        return True
    try:
        storage.read_blob("sha256:" + descriptor["sha256"], repair=False)
    except StorageReferenceMissing:
        return False
    except StorageBlocked as exc:
        if str(exc) == "cas_object_digest_mismatch":
            return False
        raise
    return True


def _verify_observation(storage: ExperiencePort, manifest: dict, seq: int, source: int) -> None:
    record, descriptor = cases.selected_source(manifest, seq, source)
    action = cases.action_record(record)
    if action is None or descriptor["kind"] not in {"detail", "file_content", "tool_output"}:
        raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Select retained output from a completed local tool call.")
    receipt = action["receipt"]
    if (record.get("is_error") is not False or action["rolled_back"]
            or receipt.get("succeeded") is not True or receipt.get("committed") is not True
            or not receipt.get("receipt_id") or not receipt.get("execution_id") or not _available(storage, descriptor)):
        raise ExperienceError("EXPERIENCE_OBSERVATION_INVALID", "Select an available result with a successful local receipt.")


def _source_keys(manifest: dict, seq: int, descriptor: dict) -> tuple[str, str]:
    origin = transfers.identity("observation", manifest["project_id"], manifest["source"]["trace_id"], str(seq))
    return origin, transfers.identity("source", origin, descriptor.get("sha256", ""))


def _claim_key(case_id: str, version: str, claim_id: str) -> str:
    return transfers.identity("claim", case_id, version, claim_id)


def _corrected(storage: ExperiencePort, subject: str) -> bool:
    with storage._state_lock:
        return storage._state.execute("SELECT 1 FROM experience_corrections WHERE subject=? LIMIT 1",
                                      (subject,)).fetchone() is not None


def source_state(storage: ExperiencePort, case_id: str, version: str, seq: int, source: int) -> tuple[str, set[str]]:
    _, manifest = cases.load_version(storage, case_id, version)
    _, descriptor = cases.selected_source(manifest, seq, source)
    origin, subject = _source_keys(manifest, seq, descriptor)
    issues = set()
    if _corrected(storage, subject):
        issues.add("corrected")
    if not _available(storage, descriptor):
        issues.add("source_unavailable")
    return origin, issues


def claim_corrected(storage: ExperiencePort, case_id: str, version: str, claim_id: str) -> bool:
    return _corrected(storage, _claim_key(case_id, version, claim_id))


def correct(storage: ExperiencePort, case_id: str, version: str, selection: dict, reason: str) -> dict:
    with storage._state_lock, authoritative_transaction(storage._state):
        _, manifest = cases.load_version(storage, case_id, version)
        if "claim_id" in selection:
            use = read_use(storage, case_id)
            if not use or not any(claim["id"] == selection["claim_id"] for claim in use["claims"]):
                raise ExperienceError("EXPERIENCE_CLAIM_NOT_FOUND", "Select a claim in this case.")
            subject = _claim_key(case_id, version, selection["claim_id"])
        else:
            _, descriptor = cases.selected_source(manifest, selection["seq"], selection["source"])
            _, subject = _source_keys(manifest, selection["seq"], descriptor)
        storage._reserve_authoritative_write(len(reason.encode("utf-8")) + 512)
        storage._state.execute(
            """INSERT INTO experience_corrections(case_id,case_version,subject,reason,created_at)
               VALUES(?,?,?,?,?) ON CONFLICT(case_id,case_version,subject) DO NOTHING""",
            (case_id, version, subject, reason, _utc_now()),
        )
        row = storage._state.execute(
            "SELECT reason,created_at FROM experience_corrections WHERE case_id=? AND case_version=? AND subject=?",
            (case_id, version, subject),
        ).fetchone()
        return {"case_id": case_id, "version": version, "selection": selection,
                "status": "corrected", "reason": row["reason"], "created_at": row["created_at"]}
