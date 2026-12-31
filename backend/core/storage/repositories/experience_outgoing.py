"""Owner-only published recipients. Never project the historical audience as current grants."""
import json

from .ports import ExperiencePort


def outgoing(storage: ExperiencePort, owner: str, after: tuple[str, str], limit: int) -> dict:
    storage._ensure_open()
    with storage._state_lock:
        rows = storage._state.execute(
            """SELECT v.share_id,v.version,v.payload_json,g.target_id,g.access,e.provider_id,e.provider_revision
               FROM experience_shared_views v JOIN experience_shared_grants g ON v.share_id=g.share_id
               LEFT JOIN experience_shared_egress e ON g.share_id=e.share_id AND g.target_id=e.target_id
                 AND e.purpose='model_read'
               WHERE v.owner_id=? AND v.revoked_at IS NULL AND (v.share_id,g.target_id)>(?,?)
               ORDER BY v.share_id,g.target_id LIMIT ?""", (owner, *after, limit+1)
        ).fetchall()
    items = []
    for row in rows[:limit]:
        payload = json.loads(row["payload_json"])
        target = next(g for g in payload["audience"] if g["project_id"] == row["target_id"])
        items.append({
            "share_id": row["share_id"], "version": row["version"], "project": target["project"],
            "target_project_id": row["target_id"], "access": row["access"], "title": payload["title"],
            "excerpt": payload["excerpt"] if row["access"] != "discover" else "",
            "index_hints": payload.get("index_hints", []) if row["access"] != "discover" else [],
            "provider_id": row["provider_id"], "provider_revision": row["provider_revision"],
        })
    return {"items": items, "next": [rows[limit-1]["share_id"], rows[limit-1]["target_id"]] if len(rows)>limit else None}
