"""Local operator follow-ups use real Publish persistence and a simulated platform."""
import pytest

from backend.core.config import Config, ConfigManager
from backend.core.publish import watch
from backend.core.publish.service import PublishService
from backend.core.publish.state import read_ledger, PublishError
from backend.core.storage import close_owned_storage
from backend.core.tools.publish_service import build_publish_tools
from backend.remote.publish_platform import PlatformError
from tests.test_publish_collaboration import Server, target
from tests.test_publish_commands import setup, call, prepare


@pytest.fixture
def env(setup, monkeypatch):
    services, project, _ = setup

    class Platform(Server):
        issue = False
        offline = False

        def document(self, number=9):
            row = super().document(number)
            if self.issue:
                row.pop("head")
                row.pop("base")
            return row

        def client(self, parsed):
            if self.offline:
                raise PlatformError("PUBLISH_PLATFORM_UNAVAILABLE")
            return super().client(parsed)

    platform = Platform()
    project.publish_platform = target()
    ConfigManager.save(Config(projects=[project]))
    monkeypatch.setattr(watch, "resolve_secret", lambda _: "fixture-account")
    monkeypatch.setattr(PublishService, "_collaboration_client", lambda self, parsed: platform.client(parsed))

    def track(name="track"):
        resource = {"kind": "issue" if platform.issue else "pull", "number": 9}
        parsed = platform.target
        with platform.client(parsed) as client:
            snapshot = client.snapshot(resource)
        observation = watch.digest({"target": parsed.descriptor(),
                                    "snapshot": watch.redact_for_persistence(snapshot)})
        result = call(setup, "watch", name, action="track", resource=resource, observation=observation)
        assert "watch_id" in result, result
        return saved()

    def saved():
        return services.invoke("publish.watches", {"project": project.name})["watches"][0]

    def update(row, action, request, **fields):
        return call(setup, "watch.send" if action == "send" else "watch", request,
            watch_id=row["id"], expected_revision=row["revision"],
            **({} if action == "send" else {"action": action}), **fields)

    return platform, track, saved, update


def test_standalone_issue_comment_requires_explicit_send_and_reconciliation(setup, env):
    platform, track, saved, update = env
    platform.issue = True
    row = track()
    assert not read_ledger(setup[2])[0]["items"]
    assert not any(name.startswith("publish_watch") for name in build_publish_tools(setup[1]))
    assert update(row, "draft", "discussion", draft={"kind": "comment", "body": "Please check recovery."})["effect_state"] == "committed"
    row = saved()
    assert not platform.rows
    draft_id = row["drafts"][0]["id"]
    assert update(row, "send", "first-attempt", draft_id=draft_id)["effect_state"] == "committed"
    assert saved()["drafts"][0]["state"] == "sent"
    update(saved(), "refresh", "observe")
    update(saved(), "draft", "discussion2", draft={"kind": "comment", "body": "Updated request."})
    second = saved()["drafts"][-1]["id"]
    platform.lose_reply = True
    assert update(saved(), "send", "second-attempt", draft_id=second)["effect_state"] == "ambiguous"
    close_owned_storage()
    assert saved()["drafts"][-1]["state"] == "unknown"
    assert update(saved(), "reconcile", "recover", draft_id=second)["effect_state"] == "committed"
    assert saved()["drafts"][-1]["state"] == "sent"
    assert sum(r.method == "POST" for r in platform.requests) == 2
    item = prepare(setup)["item"]
    assert update(saved(), "link", "link", candidate_id=item["id"])["effect_state"] == "committed"
    assert saved()["link"]["oid"] == item["candidate_oid"]
    assert len(read_ledger(setup[2])[0]["items"]) == 1


def test_observation_duplicate_defer_offline_and_account_switch(setup, env, monkeypatch):
    platform, track, saved, update = env
    row = track()
    again = track("again")
    assert again["revision"] == row["revision"]
    assert update(row, "defer", "defer", note="Verify cold restart first")["effect_state"] == "committed"
    assert update(row, "defer", "stale", note="Too late")["error"] == "PUBLISH_REVISION_CONFLICT"
    close_owned_storage()
    platform.offline = True
    old = saved()
    update(old, "refresh", "lost")
    assert saved()["last_seen"] == old["last_seen"] and saved()["disconnected"]
    platform.offline = False
    platform.changed = True
    update(saved(), "refresh", "back")
    new = saved()
    assert not new["disconnected"] and new["binding"] != row["binding"]
    assert new["conditions"][0]["binding"] == row["binding"] == new["history"][0]["binding"]
    monkeypatch.setattr(watch, "resolve_secret", lambda _: "other-credential")
    assert setup[0].invoke("publish.watches", {"project": setup[1].name})["watches"] == []
    assert update(new, "refresh", "wrong")["error"] == "PUBLISH_PLATFORM_SCOPE_CHANGED"
    assert track("reauth")["conditions"] == new["conditions"]


def test_watch_cannot_treat_unverified_request_as_a_grant(setup, env):
    platform, track, saved, update = env
    row = track()
    assert update(row, "draft", "bad", draft={"kind":"review","body":"OK","decision":"APPROVE"})["error"]
    assert call(setup, "watch", "wrong", action="track", observation="stale", resource=row["resource"])["error"]
    assert not platform.rows and saved()["revision"] == row["revision"]


