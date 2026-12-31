"""Authoritative shared views in the existing per-profile knowledge store."""
from __future__ import annotations

import json

from ..experience_index import (
    Contrast, SearchTerms, contrast_projection, definition_headers, matched_index_contrasts,
    matched_index_topics,
)
from ..models import ExperienceError
from ..support import _utc_now
from ..transactions import authoritative_transaction
from . import experience_pending as transfers
from .ports import ExperiencePort

MAX_SHARED_PER_OWNER = 256


def prepare_share(storage: ExperiencePort, owner: str, request_id: str, payload: dict, verify_source) -> dict:
    storage._ensure_open()
    pending_id = transfers.identity("share", owner, request_id)
    subject = transfers.identity("selection", transfers.encode(payload))
    with storage._state_lock, authoritative_transaction(storage._state):
        now = _utc_now()
        transfers.expire_locked(storage, owner, transfers.SHARE, now)
        existing = transfers.find(storage._state, owner, pending_id)
        if existing is not None:
            if existing["subject"] != subject:
                raise ExperienceError("EXPERIENCE_REQUEST_CONFLICT", "Use a new request ID for a different selection.")
            return transfers.public_item(existing, detail=True)
        verify_source(payload)
        if not payload["audience"]:
            # A second click can carry a fresh request_id. Reopen an identical
            # active proposal, preserving any edits made since its creation.
            draft = storage._state.execute(
                """SELECT * FROM experience_pending WHERE owner_id=? AND kind=?
                   AND status='pending' AND subject=? ORDER BY creation_time DESC LIMIT 1""",
                (owner, transfers.SHARE, subject),
            ).fetchone()
            if draft is not None:
                return transfers.public_item(draft, detail=True)
        row = transfers.create_locked(storage, owner, pending_id, transfers.SHARE, subject,
                                      payload["title"], payload, now)
        return transfers.public_item(row, detail=True)


def revise_share(storage: ExperiencePort, owner: str, pending_id: str, version: str,
                 payload: dict, verify_source) -> dict:
    storage._ensure_open()
    with storage._state_lock, authoritative_transaction(storage._state):
        row = transfers.find(storage._state, owner, pending_id)
        transfers.require_pending(row, version)
        verify_source(payload)
        return transfers.revise_locked(storage, row, payload["title"], payload)


def resolve_share(storage: ExperiencePort, owner: str, pending_id: str, version: str,
                  action: str, verify_source) -> dict:
    storage._ensure_open()
    db = storage._state
    with storage._state_lock, authoritative_transaction(db):
        now = _utc_now()
        transfers.expire_locked(storage, owner, transfers.SHARE, now)
        row = transfers.find(db, owner, pending_id)
        transfers.require_version(row, version)
        if row["status"] == "pending":
            if action == "accept":
                payload = json.loads(row["payload_json"])
                verify_source(payload)
                count = db.execute(
                    "SELECT COUNT(*) FROM experience_shared_views WHERE owner_id=? AND revoked_at IS NULL", (owner,),
                ).fetchone()[0]
                if count >= MAX_SHARED_PER_OWNER:
                    raise ExperienceError("EXPERIENCE_SHARE_LIMIT", "Revoke a shared view before publishing another.",
                                          limit=MAX_SHARED_PER_OWNER)
                storage._reserve_authoritative_write(len(row["payload_json"].encode("utf-8"))
                                                     + 512 * (len(payload["audience"]) + 1))
                db.execute(
                    """INSERT INTO experience_shared_views(share_id,owner_id,version,published_at,payload_json,source_case_id)
                       VALUES(?,?,?,?,?,?)""", (pending_id, owner, version, now, row["payload_json"], payload["case_id"]),
                )
                db.executemany("INSERT INTO experience_shared_grants(share_id,target_id,access) VALUES(?,?,?)",
                               [(pending_id, grant["project_id"], grant["access"]) for grant in payload["audience"]])
                transfers.finish_locked(db, pending_id, "committed",
                                        {"share": {"share_id": pending_id, "version": version, "scope": "abstract"}})
            else:
                transfers.finish_locked(db, pending_id, "discarded")
        return transfers.public_item(transfers.find(db, owner, pending_id))


