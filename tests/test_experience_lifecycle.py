from datetime import datetime, timedelta, timezone

import pytest

from backend.core.loop.trace import TraceJournal
from backend.core.storage import StorageBlocked, StorageReferenceMissing, close_owned_storage, get_storage
from backend.core.storage.bindings import get_shared_knowledge_storage
from backend.core.storage.repositories import experience, experience_lifecycle, experience_pending, experience_shared
from tests.test_experience_capture import _age_objects, _expired_time
from tests.test_experience_transfers import assert_error, call_as, projects
from tests.test_experience_use import _capture, _case, _claim, _pending, _publish, _save, _select, _tool_result


def test_cold_case_leaves_default_candidates_but_keeps_scoped_direct_reads(projects):
    app, scopes, root = projects
    seq = _tool_result(root, "A", "capture")
    case = _capture(app, "A", "capture", seq)
    location = {"seq": seq, "source": 2}
    link = _publish(app, scopes, "A", "B", "rare-sample", case, originals=[location])
    deadline = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    call_as(app, scopes, "A", "case.configure", **_case(case), retain_until=deadline)
    cold = call_as(app, scopes, "A", "case.configure", **_case(case), cold=True)
    assert cold["retain_until"] == deadline
    assert app.invoke("experience.list", {"project": "A"}) == {"cases": [], "next_before": None}
    assert app.invoke("experience.list", {"project": "A", "include_cold": True})["cases"] == [case]
    assert call_as(app, scopes, "B", "shared.search", query="rare-sample")["items"] == []
    hit, = call_as(app, scopes, "B", "shared.search", query="rare-sample", include_cold=True)["items"]
    assert hit["cold"] is True and hit["version"] == link["version"]
    assert call_as(app, scopes, "B", "shared.open", **link)["cold"] is True
    assert "observation" in call_as(app, scopes, "B", "shared.source", **link, **location)["text"]
    assert not call_as(app, scopes, "C", "shared.search", query="rare-sample", include_cold=True)["items"]
    assert_error("EXPERIENCE_CASE_NOT_FOUND", lambda: call_as(app, scopes, "B", "case.delete", **_case(case)))
    assert call_as(app, scopes, "A", "case.configure", **_case(case), cold=False)["retain_until"] == deadline
    assert call_as(app, scopes, "B", "shared.search", query="rare-sample")["items"]


def test_maintenance_expires_each_pending_kind_and_case_retention(projects, monkeypatch):
    app, scopes, root = projects
    seq_a = _tool_result(root, "A", "source")
    case = _capture(app, "A", "source", seq_a)
    parent = _publish(app, scopes, "A", "B", "known-source", case)
    seq_run = _tool_result(root, "A", "candidate")
    capture = call_as(app, scopes, "A", "capture.prepare", trace_id="candidate", first_seq=seq_run,
                      last_seq=seq_run, reason="private pending capture")
    share = call_as(app, scopes, "A", "share.prepare", request_id="not-published", case_id=case["case_id"],
                    case_version=case["version"], title="private pending share",
                    audience=[{"project": "C", "project_id": scopes["C"]["expected_project_id"], "access": "discover"}])
    use = _select(app, scopes, "B", "new-question", {**parent, "view": "excerpt"})
    deadline = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    call_as(app, scopes, "A", "case.configure", **_case(case), retain_until=deadline)
    future = (datetime.fromisoformat(max(capture["expires_at"], share["expires_at"], use["expires_at"]))
              + timedelta(seconds=1)).isoformat()
    for repo in (experience, experience_lifecycle, experience_pending, experience_shared):
        monkeypatch.setattr(repo, "_utc_now", lambda: future)
    # A formerly authorized view stops working even before maintenance runs.
    assert call_as(app, scopes, "B", "shared.search")["items"] == []
    assert_error("EXPERIENCE_SOURCE_UNAVAILABLE", lambda: call_as(app, scopes, "B", "shared.open", **parent))
    close_owned_storage()
    app.experience.maintain()
    assert call_as(app, scopes, "A", "pending.list")["items"] == []
    assert call_as(app, scopes, "B", "use.list")["items"] == []
    for operation, project, candidate in (("pending.open", "A", capture), ("use.open", "B", use)):
        item = call_as(app, scopes, project, operation, **_pending(candidate))
        assert item["status"] == "expired" and "candidate" not in item
    archived = call_as(app, scopes, "A", "pending.open", **_pending(share))
    assert archived["status"] == "expired" and "candidate" not in archived
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "B", "shared.open", **parent))
    assert not app.invoke("experience.list", {"project": "A", "include_cold": True})["cases"]
    assert_error("EXPERIENCE_CASE_NOT_FOUND", lambda: call_as(app, scopes, "A", "replay", **_case(case)))


