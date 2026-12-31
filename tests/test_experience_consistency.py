"""Check reviewed uses and excerpt provenance through ordinary application and model paths."""
import json
from types import SimpleNamespace

import pytest

from backend.core.loop.protocol_tools.experience import install
from backend.core.storage import close_owned_storage, get_storage
from tests import test_experience_recall as recall
from tests.test_experience_transfers import assert_error, call_as, make_run, projects
from tests.test_experience_use import _case, _capture, _claim, _pending, _publish, _save, _select, _tool_result


def _grant(scopes, project, access):
    return {"project": project, "project_id": scopes[project]["expected_project_id"], "access": access}


def _propose_use(root, route, share):
    agent = recall._process(get_storage(root / "B"))
    agent.parent_id = None
    agent.runtime_preferences.update(experience_trace_id="current", effective_provider_id=route["provider_id"])
    seq = _tool_result(root, "B", "current", process_id=agent.process_id, task_id=agent.active_task_id)
    opened = recall._answer(agent, route, {"operation": "open", **share})["value"]
    context = SimpleNamespace(process=agent, tools={}, on_stream_event=lambda _: None)
    install(context)
    return context.tools["experience_nominate"].execute({
        "operation": "use", "first_seq": seq, "reason": "SupersededNomination",
        "use": {"question": "WhichStep", "outcome": "adapted",
                "sources": [{**opened["use_source"], "id": "earlier"}],
                "claims": [{"id": "method", "kind": "judgment", "text": "MethodObservation",
                            "inspiration": ["earlier"]}]},
    })


def test_agent_recalls_the_reviewed_use_and_its_current_state_after_restart(projects):
    app, scopes, root = projects
    route = recall._provider("local")
    shared = _publish(app, scopes, "A", "B", "initial", recall._case(app, root, scopes))
    proposed = _propose_use(root, route, shared)
    revised = call_as(app, scopes, "B", "pending.revise", **_pending(proposed),
                      patch={"outcome": "idea", "note": "RevisedPlan"})
    committed = call_as(app, scopes, "B", "pending.resolve", **_pending(revised), action="accept")
    ref = _case(committed["case"])
    close_owned_storage()
    agent = recall._process(get_storage(root / "B"))
    agent.active_task_id = "later-task"

    def search(query):
        return recall._answer(agent, route, {"query": query, "scope": "instance"})["value"]["items"]

    def read():
        return recall._answer(agent, route, {"operation": "open", **ref})["value"]

    assert search("SupersededNomination") == []
    assert app.invoke("experience.open", {"project": "B", "case_id": ref["case_id"]})["reason"] == "SupersededNomination"
    for term in ("RevisedPlan", "WhichStep", "MethodObservation", "idea"):
        item, = search(term)
        assert _case(item) == ref and item["outcome"] == "idea" and len(item["reason"]) <= 160
    view = read()
    assert view["use"]["note"] == view["reason"] == "RevisedPlan"
    assert view["use"]["question"] == "WhichStep" and view["use"]["outcome"] == "idea"
    assert view["use"]["claims"][0]["text"] == "MethodObservation"
    assert view["use"]["claims"][0]["has_inspiration"]
    assert shared["share_id"] not in json.dumps(view)

    pending = call_as(app, scopes, "B", "share.prepare", request_id="submit", title="Verification",
                      audience=[_grant(scopes, "C", "excerpt")], case_id=ref["case_id"],
                      case_version=ref["version"], claim_ids=["method"], excerpt="Reviewed excerpt")
    def selected_claim():
        return call_as(app, scopes, "B", "pending.open", **_pending(pending))["selected_claims"][0]
    assert selected_claim()["text"] == "MethodObservation"
    call_as(app, scopes, "B", "correct", **ref, selection={"claim_id": "method"}, reason="private detail")
    view = read()
    assert view["review"]["status"] == "needs_review"
    assert view["use"]["claims"][0]["review"]["issues"] == ["corrected"]
    assert search("MethodObservation") == [] and search("RevisedPlan") == []
    assert search("WhichStep")[0]["review"]["status"] == "needs_review"
    assert "text" not in selected_claim() and selected_claim()["review"]["status"] == "needs_review"
    assert_error("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", lambda: call_as(
        app, scopes, "B", "pending.resolve", **_pending(pending), action="accept"))