def _missing():
    return ExperienceError("EXPERIENCE_SHARE_NOT_FOUND", "No such shared experience in this project's scope.")


def revoke_share(storage: ExperiencePort, owner: str, share_id: str, version: str,
                 target_project_id: str | None) -> dict:
    storage._ensure_open()
    db = storage._state
    with storage._state_lock, authoritative_transaction(db):
        row = db.execute("SELECT * FROM experience_shared_views WHERE share_id=? AND owner_id=?",
                         (share_id, owner)).fetchone()
        if row is None:
            raise _missing()
        if version != row["version"]:
            raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Read and confirm the current shared version.")
        if row["revoked_at"] is None:
            storage._reserve_authoritative_write(1024)
            if target_project_id is None:
                db.execute("DELETE FROM experience_shared_grants WHERE share_id=?", (share_id,))
            else:
                db.execute("DELETE FROM experience_shared_grants WHERE share_id=? AND target_id=?",
                           (share_id, target_project_id))
            if db.execute("SELECT 1 FROM experience_shared_grants WHERE share_id=? LIMIT 1", (share_id,)).fetchone() is None:
                db.execute("UPDATE experience_shared_views SET revoked_at=?, payload_json='{}' WHERE share_id=?",
                           (_utc_now(), share_id))
        return {"share_id": share_id, "version": version, "project_id": owner, "status": "revoked",
                "target_project_id": target_project_id}


def _projection(row, payload: dict) -> dict:
    return {"share_id": row["share_id"], "version": row["version"], "scope": "abstract",
            "title": payload["title"], "keywords": payload["keywords"], "access": row["access"],
            "published_at": row["published_at"]}


def search_shared(storage: ExperiencePort, viewer: str, query: str, limit: int,
                  active_workspaces: set[str], source_state, *, include_cold: bool = False,
                  model_route: tuple[str, str] | None = None, relation: str = "",
                  topics: tuple[str, ...] = (), contrasts: tuple[Contrast, ...] = (),
                  model_discoverable=None, definitions: frozenset[str] = frozenset()) -> list[dict]:
    storage._ensure_open()
    model_guard = ""
    parameters = (viewer,)
    if model_route is not None:
        model_guard = """AND g.access IN ('excerpt','original') AND EXISTS (
            SELECT 1 FROM experience_shared_egress e WHERE e.share_id=g.share_id
              AND e.target_id=g.target_id AND e.purpose='model_read'
              AND e.provider_id=? AND e.provider_revision=?)"""
        parameters += model_route
    with storage._state_lock:
        rows = storage._state.execute(
            f"""SELECT v.*, g.access FROM experience_shared_grants g
               JOIN experience_shared_views v ON g.share_id=v.share_id
               WHERE g.target_id=? AND v.revoked_at IS NULL {model_guard}
               ORDER BY v.published_at DESC, v.share_id""", parameters,
        ).fetchall()
    searching = bool(query.strip() or relation or topics or contrasts)
    terms = SearchTerms(query, relation)
    matches = []
    for row in rows:
        payload = json.loads(row["payload_json"])
        if payload["workspace"] not in active_workspaces:
            continue
        declaration_hits = 0
        if definitions:
            if row["access"] == "discover":
                continue
            declaration_hits = len(definitions.intersection(definition_headers(payload["excerpt"])))
            if not declaration_hits:
                continue
        if model_route is not None:
            fields = [payload["excerpt"]]
        else:
            fields = [payload["title"], *payload["keywords"]]
            # Claim-bound excerpts can become unreadable when upstream evidence is withdrawn.
            if row["access"] != "discover" and not payload.get("claim_ids"):
                fields.append(payload["excerpt"])
        lexical = terms.lexical_score("\n".join(fields))
        indexed, matched_topics, matched_contrasts = 0, [], ()
        if row["access"] != "discover" and (model_route is not None or not payload.get("claim_ids")):
            hints = payload.get("index_hints")
            indexed = terms.index_score(hints)
            matched_topics = matched_index_topics(hints, topics)
            matched_contrasts = matched_index_contrasts(hints, contrasts)
        if lexical or indexed or matched_topics or matched_contrasts or not searching:
            priority = (declaration_hits, lexical + indexed, bool(matched_topics))
            matches.append((priority, row, payload, lexical, indexed, matched_topics, matched_contrasts))
    matches.sort(key=lambda match: match[0], reverse=True)
    items, leads = [], []
    uncovered = set(contrasts)
    for _, row, payload, lexical, indexed, matched_topics, matched_contrasts in matches:
        covers = uncovered.intersection(matched_contrasts)
        if len(items) >= limit and not covers:
            if not uncovered:
                break
            continue
        state = source_state(payload, row["owner_id"])
        if state == "unavailable" or (state == "cold" and not include_cold):
            continue
        item = _projection(row, payload)
        if model_discoverable is not None and not model_discoverable(item, payload, row["owner_id"]):
            continue
        if indexed or matched_topics or matched_contrasts:
            item["match_basis"] = [kind for kind, hit in (
                ("text", lexical), ("index", indexed), ("topic", matched_topics), ("contrast", matched_contrasts),
            ) if hit]
        if matched_topics:
            item["matched_topics"] = matched_topics
        if matched_contrasts:
            item["matched_contrasts"] = contrast_projection(matched_contrasts)
        if state == "cold":
            item["cold"] = True
        if covers:
            # Preserve one available lead per requested contrast plus the
            # regular ranked results, all within the original result limit.
            leads.append(item)
            uncovered -= covers
        if len(items) < limit:
            items.append(item)
    return list({item["share_id"]: item for item in [*leads, *items]}.values())[:limit]


