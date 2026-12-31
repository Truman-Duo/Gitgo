"""Project-local captures of immutable task observations."""
from __future__ import annotations

import hashlib
import json
import re

from ..models import ExperienceError, StorageBlocked, StorageReferenceMissing
from ..redaction import redact_for_persistence
from ..support import _utc_now
from ..transactions import authoritative_transaction
from .ports import ExperiencePort
from . import experience_pending as transfers


MAX_EVENTS = 64
MAX_OBJECTS = 128
_MANIFEST_TYPE = "application/vnd.gitgo.experience-case+json"
_TRACE_TYPE = "application/vnd.gitgo.trace-detail+json"
_OWNER = transfers.CASE_OWNER


def capture_experience(self: ExperiencePort, trace_id: str, first_seq: int,
                       last_seq: int, reason: str, *, pending: bool = False,
                       nomination: dict | None = None, expected_detail_ref: str | None = None) -> dict:
    self._ensure_open()
    with self._state_lock, authoritative_transaction(self._state):
        return capture_locked(self, trace_id, first_seq, last_seq, reason, pending=pending,
                              nomination=nomination, expected_detail_ref=expected_detail_ref)


def _capture_reason(reason: str) -> str:
    if not isinstance(reason, str) or len(reason.strip()) > 2000:
        raise ExperienceError("EXPERIENCE_REASON_INVALID", "Use at most 2000 characters for the reason.")
    try:
        reason.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ExperienceError("EXPERIENCE_REASON_INVALID", "Use valid Unicode for the reason.") from exc
    return redact_for_persistence(reason.strip())


def capture_locked(self: ExperiencePort, trace_id: str, first_seq: int,
                   last_seq: int, reason: str, *, pending: bool = False,
                   nomination: dict | None = None, expected_detail_ref: str | None = None) -> dict:
    """Save or reuse a selection inside the caller's authoritative transaction."""
    if not isinstance(trace_id, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", trace_id):
        raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Select a task from this project's history.")
    if (type(first_seq) is not int or type(last_seq) is not int
            or not 1 <= first_seq <= last_seq <= (1 << 63) - 1):
        raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Select an ordered range of recorded events.")
    width = last_seq - first_seq + 1
    if width > MAX_EVENTS:
        raise ExperienceError("EXPERIENCE_SELECTION_TOO_LARGE",
                              f"Select at most {MAX_EVENTS} consecutive events.", max_events=MAX_EVENTS)
    reason = _capture_reason(reason)
    identity = json.dumps([self.paths.project_id, trace_id, first_seq, last_seq])
    case_id = "case_" + hashlib.sha256(identity.encode()).hexdigest()
    owner = self.paths.project_id
    pending_id = transfers.identity("run", owner, case_id)

    now = _utc_now()
    transfers.expire_locked(self, owner, transfers.RUN, now)
    transfers.expire_locked(self, owner, transfers.USE, now)
    if nomination is not None:
        previous = transfers.find(self._state, owner, pending_id)
        if previous is not None and previous["status"] in {"discarded", "expired"}:
            return transfers.public_item(previous)
    prior = _find_case(self, case_id)
    if prior is None or (prior["first_sequence"], prior["last_sequence"]) != (first_seq, last_seq):
        exact = _find_selection(self, trace_id, first_seq, last_seq)
        if exact is not None:
            prior = exact
        elif prior is not None and not pending:
            raise ExperienceError("EXPERIENCE_SELECTION_CHANGED",
                                  "This selection was reviewed and narrowed. Select the retained event range.")
    if prior is not None:
        if prior["state"] == "committed":
            if not case_is_available(prior, now):
                raise _missing_case()
            receipt = _case_receipt(self, prior)
            return {"status": "committed", "project_id": owner, "case": receipt} if pending else receipt
        pending_id = transfers.identity("run", owner, prior["case_id"])
        entry = transfers.find(self._state, owner, pending_id)
        if entry is None or entry["status"] != "pending":
            raise StorageBlocked("EXPERIENCE_PENDING_RECEIPT_MISSING")
        if pending:
            return transfers.public_item(entry, detail=True)
        payload = json.loads(entry["payload_json"])
        if entry["kind"] == transfers.USE or "review_reason" in payload or "nomination" in payload:
            raise ExperienceError("EXPERIENCE_PENDING_REVIEW_REQUIRED", "Confirm the current experience candidate in Pending.")
        return _commit_pending_capture(self, entry)
    page = self.read_trace_events(trace_id, after_seq=first_seq - 1, limit=width)
    records = [record for record in page["events"] if record["seq"] <= last_seq]
    if not records:
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE",
                              "This selection has no events left in task history.")

    objects: dict[str, dict] = {}
    events = [_capture_event(self, record, objects) for record in records]
    if expected_detail_ref is not None and (
            len(events) != 1 or records[0].get("detail_ref") != expected_detail_ref
            or not any(source["kind"] == "detail" and source["state"] == "available"
                       for source in events[0]["sources"])):
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "The selected original user message is no longer available.")
    missing_sequences = sorted(set(range(first_seq, last_seq + 1)) -
                               {record["seq"] for record in records})
    states = {event["integrity"] for event in events}
    integrity = ("missing" if missing_sequences or "missing" in states
                 else "excerpt" if "excerpt" in states else "complete")
    manifest = {
        "schema_version": 1, "case_id": case_id, "project_id": self.paths.project_id,
        "source": {"trace_id": trace_id, "first_seq": first_seq, "last_seq": last_seq},
        "reason": reason, "created_at": now, "integrity": integrity,
        "missing_sequences": missing_sequences, "events": events,
    }
    if nomination is not None:
        manifest["nomination"] = {**nomination, "reason": reason, "source": manifest["source"]}
    return _save_case_locked(self, manifest, objects, pending=pending)