def test_release_only_reclaims_after_last_object_reference(projects):
    app, scopes, root = projects
    storage = get_storage(root / "A")
    with TraceJournal(root / "A", "overlap", storage=storage) as journal:
        first, second = [journal.append({"event": "tool_result", "time": _expired_time()},
                                       detail={"data": {"content": "A shared retained object"}})["seq"] for _ in range(2)]
    a = _capture(app, "A", "overlap", first)
    b = _capture(app, "A", "overlap", second)
    location = {"seq": second, "source": 2}
    link_a = _publish(app, scopes, "A", "B", "first-window", a, originals=[{"seq": first, "source": 2}])
    link_b = _publish(app, scopes, "A", "B", "second-window", b, originals=[location])
    page = call_as(app, scopes, "B", "shared.source", **link_b, **location)
    object_ref = "sha256:" + page["sha256"]
    assert storage.maintain_observability(force=True)["deleted"] == 2
    _age_objects(storage)
    removed = call_as(app, scopes, "A", "case.delete", **_case(a))
    assert call_as(app, scopes, "A", "case.delete", **_case(a)) == removed
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "B", "shared.open", **link_a))
    storage.maintain_cas(force=True)
    assert call_as(app, scopes, "B", "shared.source", **link_b, **location)["sha256"] == page["sha256"]
    assert storage.read_blob(object_ref, repair=False)
    call_as(app, scopes, "A", "case.delete", **_case(b))
    storage.maintain_cas(force=True)
    with pytest.raises(StorageReferenceMissing):
        storage.read_blob(object_ref, repair=False)
    assert storage.trace_last_sequence("overlap") == second
    assert_error("EXPERIENCE_CASE_NOT_FOUND", lambda: _capture(app, "A", "overlap", first))


def test_interrupted_cleanup_hides_source_and_marks_only_dependent_claims(projects, monkeypatch):
    app, scopes, root = projects
    seq_a = _tool_result(root, "A", "parent")
    a = _capture(app, "A", "parent", seq_a)
    location = {"seq": seq_a, "source": 2}
    reference = _publish(app, scopes, "A", "B", "known-parent", a, originals=[location])
    seq_b = _tool_result(root, "B", "local-result")
    choice = _select(app, scopes, "B", "local-result", {**reference, "original": location})
    source = choice["candidate"]["sources"][0]["id"]
    related = _save(app, scopes, "B", choice, seq_b, [
        _claim("dependent", evidence=[source]),
        _claim("independent", observation={"seq": seq_b, "source": 2, "conditions": "B measured its own fixture"}),
    ])["case"]
    published = _publish(app, scopes, "B", "C", "consult-result", related, claim_ids=["dependent", "independent"])
    shared = get_shared_knowledge_storage(get_storage(root / "A").paths.state_home)

    def interrupted(*_):
        raise StorageBlocked("synthetic cross-store interruption")

    with monkeypatch.context() as fault:
        fault.setattr(shared, "forget_experience_views", interrupted)
        with pytest.raises(StorageBlocked, match="synthetic cross-store interruption"):
            call_as(app, scopes, "A", "case.delete", **_case(a))
    assert_error("EXPERIENCE_CASE_NOT_FOUND", lambda: call_as(app, scopes, "A", "replay", **_case(a)))
    assert not call_as(app, scopes, "B", "shared.search", include_cold=True)["items"]
    assert_error("EXPERIENCE_SOURCE_UNAVAILABLE", lambda: call_as(app, scopes, "B", "shared.open", **reference))
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "D", "shared.open", **reference))
    close_owned_storage()
    app.experience.maintain()
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "B", "shared.open", **reference))
    view = call_as(app, scopes, "C", "shared.open", **published)
    claims = {claim["id"]: claim for claim in view["claims"]}
    assert claims["dependent"]["review"]["issues"] == ["source_unavailable"]
    assert "text" not in claims["dependent"]
    assert claims["independent"]["review"]["status"] == "available"
    call_as(app, scopes, "B", "case.delete", **_case(related))
    saved_decision = call_as(app, scopes, "B", "use.open", **_pending(choice))
    assert saved_decision["status"] == "committed" and saved_decision["case_status"] == "removed"
    assert "case" not in saved_decision