def forget_case(storage: ExperiencePort, owner: str, case_id: str) -> None:
    """Clear only projections and grants belonging to the removed source."""
    storage._ensure_open()
    db = storage._state
    with storage._state_lock, authoritative_transaction(db):
        views = db.execute(
            """SELECT share_id FROM experience_shared_views WHERE owner_id=? AND source_case_id=?
               AND revoked_at IS NULL""", (owner, case_id),
        ).fetchall()
        drafts = [row for row in db.execute(
            """SELECT pending_id,payload_json,expires_at FROM experience_pending WHERE owner_id=?
               AND kind=? AND status='pending'""", (owner, transfers.SHARE),
        ) if json.loads(row["payload_json"]).get("case_id") == case_id]
        if views or drafts:
            storage._reserve_authoritative_write(512 * (len(views) + len(drafts) + 1))
        now = _utc_now()
        for row in views:
            share_id = row["share_id"]
            db.execute("DELETE FROM experience_shared_grants WHERE share_id=?", (share_id,))
            db.execute("""UPDATE experience_shared_views SET revoked_at=?,payload_json='{}',source_removed=1
                          WHERE share_id=?""", (now, share_id))
        for row in drafts:
            transfers.finish_locked(db, row["pending_id"], "expired" if row["expires_at"] <= now else "discarded")


def source_removed(storage: ExperiencePort, share_id: str, version: str) -> bool:
    storage._ensure_open()
    with storage._state_lock:
        return storage._state.execute(
            "SELECT 1 FROM experience_shared_views WHERE share_id=? AND version=? AND source_removed=1",
            (share_id, version),
        ).fetchone() is not None


def read_binding(storage: ExperiencePort, viewer: str, share_id: str, version: str,
                 active_workspaces: set[str]) -> tuple[dict, dict, str]:
    storage._ensure_open()
    with storage._state_lock:
        row = storage._state.execute(
            """SELECT v.*,g.access FROM experience_shared_grants g
               JOIN experience_shared_views v ON v.share_id=g.share_id
               WHERE g.target_id=? AND v.share_id=? AND v.version=? AND v.revoked_at IS NULL""",
            (viewer, share_id, version),
        ).fetchone()
    if row is None:
        raise _missing()
    payload = json.loads(row["payload_json"])
    if payload["workspace"] not in active_workspaces:
        raise _missing()
    return _projection(row, payload), payload, row["owner_id"]


