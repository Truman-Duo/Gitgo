"""Persistence shared by project capture and owner-scoped share review."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta

from ..models import ExperienceError
from ..support import _utc_now
from ..transactions import authoritative_transaction
from .ports import ExperiencePort

RUN = "run_to_instance"
SHARE = "instance_to_abstract"
USE = "abstract_to_instance"
PENDING_TTL = timedelta(days=7)
MAX_PENDING = 32
CASE_OWNER = "experience_case"


def encode(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def identity(prefix: str, *parts: str) -> str:
    return prefix + "_" + hashlib.sha256(encode(parts).encode("utf-8")).hexdigest()


def find(db, owner: str, pending_id: str):
    return db.execute("SELECT * FROM experience_pending WHERE owner_id=? AND pending_id=?",
                      (owner, pending_id)).fetchone()


def public_item(row, *, detail: bool = False) -> dict:
    result = {
        "pending_id": row["pending_id"], "project_id": row["owner_id"], "kind": row["kind"],
        "version": row["version"], "summary": row["summary"], "status": row["status"],
        "created_at": row["creation_time"], "expires_at": row["expires_at"],
    }
    if row["status"] == "pending" and detail:
        result["candidate"] = json.loads(row["payload_json"])
    if row["status"] != "pending":
        result.update(json.loads(row["result_json"]))
    return result


def list_pending(storage: ExperiencePort, owner: str, kind: str, source_available=None) -> list[dict]:
    storage._ensure_open()
    expire_pending(storage, owner, kind)
    with storage._state_lock:
        rows = storage._state.execute(
            """SELECT * FROM experience_pending WHERE owner_id=? AND kind=? AND status='pending'
               AND expires_at>? ORDER BY creation_time DESC, pending_id""",
            (owner, kind, _utc_now()),
        ).fetchall()
    return [public_item(row) for row in rows if source_available is None
            or source_available(json.loads(row["payload_json"]))]


def expire_pending(storage: ExperiencePort, owner: str | None, kind: str) -> int:
    storage._ensure_open()
    now = _utc_now()
    with storage._state_lock:
        due = storage._state.execute(
            """SELECT 1 FROM experience_pending WHERE kind=? AND status='pending'
               AND expires_at<=? AND (? IS NULL OR owner_id=?) LIMIT 1""", (kind, now, owner, owner),
        ).fetchone()
        if due is None:
            return 0
        with authoritative_transaction(storage._state):
            return expire_locked(storage, owner, kind, now)


def open_pending(storage: ExperiencePort, owner: str, pending_id: str, version: str) -> dict:
    storage._ensure_open()
    with storage._state_lock:
        row = find(storage._state, owner, pending_id)
        require_version(row, version)
        if row["status"] == "pending" and row["expires_at"] <= _utc_now():
            return {**public_item(row), "status": "expired", "summary": ""}
        return public_item(row, detail=True)


def expire_locked(storage: ExperiencePort, owner: str | None, kind: str, now: str) -> int:
    db = storage._state
    rows = db.execute(
        """SELECT pending_id,subject FROM experience_pending WHERE kind=? AND status='pending'
           AND expires_at<=? AND (? IS NULL OR owner_id=?) ORDER BY expires_at,pending_id LIMIT ?""",
        (kind, now, owner, owner, MAX_PENDING),
    ).fetchall()
    for row in rows:
        if kind == RUN or kind == USE and row["pending_id"].startswith("run_"):
            release_capture_locked(storage, row["subject"])
        finish_locked(db, row["pending_id"], "expired")
    return len(rows)


def release_capture_locked(storage: ExperiencePort, case_id: str) -> None:
    db = storage._state
    updated = db.execute("DELETE FROM experience_cases WHERE case_id=? AND state='pending'", (case_id,))
    if updated.rowcount:
        db.execute("DELETE FROM object_refs WHERE owner_type=? AND owner_id=?", (CASE_OWNER, case_id))


def create_locked(storage: ExperiencePort, owner: str, pending_id: str, kind: str, subject: str,
                  summary: str, payload: dict, now: str):
    db = storage._state
    require_capacity(storage, owner, kind)
    value = encode(payload)
    expiry = (datetime.fromisoformat(now) + PENDING_TTL).isoformat()
    version = identity("version", pending_id, now, value)
    storage._reserve_authoritative_write(len(value.encode("utf-8")) + len(summary.encode("utf-8")) + 512)
    db.execute(
        """INSERT INTO experience_pending(pending_id,owner_id,kind,version,subject,status,summary,
                          creation_time,expires_at,payload_json)
           VALUES(?,?,?,?,?,'pending',?,?,?,?)
           ON CONFLICT(pending_id) DO UPDATE SET version=excluded.version,status='pending',
               summary=excluded.summary,creation_time=excluded.creation_time,expires_at=excluded.expires_at,
               payload_json=excluded.payload_json,result_json='{}'""",
        (pending_id, owner, kind, version, subject, summary, now, expiry, value),
    )
    return find(db, owner, pending_id)


def require_capacity(storage: ExperiencePort, owner: str, kind: str) -> None:
    count = storage._state.execute(
        "SELECT COUNT(*) FROM experience_pending WHERE owner_id=? AND kind=? AND status='pending'",
        (owner, kind),
    ).fetchone()[0]
    if count >= MAX_PENDING:
        raise ExperienceError("EXPERIENCE_PENDING_LIMIT", "Finish or discard some pending experiences first.",
                              limit=MAX_PENDING)


def require_version(row, version: str) -> None:
    if row is None:
        raise ExperienceError("EXPERIENCE_PENDING_NOT_FOUND", "No such pending experience in this project.")
    if not isinstance(version, str) or version != row["version"]:
        raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Read and confirm the current candidate version.")


def require_pending(row, version: str) -> None:
    require_version(row, version)
    if row["status"] != "pending" or row["expires_at"] <= _utc_now():
        raise ExperienceError("EXPERIENCE_PENDING_INACTIVE", "This experience candidate is no longer pending.")


def revise_locked(storage: ExperiencePort, row, summary: str, payload: dict, *, kind: str | None = None) -> dict:
    value = encode(payload)
    kind = kind or row["kind"]
    if value == row["payload_json"] and kind == row["kind"]:
        return public_item(row, detail=True)
    version = identity("version", row["pending_id"], row["version"], value)
    storage._reserve_authoritative_write(len(value.encode("utf-8")) + len(summary.encode("utf-8")) + 512)
    storage._state.execute(
        """UPDATE experience_pending SET version=?,summary=?,payload_json=?,kind=?
           WHERE pending_id=? AND version=? AND status='pending'""",
        (version, summary, value, kind, row["pending_id"], row["version"]),
    )
    return public_item(find(storage._state, row["owner_id"], row["pending_id"]), detail=True)


def finish_locked(db, pending_id: str, status: str, result: dict | None = None) -> None:
    db.execute(
        """UPDATE experience_pending SET status=?,summary='',payload_json='{}',result_json=?
           WHERE pending_id=? AND status='pending'""",
        (status, encode(result or {}), pending_id),
    )