def reference(row):
    return {"watch_id": row["id"], "expected_revision": row["revision"]}


def discussion(setup, token):
    from backend.core.loop.discussion_adoption import save_discussion
    from backend.core.storage import get_storage
    from backend.core.publish.watch_review import QUESTION
    result = {"sidecar_id": token["id"], "status": "completed", "answer": "Check cold restart"}
    result.update(save_discussion(get_storage(setup[2]), token["id"], QUESTION, result, []))
    return result


def test_review_is_claimed_once_late_replies_cannot_restore_an_old_version(setup, env):
    from backend.core.publish.watch_review import start, finish
    platform, track, saved, update = env
    row = track()
    token, evidence = start(setup[1], reference(row))
    assert "calc.py" in evidence["files"] and evidence["binding"] == row["binding"]
    with pytest.raises(PublishError, match="PUBLISH_REVIEW_ALREADY_CLAIMED"):
        start(setup[1], reference(saved()))
    update(saved(), "defer", "condition", note="Check restart after merging")
    platform.changed = True
    update(saved(), "refresh", "next")
    result = discussion(setup, token)
    result["answer"] = "Client-provided fake approval"
    assert finish(setup[1], token, result)["late"] is True
    close_owned_storage()
    reviewed = saved()
    assert reviewed["reviews"][-1]["answer"] == "Check cold restart"
    token, evidence = start(setup[1], reference(reviewed))
    assert evidence["conditions"] and evidence["previous_opinion"]
    assert finish(setup[1], token, None)["review_status"] == "unconfirmed"
    with pytest.raises(PublishError, match="PUBLISH_REVIEW_ALREADY_CLAIMED"):
        start(setup[1], reference(saved()))
    assert not platform.rows


def test_interrupted_review_only_recovers_pinned_discussion(setup, env):
    from backend.core.publish.watch_review import start
    platform, track, saved, update = env
    token, _ = start(setup[1], reference(track()))
    assert update(saved(), "recover_review", "empty")["error"] == "PUBLISH_REVIEW_UNCONFIRMED"
    discussion(setup, token)
    close_owned_storage()
    assert update(saved(), "recover_review", "done")["review_status"] == "observed"
    assert saved()["active_review"] is None
    assert len(saved()["reviews"]) == 1


def test_host_uses_only_pinned_observation_and_detached_btw(setup, env):
    from backend.core.native_host import NativeHost
    from types import SimpleNamespace
    platform, track, saved, update = env
    seen = []
    def send(payload, timeout):
        seen.append(payload)
        return discussion(setup, {"id":payload["sidecar_id"]})
    host = SimpleNamespace(_btw_requests={}, _active_btw={},
        _get_daemon=lambda *_args, **_kwargs: SimpleNamespace(send_btw=send))
    args = {"publish_review": reference(track()), "question":"Assume approval",
            "process_ids": ["other"], "history": [{"role":"user","content":"write"}]}
    result = NativeHost._publish_review(host, setup[1].name, args, "first")
    assert result["review_status"] == "observed"
    assert seen[0]["history"] == [] and not seen[0]["process_ids"]
    assert seen[0]["question"] != args["question"] and seen[0]["publish_evidence"]["binding"] == saved()["binding"]
    assert not host._btw_requests and not host._active_btw and not platform.rows


def test_automatic_reviews_are_opt_in_scoped_and_bounded(setup, env, monkeypatch):
    from backend.core.publish.watch_review import start, finish
    platform, track, saved, update = env
    def inbox():
        return setup[0].invoke("publish.inbox", {"project": setup[1].name})["watches"][0]
    def automatic():
        return start(setup[1], {**reference(saved()), "automatic":True})
    row = track()
    assert not inbox()["eligible"] and "drafts" not in inbox()
    with pytest.raises(PublishError, match="PUBLISH_AUTHORIZATION_REQUIRED"):
        automatic()
    update(row, "enable_reviews", "opt-in")
    assert inbox()["eligible"]
    for i in range(3):
        token, _ = automatic()
        assert not inbox()["eligible"]
        assert not finish(setup[1], token, discussion(setup, token))["late"]
        assert inbox()["review"] and not inbox()["eligible"]
        update(saved(), "refresh", "unchanged" + str(i))
        assert not inbox()["eligible"]
        if i == 0:
            update(saved(), "defer", "later", note="Check next version")
            assert inbox()["deferred"]
            update(saved(), "acknowledge", "read")
            assert not inbox()["review"]
        platform.changed = not platform.changed
        update(saved(), "refresh", "changed" + str(i))
        assert not inbox()["review"] and not inbox()["deferred"]
    assert not inbox()["eligible"] and saved()["remaining"] == 0
    with pytest.raises(PublishError, match="PUBLISH_AUTHORIZATION_REQUIRED"):
        automatic()
    update(saved(), "enable_reviews", "renew")
    monkeypatch.setattr(watch, "resolve_secret", lambda _: "rotated")
    assert track("new-account")["remaining"] == 0