def test_remote_binding_cannot_reveal_private_reviewed_use(projects):
    app, scopes, root = projects
    shared = _publish(app, scopes, "A", "B", "initial", recall._case(app, root, scopes))
    proposed = _propose_use(root, recall._provider("local"), shared)
    revised = call_as(app, scopes, "B", "pending.revise", **_pending(proposed), patch={"note": "RevisedPlan"})
    saved = call_as(app, scopes, "B", "pending.resolve", **_pending(revised), action="accept")
    ref = _case(saved["case"])
    route = recall._provider("remote")
    agent = recall._process(get_storage(root / "B"))
    selected = {**ref, "seq": saved["case"]["source"]["first_seq"], "source": 2}
    recall._bind(app, scopes, "B", route, agent, selected)
    assert recall._answer(agent, route, {"scope": "instance", "query": "RevisedPlan"})["value"]["items"] == []
    response = recall._answer(agent, route, {"operation": "open", **ref})["value"]
    assert "B observation current" in response["evidence"]["text"]
    assert "use" not in response and "reason" not in response
    assert not any(term in json.dumps(response) for term in ("RevisedPlan", "MethodObservation", "WhichStep"))


@pytest.mark.parametrize("mode", ["legacy", "owner_only", "downgraded"])
def test_excerpt_evidence_does_not_depend_on_permission_to_open_originals(projects, mode):
    app, scopes, root = projects
    route = recall._provider("remote")
    case = recall._case(app, root, scopes)
    loc = {k: case[k] for k in ("seq", "source")}
    viewers = [_grant(scopes, "B", "original"), _grant(scopes, "C", "excerpt")]
    excerpt = "approved-original"
    options = ({"audience": viewers, "originals": [loc]} if mode != "owner_only"
               else {"audience": viewers[1:], "excerpt_sources": [loc]})
    pending = call_as(app, scopes, "A", "share.prepare", request_id="selection",
                      title="Legacy", case_id=case["case_id"], case_version=case["version"],
                      excerpt=excerpt, index_hints=[{"path": ["Local check", "matchtopic"]}], **options)
    if mode != "legacy":
        pending = call_as(app, scopes, "A", "pending.revise", **_pending(pending),
                          patch={"audience": viewers[1:], "originals": [], "excerpt_sources": [], "title": "Updated"})
        assert pending["candidate"]["excerpt_sources"] == [[loc["seq"], loc["source"]]]
    share = call_as(app, scopes, "A", "pending.resolve", **_pending(pending), action="accept")["share"]
    ref = {key: share[key] for key in ("share_id", "version")}
    target = scopes["C"]["expected_project_id"]
    call_as(app, scopes, "A", "share.egress", **ref, **route, purpose="model_read", allow=True, target_project_id=target)
    call_as(app, scopes, "C", "recall.configure", enabled=True)
    agent = recall._process(get_storage(root / "C"))
    request = {"operation": "open", **ref}
    opened = call_as(app, scopes, "C", "shared.open", **ref)
    assert opened["excerpt"] == excerpt and opened["review"]["status"] == "available"
    assert "sources" not in opened and "source_reviews" not in opened and "excerpt_sources" not in opened
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "C", "shared.source", **ref, **loc))
    assert recall._answer(agent, route, request)["value"]["excerpt"] == excerpt
    assert call_as(app, scopes, "C", "shared.search", query="matchtopic")["items"]
    call_as(app, scopes, "A", "correct", **_case(case), selection=loc, reason="PrivateCorrection")
    if mode == "legacy":
        assert call_as(app, scopes, "B", "shared.open", **ref)["review"]["status"] == "needs_review"
        assert_error("EXPERIENCE_EVIDENCE_REVIEW_REQUIRED", lambda: call_as(
            app, scopes, "B", "shared.source", **ref, **loc))
    opened = call_as(app, scopes, "C", "shared.open", **ref)
    assert opened["review"]["issues"] == ["corrected"]
    assert not set(opened).intersection({"sources", "source_reviews", "excerpt", "index_hints", "excerpt_sources"})
    assert "PrivateCorrection" not in json.dumps(opened)
    assert recall._answer(agent, route, request)["code"] == "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED"
    for term in ("matchtopic", excerpt):
        assert not call_as(app, scopes, "C", "shared.search", query=term)["items"]
        assert not recall._answer(agent, route, {"query": term, "scope": "abstract"})["value"]["items"]
    call_as(app, scopes, "A", "share.revoke", **ref)
    assert recall._answer(agent, route, request)["code"] == "EXPERIENCE_SHARE_NOT_FOUND"


