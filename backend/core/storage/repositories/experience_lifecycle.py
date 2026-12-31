"""Owner-side lifetime control and recoverable removal of retained experiences."""
from __future__ import annotations

import json

from ..models import ExperienceError
from ..support import _utc_now
from ..transactions import authoritative_transaction
from . import experience as cases
from . import experience_pending as transfers
from .ports import ExperiencePort

_MAINTENANCE_BATCH = 32


def _current(storage, case_id, version):
    row = cases.case_row(storage, case_id)
    if row is None or row["state"] != "committed":
        raise cases._missing_case()
    if (row["removed_version"] or row["manifest_ref"]) != version:
        raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Read and confirm the current experience version.")
    return row


def configure(storage: ExperiencePort, case_id: str, version: str, cold: bool | None, retain_until: str | None,
              *, update_deadline: bool) -> dict:
    storage._ensure_open()
    with storage._state_lock, authoritative_transaction(storage._state):
        now = _utc_now()
        row = _current(storage, case_id, version)
        if not cases.case_is_available(row, now):
            raise cases._missing_case()
        if cold is None:
            cold = bool(row["cold"])
        if not update_deadline:
            retain_until = row["retain_until"]
        if retain_until is not None and retain_until <= now:
            raise ExperienceError("EXPERIENCE_RETENTION_INVALID", "Choose a future retention deadline.")
        if (cold, retain_until) != (bool(row["cold"]), row["retain_until"]):
            storage._reserve_authoritative_write(1024)
            storage._state.execute("UPDATE experience_cases SET cold=?,retain_until=? WHERE case_id=?",
                                   (cold, retain_until, case_id))
    return {"case_id": case_id, "version": version, "project_id": storage.paths.project_id,
            "cold": cold, "retain_until": retain_until}


def _release_locked(storage: ExperiencePort, case_id: str, now: str) -> None:
    """Scrub owned content and release references. The existing CAS worker reclaims bytes."""
    db = storage._state
    owner = storage.paths.project_id
    use = db.execute("SELECT pending_id FROM experience_uses WHERE case_id=?", (case_id,)).fetchone()
    pending_ids = [transfers.identity("run", owner, case_id)]
    if use is not None:
        pending_ids.append(use["pending_id"])
    storage._reserve_authoritative_write(4096)
    for pending_id in pending_ids:
        row = transfers.find(db, owner, pending_id)
        if row is None or row["status"] != "committed":
            continue
        receipt = json.loads(row["result_json"])
        receipt.pop("case", None)
        receipt["case_status"] = "removed"
        db.execute("UPDATE experience_pending SET result_json=? WHERE pending_id=?",
                   (transfers.encode(receipt), pending_id))
    db.execute("DELETE FROM experience_uses WHERE case_id=?", (case_id,))
    db.execute("DELETE FROM experience_corrections WHERE case_id=?", (case_id,))
    db.execute("DELETE FROM object_refs WHERE owner_type=? AND owner_id=?", (transfers.CASE_OWNER, case_id))
    # Keep identity and the Trace high-water mark for idempotent deletion and
    # sequence allocation. An empty manifest column is never a CAS root.
    db.execute("""UPDATE experience_cases SET removed_version=manifest_ref, removed_at=?,
                  manifest_ref='',reason='',integrity='missing',event_count=0,added_bytes=0 WHERE case_id=?""",
               (now, case_id))


def remove(storage: ExperiencePort, case_id: str, version: str) -> dict:
    storage._ensure_open()
    with storage._state_lock, authoritative_transaction(storage._state):
        row = _current(storage, case_id, version)
        removed_at = row["removed_at"]
        if removed_at is None:
            removed_at = _utc_now()
            _release_locked(storage, case_id, removed_at)
    return {"case_id": case_id, "version": version, "project_id": storage.paths.project_id,
            "status": "removed", "removed_at": removed_at}


def expire_cases(storage: ExperiencePort) -> int:
    storage._ensure_open()
    now = _utc_now()
    due = """SELECT case_id FROM experience_cases WHERE removed_at IS NULL AND retain_until<=?
             AND state='committed' ORDER BY retain_until,case_id LIMIT ?"""
    with storage._state_lock:
        if storage._state.execute(due, (now, 1)).fetchone() is None:
            return 0
        with authoritative_transaction(storage._state):
            rows = storage._state.execute(due, (now, _MAINTENANCE_BATCH)).fetchall()
            for row in rows:
                _release_locked(storage, row["case_id"], now)
    return len(rows)


def removed_sharing(storage: ExperiencePort, case_id: str | None = None) -> list[str]:
    storage._ensure_open()
    with storage._state_lock:
        return [row["case_id"] for row in storage._state.execute(
            """SELECT case_id FROM experience_cases WHERE removed_at IS NOT NULL AND sharing_cleaned=0
               AND (? IS NULL OR case_id=?) ORDER BY removed_at,case_id LIMIT ?""",
            (case_id, case_id, _MAINTENANCE_BATCH),
        )]


def mark_sharing_cleaned(storage: ExperiencePort, case_id: str) -> None:
    storage._ensure_open()
    with storage._state_lock, authoritative_transaction(storage._state):
        storage._reserve_authoritative_write(1024)
        storage._state.execute("UPDATE experience_cases SET sharing_cleaned=1 WHERE case_id=? AND removed_at IS NOT NULL",
                               (case_id,))
