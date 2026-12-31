"""Account-scoped Issue and PR observations in the existing Publish ledger.

These are not candidates, grants or integration decisions. Only the original
collaboration send path may attempt an external effect.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone

from backend.core.storage.redaction import redact_for_persistence
from backend.remote.publish_accounts import resolve_secret
from backend.remote.publish_platform import PlatformError, PlatformTarget
from .state import PublishError, digest, find_item, read_ledger


def now():
    return datetime.now(timezone.utc).isoformat()


def scope(project):
    target = PlatformTarget.parse(project.publish_platform or {})
    # Rotation hides cached private data until the same identity is verified
    # again. Neither the credential nor its fingerprint is a UI argument.
    return target, digest([target.scope_id, resolve_secret(target)])


def current(ledger, name, revision=None):
    return find_item({"items": (ledger or {}).get("watches", {})}, name, revision)


def check_scope(row, target, credential):
    if row["scope_id"] != target.scope_id or row["credential"] != credential:
        raise PublishError("PUBLISH_PLATFORM_SCOPE_CHANGED")


def view(row):
    snapshot = row["collaboration"]["snapshots"][-1]
    record = snapshot["document"]
    return {**{key: row.get(key) for key in ("id", "revision", "binding", "resource", "last_seen",
            "disconnected", "conditions", "reviews", "history", "link", "active_review", "remaining", "acknowledged")},
            "title": record["title"], "state": record["state"], "refs": record.get("refs", {}),
            "repository": snapshot["target"]["repository"], "identity": snapshot["identity"]["login"],
            "drafts": [{key: draft.get(key) for key in ("id", "state", "binding", "content", "reason", "result")}
                       for draft in row["collaboration"]["drafts"]]}


def inbox(row, ledger):
    # No private drafts, transcript, candidate bytes or platform bodies in
    # background reads. Only a current, completed opinion can raise a card.
    snapshot = row["collaboration"]["snapshots"][-1]
    latest = next((r for r in reversed(row["reviews"]) if r["binding"] == row["binding"]), None)
    pending = any(d["state"] in {"unknown", "sending"} for d in row["collaboration"]["drafts"])
    link = row.get("link")
    stale = bool(link and ledger["items"].get(link["id"], {}).get("binding") != link["binding"])
    actionable = (not stale and latest and latest["status"] == "observed" and not latest["late"]
                  and not row["disconnected"] and row.get("acknowledged") != row["binding"])
    return {"watch_id": row["id"], "expected_revision": row["revision"], "binding": row["binding"],
            "repository": row["target"]["repository"], "number": row["resource"]["number"],
            "head": snapshot["document"].get("refs", {}).get("head_sha", ""),
            "title": snapshot["document"]["title"], "last_seen": row["last_seen"],
            "pending": pending, "disconnected": row["disconnected"],
            "review": latest["answer"] if actionable else "",
            "deferred": any(c["binding"] == row["binding"] for c in row["conditions"]),
            "eligible": bool(not stale and not latest and not pending and not row["disconnected"]
                             and not row.get("active_review") and row.get("remaining", 0) > 0)}


def listing(project, *, summary=False):
    ledger, _ = read_ledger(project.workspace_path)
    if not (ledger or {}).get("watches"):
        return {"watches": []}
    target, credential = scope(project)
    return {"watches": [(inbox(row, ledger) if summary else view(row)) for row in ledger["watches"].values()
                        if row["scope_id"] == target.scope_id and row["credential"] == credential]}


def facts(snapshot, link):
    """Ignore polling times, ETags, system comments and transient check chatter."""
    document = snapshot["document"]
    return digest({"document": {key: document.get(key) for key in
                   ("id", "number", "title", "body", "refs", "state", "author")},
                   "link": link,
                   "discussion": {key: [{k: event.get(k) for k in
                       ("id", "author", "body", "state", "commit_id", "anchor")}
                       for event in snapshot.get(key, []) if not event.get("system")]
                       for key in ("comments", "reviews", "anchors")}})


def advance(row, snapshot, operation, link=None):
    from .collaboration import _version
    link = row.get("link") if link is None else link
    key = facts(snapshot, link)
    if key != row.get("facts"):
        records = row["collaboration"]["snapshots"]
        if len(records) >= 128:
            raise PublishError("PUBLISH_CAPACITY_REACHED")
        if records:
            row["history"].append({"binding": row["binding"], "observed_at": row["last_seen"],
                                   "refs": records[-1]["document"].get("refs", {}), "link": row.get("link")})
        row["binding"] = digest([row["id"], key, len(records)])
        row["facts"], row["link"] = key, link
        records.append({**redact_for_persistence(snapshot), "target": row["target"], "binding": row["binding"],
                        "id": operation, "observed_at": now(), "document_version": _version(snapshot["document"])})
        row["revision"] += 1
    if row.get("disconnected"):
        row["revision"] += 1
    row.update(last_seen=now(), disconnected="")


def check_pending(row):
    if any(d["state"] in {"sending", "unknown"} for d in row["collaboration"]["drafts"]):
        raise PublishError("PUBLISH_COLLABORATION_RECONCILIATION_REQUIRED")


def acquire(service, resource, target):
    if not isinstance(resource, dict) or resource.get("kind") not in {"pull", "issue"} or not resource.get("number"):
        raise PublishError("PUBLISH_INVALID_ARGUMENTS")
    with service._collaboration_client(target) as client:
        snapshot = client.snapshot(resource, 1)
    if snapshot["document"]["is_pull"] != (resource["kind"] == "pull"):
        raise PublishError("PUBLISH_COLLABORATION_RESOURCE_MISMATCH")
    return snapshot


def watch_key(target, snapshot):
    return digest([target.scope_id, snapshot["identity"]["id"], snapshot["repository"]["id"],
                   snapshot["resource"], snapshot["document"]["id"]])


class WatchMixin:
    def _save_watch(self, ledger, row, ref):
        self.effect_started = True
        self.repo.save(ledger, ref)
        return {"watch_id": row["id"], "revision": row["revision"], "binding": row["binding"],
                "effect_state": "committed", "disconnected": row.get("disconnected", "")}

    def _watch_send(self, *, watch_id, expected_revision, draft_id):
        return self._watch(action="send", watch_id=watch_id, expected_revision=expected_revision, draft_id=draft_id)

    def _watch(self, *, action, watch_id="", expected_revision=None, resource=None, observation="",
               note="", draft=None, draft_id="", candidate_id=""):
        from .service import text
        if self.actor != "local_operator" or (action == "send" and self.command_kind != "watch_send"):
            raise PublishError("PUBLISH_AUTHORIZATION_REQUIRED")
        try:
            target, credential = scope(self.project)
            ledger, ref = self.repo.load()
            if action == "track":
                snapshot = acquire(self, resource, target)
                observed = digest({"target": target.descriptor(), "snapshot": redact_for_persistence(snapshot)})
                if observation != observed:
                    raise PublishError("PUBLISH_PLATFORM_REFRESH_REQUIRED")
                key = watch_key(target, snapshot)
                watches = ledger.setdefault("watches", {})
                if key not in watches and len(watches) >= 256:
                    raise PublishError("PUBLISH_CAPACITY_REACHED")
                row = watches.setdefault(key, {"id": key, "revision": 0, "status": "watching",
                    "resource": resource, "scope_id": target.scope_id, "target": target.descriptor(),
                    "collaboration": {"snapshots": [], "drafts": []}, "history": [], "conditions": [], "reviews": []})
                # A rotated credential can only re-open a pending receipt
                # after we re-observe the exact same platform user and document.
                if row.get("credential") != credential:
                    row.update(remaining=0, revision=row["revision"] + 1)
                row["credential"] = credential
                if not any(d["state"] in {"sending", "unknown"} for d in row["collaboration"]["drafts"]):
                    advance(row, snapshot, self.operation_id)
            else:
                if type(expected_revision) is not int:
                    raise PublishError("PUBLISH_REVISION_CONFLICT")
                row = current(ledger, watch_id, expected_revision)
                check_scope(row, target, credential)
                if action != "reconcile":
                    check_pending(row)
                if action == "refresh":
                    try:
                        snapshot = acquire(self, row["resource"], target)
                        if watch_key(target, snapshot) != row["id"]:
                            raise PlatformError("PUBLISH_PLATFORM_SCOPE_CHANGED")
                        advance(row, snapshot, self.operation_id)
                    except PlatformError as exc:
                        if exc.code == "PUBLISH_PLATFORM_SCOPE_CHANGED":
                            raise
                        if row.get("disconnected") != exc.code:
                            row.update(disconnected=exc.code, revision=row["revision"] + 1)
                elif action in {"enable_reviews", "stop_reviews", "acknowledge"}:
                    if action == "acknowledge":
                        row["acknowledged"] = row["binding"]
                    else:
                        row["remaining"] = 3 if action == "enable_reviews" else 0
                    row["revision"] += 1
                elif action == "recover_review":
                    from .watch_review import recover
                    return recover(self.project, row)
                elif action == "defer":
                    if len(row["conditions"]) >= 128:
                        raise PublishError("PUBLISH_CAPACITY_REACHED")
                    row["conditions"].append({"binding": row["binding"], "at": now(),
                        "note": redact_for_persistence({"note": text(note, 2000)})["note"]})
                    row["revision"] += 1
                elif action == "link":
                    item = find_item(ledger, candidate_id)
                    candidate = item["candidate"]
                    link = {"id": item["id"], "binding": item["binding"], "title": item["title"],
                            "oid": candidate["oid"], "role": candidate["role"], "task_id": item.get("task_id", "")}
                    links = [entry for entry in item.get("task_links", []) if entry["binding"] == item["binding"]]
                    if links:
                        link.update(task_id=links[-1]["linked_task_id"], process_id=links[-1]["process_id"])
                    if row.get("link") != link:
                        row["remaining"] = 0
                        snapshot = row["collaboration"]["snapshots"][-1]
                        # Linking is local. Preserve the last network observation.
                        stamp, offline = row["last_seen"], row["disconnected"]
                        advance(row, deepcopy(snapshot), self.operation_id, link)
                        row.update(last_seen=stamp, disconnected=offline)
                elif action in {"draft", "send", "reconcile"}:
                    if row.get("disconnected") and action != "reconcile":
                        raise PublishError("PUBLISH_PLATFORM_REFRESH_REQUIRED")
                    if action == "draft" and (not isinstance(draft, dict) or draft.get("kind") not in {"comment", "reply"}):
                        raise PublishError("PUBLISH_INVALID_ARGUMENTS")
                    return self._collaborate(item_id=row["id"], expected_revision=expected_revision,
                        action=action, draft=draft, draft_id=draft_id,
                        snapshot_id=row["collaboration"]["snapshots"][-1]["id"])
                else:
                    raise PublishError("PUBLISH_INVALID_OPERATION")
            return self._save_watch(ledger, row, ref)
        except PlatformError as exc:
            raise PublishError(exc.code) from exc