def test_both_use_paths_recheck_revoked_sources_but_retry_returns_committed_receipt(projects):
    app, scopes, root = projects
    route = recall._provider("local")
    seq = _tool_result(root, "A", "source")
    a = _capture(app, "A", "source", seq)
    loc = {"seq": seq, "source": 2}
    ref = _publish(app, scopes, "A", "B", "initial", a, originals=[loc])
    ordinary = _propose_use(root, route, ref)
    selected = {**ref, "original": loc}
    proposal = _select(app, scopes, "B", "another", selected)
    seq2 = _tool_result(root, "B", "another")
    seq3 = _tool_result(root, "B", "previous")
    accepted = _select(app, scopes, "B", "previous", selected)
    independent = _claim("independent", observation={"seq": seq3, "source": 2, "conditions": "only B"})
    claims = [_claim("dependent", evidence=[accepted["candidate"]["sources"][0]["id"]]), independent]
    saved = _save(app, scopes, "B", accepted, seq3, claims)
    published = _publish(app, scopes, "B", "C", "shared-method", saved["case"],
                         claim_ids=["dependent", "independent"])
    call_as(app, scopes, "A", "share.revoke", **ref)
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: _save(app, scopes, "B", proposal, seq2, claims))
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(
        app, scopes, "B", "pending.resolve", **_pending(ordinary), action="accept"))
    assert _save(app, scopes, "B", accepted, seq3, claims) == saved
    process = recall._process(get_storage(root / "B"))
    opened = recall._answer(process, route, {"operation": "open", **_case(saved["case"])})["value"]
    assert opened["review"]["issues"] == ["permission_denied"]
    dependent, independent = opened["use"]["claims"]
    assert "text" not in dependent and independent["text"] == "Recorded claim independent"
    assert independent["local_observation_review"]["status"] == "available"
    reader = recall._process(get_storage(root / "C"))
    match, = recall._answer(reader, route, {"scope": "abstract", "query": "shared-method"})["value"]["items"]
    assert match["share_id"] == published["share_id"]
    current = recall._answer(reader, route, match["open_arguments"])["value"]
    assert "excerpt" not in current and current["review"]["status"] == "needs_review"
    assert "text" not in current["claims"][0]
    assert current["claims"][1]["text"] == "Recorded claim independent"
    assert len(app.invoke("experience.list", {"project": "B"})["cases"]) == 1
    assert call_as(app, scopes, "B", "use.resolve", **_pending(proposal), action="discard")["status"] == "discarded"


def test_granted_original_and_separate_private_excerpt_dependency_are_independent(projects):
    app, scopes, root = projects
    first, last = make_run(root)
    case = app.invoke("experience.capture", {"project": "A", "trace_id": "run-evidence",
                                             "first_seq": first, "last_seq": last})
    visible = {"seq": first, "source": 2}
    private = {"seq": last, "source": 2}
    request = dict(case_id=case["case_id"], case_version=case["version"], title="Pair",
                   audience=[_grant(scopes, "B", "original")], originals=[visible],
                   excerpt="Summary of the separate observation", excerpt_sources=[private])
    pending = call_as(app, scopes, "A", "share.prepare", request_id="two", **request)
    share = call_as(app, scopes, "A", "pending.resolve", **_pending(pending), action="accept")["share"]
    ref = {key: share[key] for key in ("share_id", "version")}
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "B", "shared.source", **ref, **private))
    call_as(app, scopes, "A", "correct", **_case(case), selection=visible, reason="Unrelated correction")
    opened = call_as(app, scopes, "B", "shared.open", **ref)
    assert opened["sources"] == [visible] and opened["excerpt"] == request["excerpt"]
    source, = opened["source_reviews"]
    assert source["seq"] == first and source["review"]["status"] == "needs_review"
    assert "PRIVATE_SOURCE_MARKER" not in json.dumps(opened)
    route = recall._provider("local")
    agent = recall._process(get_storage(root / "B"))
    local = recall._answer(agent, route, {"operation": "open", **ref})["value"]
    assert local["sources"] == [] and local["excerpt"] == request["excerpt"]
    assert recall._answer(agent, route, {"operation": "source", **ref, **visible})["code"] == (
        "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED")
    call_as(app, scopes, "A", "correct", **_case(case), selection=private, reason="Actual dependency")
    assert "excerpt" not in call_as(app, scopes, "B", "shared.open", **ref)

    pending = call_as(app, scopes, "A", "share.prepare", request_id="metadata-only", **request)
    new = call_as(app, scopes, "A", "pending.revise", **_pending(pending),
                  patch={"audience": [_grant(scopes, "C", "discover")], "excerpt": ""})
    assert not new["candidate"]["originals"] and "excerpt_sources" not in new["candidate"]
    published = call_as(app, scopes, "A", "pending.resolve", **_pending(new), action="accept")["share"]
    view = call_as(app, scopes, "C", "shared.open", **{k: published[k] for k in ("share_id", "version")})
    assert view["access"] == "discover" and not {"review", "excerpt", "sources"}.intersection(view)