def _save_case_locked(self: ExperiencePort, manifest: dict, objects: dict[str, dict], *, pending=False) -> dict:
    case_id, owner, now = manifest["case_id"], manifest["project_id"], manifest["created_at"]
    source = manifest["source"]
    trace_id, first_seq, last_seq = source["trace_id"], source["first_seq"], source["last_seq"]
    reason, integrity, events = manifest["reason"], manifest["integrity"], manifest["events"]
    encoded = self._encoded_object(manifest)
    if len(encoded) > self.policy.max_cas_object_bytes:
        raise ExperienceError("EXPERIENCE_SELECTION_TOO_LARGE",
                              "The selected event records are too large. Select a smaller range.")
    digest = hashlib.sha256(encoded).hexdigest()
    added_bytes = _check_budget(self, {key: value["byte_length"] for key, value in objects.items()}
                                | {digest: len(encoded)})
    self._reserve_authoritative_write(len(reason.encode("utf-8")) + 1024 + 256 * (len(objects) + 1))
    descriptor = self._write_blob_file(encoded, media_type=_MANIFEST_TYPE)
    # A CAS name alone is never evidence that its bytes are intact.
    self.read_blob(descriptor["ref"], repair=False)
    objects[digest] = descriptor
    for entry in objects.values():
        self._register_object(self._state, entry)
    self._state.executemany(
        "INSERT INTO object_refs(owner_type,owner_id,field_name,digest,created_at) VALUES(?,?,?,?,?)",
        [(_OWNER, case_id, key, key, now) for key in objects],
    )
    self._state.execute(
        """INSERT INTO experience_cases(case_id,trace_id,first_sequence,last_sequence,reason,
                  created_at,manifest_ref,integrity,event_count,added_bytes,state)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
        (case_id, trace_id, first_seq, last_seq, reason, now, descriptor["ref"],
         integrity, len(events), added_bytes, "pending" if pending else "committed"),
    )
    if not pending:
        return _case_receipt(self, _find_case(self, case_id))
    payload = {"trace_id": trace_id, "first_seq": first_seq, "last_seq": last_seq,
               "case_id": case_id, "case_version": descriptor["ref"], "integrity": integrity,
               "event_count": len(events)}
    if "nomination" in manifest:
        payload["nomination"] = manifest["nomination"]
    candidate = transfers.create_locked(
        self, owner, transfers.identity("run", owner, case_id), transfers.RUN, case_id,
        reason[:240] or f"Events {first_seq}–{last_seq} from this run", payload, now,
    )
    return transfers.public_item(candidate, detail=True)


def capture_document(self: ExperiencePort, document: dict, text: str, reason: str, *,
                     nomination: dict | None = None) -> dict:
    """Record the selected file version without synthesizing a task or tool receipt."""
    self._ensure_open()
    owner = self.paths.project_id
    trace_id = transfers.identity("document", document.get("file_id", document["path"]), document["kind"], document["version"])
    if nomination is not None:
        # A file can move its existing paragraph when an unrelated section changes.
        # Keep the first exact source version for each distinct excerpt in that file.
        trace_id = transfers.identity("document_excerpt", document["path"], hashlib.sha256(text.encode()).hexdigest())
    case_id = transfers.identity("case", owner, trace_id)
    source = {"trace_id": trace_id, "first_seq": 1, "last_seq": 1,
              "kind": "domain_file" if "file_id" in document else "workspace_file", "document": document}
    with self._state_lock, authoritative_transaction(self._state):
        if nomination is not None:
            transfers.expire_locked(self, owner, transfers.RUN, _utc_now())
            entry = transfers.find(self._state, owner, transfers.identity("run", owner, case_id))
            if entry is not None:
                return {**transfers.public_item(entry, detail=True), "created": False}
        prior = _find_case(self, case_id)
        if prior is not None:
            receipt, manifest = load_version(self, case_id, prior["manifest_ref"])
            return {**receipt, "source": manifest["source"]}
        now = _utc_now()
        reason = _capture_reason(reason)
        retained = redact_for_persistence(text)
        raw = retained.encode("utf-8")
        digest = hashlib.sha256(raw).hexdigest()
        descriptor = self._write_blob_file(raw, media_type="text/markdown; charset=utf-8")
        self.read_blob(descriptor["ref"], repair=False)
        integrity = "complete" if retained == text else "excerpt"
        record = {"seq": 1, "event": "experience_document_captured", "time": now,
                  "authority": "historical_reference", "document": document}
        manifest = {"schema_version": 1, "case_id": case_id, "project_id": owner, "source": source,
                    "reason": reason, "created_at": now, "integrity": integrity, "missing_sequences": [],
                    "events": [{"record": record, "integrity": integrity,
                                "issues": ["redacted"] if integrity == "excerpt" else [],
                                "sources": [
                                    {"kind": "event", "state": "available",
                                     "sha256": hashlib.sha256(self._encoded_object(record)).hexdigest()},
                                    {"kind": "document_text", "state": "available", "sha256": digest, "bytes": len(raw)},
                                ]}]}
        if nomination is not None:
            manifest["nomination"] = {**nomination, "source": source, "reason": reason}
            return {**_save_case_locked(self, manifest, {digest: descriptor}, pending=True), "created": True}
        return {**_save_case_locked(self, manifest, {digest: descriptor}), "source": source}


def _reviewed_manifest(manifest: dict, payload: dict) -> dict:
    if "review_reason" not in payload:
        return manifest
    first, last = payload["first_seq"], payload["last_seq"]
    events = [event for event in manifest["events"] if first <= event["record"]["seq"] <= last]
    if not events:
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "Select at least one retained event.")
    missing = [seq for seq in manifest["missing_sequences"] if first <= seq <= last]
    states = {event["integrity"] for event in events}
    integrity = "missing" if missing or "missing" in states else "excerpt" if "excerpt" in states else "complete"
    reviewed = {**manifest, "source": {**manifest["source"], "first_seq": first, "last_seq": last},
                "reason": payload["review_reason"], "events": events, "missing_sequences": missing,
                "integrity": integrity}
    if reviewed["source"] != manifest["source"] and "index_hints" in manifest.get("nomination", {}):
        reviewed["nomination"] = {key: value for key, value in manifest["nomination"].items()
                                  if key != "index_hints"}
    return reviewed


def revise_capture(self: ExperiencePort, pending_id: str, version: str, patch: dict) -> dict:
    self._ensure_open()
    with self._state_lock, authoritative_transaction(self._state):
        entry = transfers.find(self._state, self.paths.project_id, pending_id)
        transfers.require_pending(entry, version)
        _, manifest = _load_case(self, entry["subject"], state="pending")
        payload = json.loads(entry["payload_json"])
        source = manifest["source"]
        first = patch.get("first_seq", payload["first_seq"])
        last = patch.get("last_seq", payload["last_seq"])
        if (type(first) is not int or type(last) is not int
                or not source["first_seq"] <= first <= last <= source["last_seq"]):
            raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Select events within the retained source range.")
        reason = _capture_reason(patch.get("reason", payload.get("review_reason", manifest["reason"])))
        candidate = {**payload, "first_seq": first, "last_seq": last, "review_reason": reason}
        reviewed = _reviewed_manifest(manifest, candidate)
        candidate["integrity"] = reviewed["integrity"]
        candidate["event_count"] = len(reviewed["events"])
        if "nomination" in reviewed:
            candidate["nomination"] = reviewed["nomination"]
        if reviewed == manifest and "review_reason" not in payload:
            return transfers.public_item(entry, detail=True)
        return transfers.revise_locked(self, entry, reason[:240] or f"Events {first}–{last} from this run", candidate)


def commit_pending_case(self: ExperiencePort, entry) -> dict:
    row = _find_case(self, entry["subject"])
    if row is None or row["state"] != "pending":
        raise StorageBlocked("EXPERIENCE_PENDING_CAPTURE_MISSING")
    for ref in self._state.execute(
        "SELECT digest FROM object_refs WHERE owner_type=? AND owner_id=?", (_OWNER, row["case_id"]),
    ):
        self.read_blob("sha256:" + ref["digest"], repair=False)
    payload = json.loads(entry["payload_json"])
    if "review_reason" in payload:
        original = json.loads(self.read_blob(row["manifest_ref"], repair=False))
        reviewed = _reviewed_manifest(original, payload)
        if reviewed != original:
            _replace_manifest(self, row, reviewed)
            row = _find_case(self, entry["subject"])
    self._reserve_authoritative_write(1024)
    self._state.execute("UPDATE experience_cases SET state='committed' WHERE case_id=?", (row["case_id"],))
    return _case_receipt(self, row)


def _commit_pending_capture(self: ExperiencePort, entry) -> dict:
    receipt = commit_pending_case(self, entry)
    transfers.finish_locked(self._state, entry["pending_id"], "committed", {"case": receipt})
    return receipt


def _replace_manifest(self: ExperiencePort, row, manifest: dict) -> None:
    source = manifest["source"]
    if _find_selection(self, source["trace_id"], source["first_seq"], source["last_seq"],
                       excluding=row["case_id"]) is not None:
        raise ExperienceError("EXPERIENCE_SELECTION_CONFLICT", "This selection already belongs to another experience.")
    encoded = self._encoded_object(manifest)
    if len(encoded) > self.policy.max_cas_object_bytes:
        raise ExperienceError("EXPERIENCE_SELECTION_TOO_LARGE", "The reviewed record is too large.")
    digest = hashlib.sha256(encoded).hexdigest()
    keep = {item["sha256"] for event in manifest["events"] for item in event["sources"]
            if item["state"] == "available" and item["kind"] != "event"}
    refs = self._state.execute(
        """SELECT r.digest,o.byte_length FROM object_refs r JOIN objects o ON o.digest=r.digest
           WHERE r.owner_type=? AND r.owner_id=?""", (_OWNER, row["case_id"]),
    ).fetchall()
    self._state.executemany("DELETE FROM object_refs WHERE owner_type=? AND owner_id=? AND digest=?",
                            [(_OWNER, row["case_id"], ref["digest"]) for ref in refs])
    added = _check_budget(self, {ref["digest"]: ref["byte_length"] for ref in refs if ref["digest"] in keep}
                          | {digest: len(encoded)})
    self._reserve_authoritative_write(len(encoded) + 1024 + 256 * (len(keep) + 1))
    descriptor = self._write_blob_file(encoded, media_type=_MANIFEST_TYPE)
    self.read_blob(descriptor["ref"], repair=False)
    self._register_object(self._state, descriptor)
    now = _utc_now()
    self._state.executemany(
        "INSERT INTO object_refs(owner_type,owner_id,field_name,digest,created_at) VALUES(?,?,?,?,?)",
        [(_OWNER, row["case_id"], key, key, now) for key in sorted(keep | {digest})],
    )
    self._state.execute(
        """UPDATE experience_cases SET first_sequence=?,last_sequence=?,reason=?,manifest_ref=?,
           integrity=?,event_count=?,added_bytes=? WHERE case_id=?""",
        (source["first_seq"], source["last_seq"], manifest["reason"], descriptor["ref"],
         manifest["integrity"], len(manifest["events"]), added, row["case_id"]),
    )


def resolve_capture(self: ExperiencePort, pending_id: str, version: str, action: str) -> dict:
    self._ensure_open()
    owner = self.paths.project_id
    with self._state_lock, authoritative_transaction(self._state):
        transfers.expire_locked(self, owner, transfers.RUN, _utc_now())
        entry = transfers.find(self._state, owner, pending_id)
        transfers.require_version(entry, version)
        if entry["kind"] != transfers.RUN:
            raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "Open this candidate through experience use.")
        if entry["status"] == "pending":
            if action == "accept":
                _commit_pending_capture(self, entry)
            else:
                transfers.release_capture_locked(self, entry["subject"])
                transfers.finish_locked(self._state, pending_id, "discarded")
        return transfers.public_item(transfers.find(self._state, owner, pending_id))


def _check_budget(self: ExperiencePort, lengths: dict[str, int]) -> int:
    limit = self.policy.experience_max_retained_bytes
    used = self._state.execute(
        """SELECT COALESCE(SUM(o.byte_length),0) FROM objects o
           JOIN (SELECT DISTINCT digest FROM object_refs WHERE owner_type=?) r ON r.digest=o.digest""",
        (_OWNER,),
    ).fetchone()[0]
    placeholders = ",".join("?" for _ in lengths)
    existing = {row[0] for row in self._state.execute(
        f"SELECT DISTINCT digest FROM object_refs WHERE owner_type=? AND digest IN ({placeholders})",
        (_OWNER, *lengths),
    )}
    added = sum(length for key, length in lengths.items() if key not in existing)
    if used + added > limit:
        raise ExperienceError("EXPERIENCE_BUDGET_EXCEEDED",
                              "The selection exceeds the project's experience budget. Select a smaller range.",
                              limit_bytes=limit, retained_bytes=used, added_bytes=added)
    return added


def _attach(self: ExperiencePort, ref: object, kind: str, sources: list[dict],
            objects: dict[str, dict], *, media_type: str) -> dict | None:
    digest = self._digest_from_ref(ref)
    if digest is None:
        sources.append({"kind": kind, "state": "missing"})
        return None
    entry = objects.get(digest)
    needs_trace_metadata = media_type == _TRACE_TYPE and (entry is None or "trace" not in entry)
    if entry is None or needs_trace_metadata:
        if entry is None and len(objects) >= MAX_OBJECTS:
            raise ExperienceError("EXPERIENCE_SELECTION_TOO_LARGE",
                                  "The selection has too many source objects. Select a smaller range.")
        try:
            raw = self.read_blob("sha256:" + digest, repair=False)
            trace = _trace_metadata(json.loads(raw)) if needs_trace_metadata else None
        except (StorageReferenceMissing, UnicodeError, json.JSONDecodeError):
            sources.append({"kind": kind, "state": "missing"})
            return None
        except StorageBlocked as exc:
            if str(exc) != "cas_object_digest_mismatch":
                raise
            sources.append({"kind": kind, "state": "missing"})
            return None
        if entry is None:
            if len(raw) + sum(item["byte_length"] for item in objects.values()) > self.policy.experience_max_retained_bytes:
                raise ExperienceError("EXPERIENCE_BUDGET_EXCEEDED",
                                      "The selected sources exceed the project's experience budget. Select a smaller range.",
                                      limit_bytes=self.policy.experience_max_retained_bytes)
            entry = {"digest": digest, "byte_length": len(raw),
                     "media_type": media_type, "created_at": _utc_now()}
            objects[digest] = entry
        if trace is not None:
            entry["trace"] = trace
    sources.append({"kind": kind, "state": "available", "sha256": digest, "bytes": entry["byte_length"]})
    return entry


def _trace_metadata(detail: object) -> dict:
    if not isinstance(detail, dict):
        return {}
    view = detail.get("legacy_detail", detail)
    data = view.get("data") if isinstance(view, dict) else None
    metadata = {}
    if isinstance(data, dict):
        metadata["file_content"] = isinstance(data.get("content"), str)
        metadata["excerpt"] = data.get("truncated") is True or data.get("complete") is False
    if detail.get("representation") == "canonical_provider_delta":
        metadata["base"] = detail.get("base_detail_ref")
    return metadata


def _capture_event(self: ExperiencePort, record: dict, objects: dict[str, dict]) -> dict:
    sources = [{"kind": "event", "state": "available",
                "sha256": hashlib.sha256(self._encoded_object(record)).hexdigest()}]
    issues = []
    detail_ref = record.get("detail_ref")
    if detail_ref or record.get("event") == "tool_result":
        entry = _attach(self, detail_ref, "detail", sources, objects, media_type=_TRACE_TYPE)
        if entry is not None:
            metadata = entry["trace"]
            if metadata.get("file_content"):
                sources.append({**sources[-1], "kind": "file_content"})
            if metadata.get("excerpt"):
                issues.append("source_excerpt")
            if record.get("event") == "provider_request_started":
                _capture_request_bases(self, metadata, detail_ref, sources, objects)
    if record.get("event") == "tool_result" and isinstance(record.get("tool_result"), dict):
        locator = record["tool_result"].get("locator")
        if isinstance(locator, str) and locator:
            ownership = self._state.execute(
                """SELECT o.content_ref, o.media_type FROM tool_result_objects o
                   JOIN tool_result_owners r ON r.locator=o.locator
                   WHERE o.locator=? AND r.task_id=? AND r.process_id=? AND r.tool_name=?""",
                (locator, record["trace_id"], record.get("process_id", ""), record.get("tool_name", "")),
            ).fetchone()
            if ownership is None:
                sources.append({"kind": "tool_output", "state": "missing"})
            else:
                _attach(self, ownership["content_ref"], "tool_output", sources, objects,
                        media_type=ownership["media_type"])
    missing = any(source["state"] == "missing" for source in sources)
    return {"record": record, "sources": sources, "issues": issues,
            "integrity": "missing" if missing else "excerpt" if issues else "complete"}


def _capture_request_bases(self: ExperiencePort, metadata: dict, reference: str,
                           sources: list[dict], objects: dict[str, dict]) -> None:
    seen = {reference}
    while "base" in metadata:
        base = metadata["base"]
        if not isinstance(base, str) or not base.startswith("trace-object:") or base in seen:
            sources.append({"kind": "request_base", "state": "missing"})
            return
        seen.add(base)
        entry = _attach(self, base, "request_base", sources, objects, media_type=_TRACE_TYPE)
        if entry is None:
            return
        metadata = entry["trace"]


def _find_case(self: ExperiencePort, case_id: str):
    return self._state.execute("SELECT * FROM experience_cases WHERE case_id=?", (case_id,)).fetchone()


def _find_selection(self: ExperiencePort, trace_id: str, first: int, last: int, *, excluding: str = ""):
    return self._state.execute(
        """SELECT * FROM experience_cases WHERE trace_id=? AND first_sequence=? AND last_sequence=?
           AND case_id<>? ORDER BY created_at DESC LIMIT 1""", (trace_id, first, last, excluding),
    ).fetchone()


def retained_sequence(self: ExperiencePort, trace_id: str) -> int:
    """Keep a resumed trace from reusing the identity of retained events."""
    with self._state_lock:
        row = self._state.execute("SELECT MAX(last_sequence) FROM experience_cases WHERE trace_id=?",
                                  (trace_id,)).fetchone()
    return int(row[0] or 0)


def _case_receipt(self: ExperiencePort, row) -> dict:
    return {
        "case_id": row["case_id"], "version": row["manifest_ref"], "scope": "instance",
        "project_id": self.paths.project_id, "reason": row["reason"], "created_at": row["created_at"],
        "source": {"trace_id": row["trace_id"], "first_seq": row["first_sequence"],
                   "last_seq": row["last_sequence"]},
        "integrity": row["integrity"], "event_count": row["event_count"],
        "transfer": {"kind": "capture", "id": row["case_id"], "status": "committed",
                     "added_bytes": row["added_bytes"]},
    }


def list_experiences(self: ExperiencePort, *, before: int | None, limit: int, include_cold: bool = False,
                     include_use: bool = False) -> dict:
    self._ensure_open()
    if (type(limit) is not int or not 1 <= limit <= 100 or type(include_cold) is not bool
            or (before is not None and (type(before) is not int or not 1 <= before <= (1 << 63) - 1))):
        raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Use a valid case-list page.")
    with self._state_lock:
        # Only the local recall path requests the use for prefiltering. Public
        # case receipts and archived manifests retain their original identity.
        use = (", (SELECT payload_json FROM experience_uses WHERE case_id=experience_cases.case_id) AS saved_use"
               if include_use else "")
        rows = self._state.execute(
            f"""SELECT *{use} FROM experience_cases WHERE state='committed' AND removed_at IS NULL
               AND (retain_until IS NULL OR retain_until>?)
               AND (? OR cold=0) AND (? IS NULL OR ordinal < ?)
               ORDER BY ordinal DESC LIMIT ?""",
            (_utc_now(), include_cold, before, before, limit + 1),
        ).fetchall()
    cases = [_case_receipt(self, row) for row in rows[:limit]]
    if include_use:
        for case, row in zip(cases, rows):
            if row["saved_use"]:
                case["saved_use"] = json.loads(row["saved_use"])
    return {"cases": cases,
            "next_before": rows[limit - 1]["ordinal"] if len(rows) > limit else None}


def _missing_case():
    return ExperienceError("EXPERIENCE_CASE_NOT_FOUND", "No such experience in this project.")


def case_is_available(row, now: str) -> bool:
    return (row is not None and row["removed_at"] is None
            and (row["retain_until"] is None or row["retain_until"] > now))


def case_row(self: ExperiencePort, case_id: str):
    self._ensure_open()
    if not isinstance(case_id, str) or not re.fullmatch(r"case_[a-f0-9]{64}", case_id):
        raise _missing_case()
    with self._state_lock:
        return _find_case(self, case_id)


def case_discoverability(self: ExperiencePort, case_id: str, version: str) -> str:
    row = case_row(self, case_id)
    if (not case_is_available(row, _utc_now()) or row["state"] != "committed" or row["manifest_ref"] != version):
        return "unavailable"
    return "cold" if row["cold"] else "active"


def _load_case(self: ExperiencePort, case_id: str, *, state: str = "committed") -> tuple[dict, dict]:
    row = case_row(self, case_id)
    if not case_is_available(row, _utc_now()) or row["state"] != state:
        raise _missing_case()
    receipt = _case_receipt(self, row)
    manifest = json.loads(self.read_blob(receipt["version"], repair=False))
    return receipt, manifest


def load_version(self: ExperiencePort, case_id: str, version: str) -> tuple[dict, dict]:
    receipt, manifest = _load_case(self, case_id)
    if receipt["version"] != version:
        raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Select the exact case version.")
    return receipt, manifest


def action_record(record: dict) -> dict | None:
    receipt = record.get("receipt")
    if record.get("event") != "tool_result" or not isinstance(receipt, dict):
        return None
    return {
        "seq": record["seq"], "tool_name": record.get("tool_name"),
        "tool_call_id": record.get("tool_call_id"),
        "receipt": {key: receipt[key] for key in (
            "receipt_id", "execution_id", "call_index", "succeeded", "effect", "effect_state", "committed",
        ) if key in receipt},
        "rolled_back": bool(record.get("rolled_back")),
    }


def replay_experience(self: ExperiencePort, case_id: str, version: str,
                      sequences: set[int] | None = None) -> dict:
    _, manifest = load_version(self, case_id, version)
    actions = []
    for event in manifest["events"]:
        record = event["record"]
        if sequences is None or record["seq"] in sequences:
            action = action_record(record)
            if action is not None:
                actions.append(action)
    return {"representation": "experience_action_history", "actions": actions}


def selected_source(manifest: dict, seq: int, source: int) -> tuple[dict, dict]:
    event = next((item for item in manifest["events"] if item["record"]["seq"] == seq), None)
    if event is None or not 0 <= source < len(event["sources"]):
        raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", "Select a source in this case.")
    return event["record"], event["sources"][source]


def open_experience(self: ExperiencePort, case_id: str) -> dict:
    receipt, manifest = _load_case(self, case_id)
    return _case_view(receipt, manifest)


def _case_view(receipt: dict, manifest: dict) -> dict:
    events = []
    for saved in manifest["events"]:
        record = saved["record"]
        events.append({
            "seq": record["seq"], "event": record.get("event", "trace_event"), "time": record.get("time"),
            "tool_name": record.get("tool_name"), "integrity": saved["integrity"],
            "sources": saved["sources"], "issues": saved["issues"],
        })
    return {**receipt, "source": manifest["source"], "events": events, "missing_sequences": manifest["missing_sequences"],
            **({"nomination": manifest["nomination"]} if "nomination" in manifest else {})}


def open_pending_capture(self: ExperiencePort, pending_id: str, version: str) -> dict:
    self._ensure_open()
    with self._state_lock:
        entry = transfers.find(self._state, self.paths.project_id, pending_id)
        transfers.require_version(entry, version)
        if entry["status"] != "pending" or entry["expires_at"] <= _utc_now():
            return transfers.open_pending(self, self.paths.project_id, pending_id, version)
        receipt, manifest = _load_case(self, entry["subject"], state="pending")
        manifest = _reviewed_manifest(manifest, json.loads(entry["payload_json"]))
        preview = _case_view(receipt, manifest)
        preview.update(reason=manifest["reason"], integrity=manifest["integrity"], event_count=len(manifest["events"]))
        preview["transfer"] = {"kind": "capture", "id": pending_id, "status": "pending"}
        return {**transfers.public_item(entry, detail=True), "preview": preview}


def read_pending_capture_source(self: ExperiencePort, pending_id: str, version: str, seq: int,
                                source: int, offset: int) -> dict:
    self._ensure_open()
    _validate_source_page(seq, source, offset)
    with self._state_lock:
        entry = transfers.find(self._state, self.paths.project_id, pending_id)
        transfers.require_version(entry, version)
        if entry["status"] != "pending" or entry["expires_at"] <= _utc_now():
            raise ExperienceError("EXPERIENCE_PENDING_INACTIVE", "This capture candidate is no longer pending.")
        receipt, manifest = _load_case(self, entry["subject"], state="pending")
        return _read_source(self, receipt, _reviewed_manifest(manifest, json.loads(entry["payload_json"])),
                            seq, source, offset)


def pending_capture_evidence(self: ExperiencePort, pending_id: str, version: str, *,
                             first_seq: int, last_seq: int) -> tuple[list[dict], dict]:
    self._ensure_open()
    with self._state_lock:
        entry = transfers.find(self._state, self.paths.project_id, pending_id)
        transfers.require_pending(entry, version)
        _, manifest = _load_case(self, entry["subject"], state="pending")
        # Narrow the saved selection before choosing excerpts or falling back to a user report.
        reviewed = _reviewed_manifest(manifest, json.loads(entry["payload_json"]))
        source = reviewed["source"]
        if not source["first_seq"] <= first_seq <= last_seq <= source["last_seq"]:
            raise ExperienceError("EXPERIENCE_SELECTION_INVALID", "Select events within the reviewed range.")
        if (first_seq, last_seq) != (source["first_seq"], source["last_seq"]):
            reviewed = _reviewed_manifest(reviewed, {"first_seq": first_seq, "last_seq": last_seq,
                                                      "review_reason": reviewed["reason"]})
        provenance = {key: reviewed[key] for key in ("source", "nomination", "integrity") if key in reviewed}
        events = reviewed["events"]
        results = [item["record"] for item in events
                   if item["record"].get("event") == "tool_result"
                   and isinstance(item["record"].get("result_preview"), str)
                   and item["record"]["result_preview"]][-6:]
        if results:
            return [{"seq": record["seq"], "tool": record.get("tool_name", ""),
                     "excerpt": record["result_preview"][:600]} for record in results], provenance
        # A noteworthy observation can originate in the user's report.
        for event in events:
            record = event["record"]
            if record.get("event") == "experience_document_captured":
                for index, source in enumerate(event["sources"]):
                    if source["kind"] == "document_text" and source["state"] == "available":
                        text = self.read_blob("sha256:" + source["sha256"], repair=False).decode("utf-8")
                        return [{"seq": record["seq"], "source": index, "excerpt": text}], provenance
            if record.get("event") == "task_admitted":
                for index, source in enumerate(event["sources"]):
                    if source["kind"] == "detail" and source["state"] == "available":
                        detail = json.loads(self.read_blob("sha256:" + source["sha256"], repair=False))
                        if isinstance(detail, dict) and isinstance(detail.get("instruction"), str):
                            return [{"seq": record["seq"], "source": index, "excerpt": detail["instruction"][:600]}], provenance
        return [], provenance


def read_experience_source(self: ExperiencePort, case_id: str, seq: int,
                           source: int, offset: int) -> dict:
    _validate_source_page(seq, source, offset)
    receipt, manifest = _load_case(self, case_id)
    return _read_source(self, receipt, manifest, seq, source, offset)


def _validate_source_page(seq: int, source: int, offset: int) -> None:
    if type(seq) is not int or type(source) is not int:
        raise ExperienceError("EXPERIENCE_SOURCE_NOT_FOUND", "Select a source in this case.")
    if type(offset) is not int or offset < 0:
        raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Use a valid source offset.")


def _read_source(self: ExperiencePort, receipt: dict, manifest: dict, seq: int,
                 source: int, offset: int) -> dict:
    from backend.core.loop.request_input import text_source_page
    from backend.core.loop.trace_record import read_record_view

    record, descriptor = selected_source(manifest, seq, source)
    if descriptor["state"] == "missing":
        raise ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", "This source was missing at capture.")
    kind = descriptor["kind"]
    if kind == "event":
        value = json.dumps(record, ensure_ascii=False, indent=2)
    else:
        raw = self.read_blob("sha256:" + descriptor["sha256"], repair=False)
        if kind in {"tool_output", "document_text"}:
            value = raw.decode("utf-8")
        else:
            detail = json.loads(raw)
            if kind == "file_content":
                try:
                    page = read_record_view(lambda _: detail, "", source_index=0, offset=offset)
                except ValueError as exc:
                    raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Use a valid source offset.") from exc
                return {**page, "source_index": source, "sha256": descriptor["sha256"],
                        "version": receipt["version"]}
            value = json.dumps(detail, ensure_ascii=False, indent=2)
    try:
        page = text_source_page(value, source, offset, representation="experience_source_page")
    except ValueError as exc:
        raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Use a valid source offset.") from exc
    return {**page, "sha256": descriptor["sha256"], "version": receipt["version"]}