def read_shared(storage: ExperiencePort, viewer: str, share_id: str, version: str,
                active_workspaces: set[str], *, original: tuple[int, int] | None = None) -> dict:
    view, payload, owner = read_binding(storage, viewer, share_id, version, active_workspaces)
    if original is not None:
        if view["access"] != "original" or list(original) not in payload["originals"]:
            raise _missing()
        return {"workspace": payload["workspace"], "owner_id": owner,
                "case_id": payload["case_id"], "case_version": payload["case_version"]}
    if view["access"] != "discover":
        view["excerpt"] = payload["excerpt"]
        if payload.get("index_hints"):
            view["index_hints"] = payload["index_hints"]
    if view["access"] == "original":
        view["sources"] = [{"seq": seq, "source": source} for seq, source in payload["originals"]]
    return view


def configure_egress(storage: ExperiencePort, owner: str, share_id: str, version: str, target: str,
                     purpose: str, provider_id: str, revision: str, *, allow: bool, replace: bool = True) -> dict:
    storage._ensure_open()
    db = storage._state
    with storage._state_lock, authoritative_transaction(db):
        row = db.execute(
            """SELECT v.payload_json,g.access FROM experience_shared_views v
               JOIN experience_shared_grants g ON v.share_id=g.share_id
               WHERE v.share_id=? AND v.owner_id=? AND v.version=? AND v.revoked_at IS NULL AND g.target_id=?""",
            (share_id, owner, version, target),
        ).fetchone()
        key = (share_id, target, purpose, provider_id, revision)
        if row is None:
            raise _missing()
        if not replace:
            existing = db.execute(
                """SELECT provider_id,provider_revision FROM experience_shared_egress
                   WHERE share_id=? AND target_id=? AND purpose=?""", key[:3],
            ).fetchone()
            if existing and tuple(existing) != key[3:]:
                raise ExperienceError("EXPERIENCE_VERSION_CHANGED", "Review the current model grant before changing it.")
        if allow and (row["access"] == "discover" or not json.loads(row["payload_json"])["excerpt"]):
            raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This audience has no approved excerpt to send.")
        storage._reserve_authoritative_write(1024)
        if allow:
            db.execute(
                """INSERT INTO experience_shared_egress(share_id,target_id,purpose,provider_id,provider_revision)
                   VALUES(?,?,?,?,?) ON CONFLICT(share_id,target_id,purpose) DO UPDATE SET
                   provider_id=excluded.provider_id,provider_revision=excluded.provider_revision""", key,
            )
        else:
            db.execute(
                """DELETE FROM experience_shared_egress WHERE share_id=? AND target_id=? AND purpose=?
                   AND provider_id=? AND provider_revision=?""", key,
            )
        return {"share_id": share_id, "version": version, "target_project_id": target, "purpose": purpose,
                "provider_id": provider_id, "provider_revision": revision, "allowed": allow}


def authorized_excerpt(storage: ExperiencePort, viewer: str, share_id: str, version: str, purpose: str,
                       provider_id: str, revision: str, active_workspaces: set[str], source_state) -> str:
    storage._ensure_open()
    with storage._state_lock:
        row = storage._state.execute(
            """SELECT v.payload_json,v.owner_id FROM experience_shared_grants g
               JOIN experience_shared_views v ON g.share_id=v.share_id
               JOIN experience_shared_egress e ON g.share_id=e.share_id AND g.target_id=e.target_id
               WHERE g.target_id=? AND v.share_id=? AND v.version=? AND v.revoked_at IS NULL
                 AND g.access IN ('excerpt','original') AND e.purpose=? AND e.provider_id=?
                 AND e.provider_revision=?""", (viewer, share_id, version, purpose, provider_id, revision),
        ).fetchone()
    if row is not None:
        payload = json.loads(row["payload_json"])
        if (payload["workspace"] in active_workspaces and payload["excerpt"]
                and source_state(payload, row["owner_id"]) != "unavailable"):
            return payload["excerpt"]
    raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This project has no approved excerpt for the selected service and purpose.")
