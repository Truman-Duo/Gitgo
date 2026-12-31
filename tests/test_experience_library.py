"""Saved case -> unassigned review -> explicit audience -> separate model permission."""
from types import SimpleNamespace

from backend.core.loop.protocol_tools.experience import install
from backend.core.storage import close_owned_storage, get_storage
from tests.test_experience_transfers import assert_error, call_as, projects
from tests import test_experience_use as use
from tests import test_experience_recall as rec


def _agent(root, name, route):
    p = rec._process(get_storage(root/name))
    p.parent_id = None
    p.runtime_preferences.update(experience_trace_id="run", effective_provider_id=route["provider_id"])
    events = []
    ctx = SimpleNamespace(process=p, tools={}, on_stream_event=events.append)
    install(ctx)
    return p, ctx.tools["experience_nominate"].execute, events


def _share(app, scopes, owner, recipient, draft):
    def op(name, **args):
        return call_as(app, scopes, owner, name, **args)
    assert draft["status"] == "pending"
    ref = use._pending(draft)
    assert op("pending.open", **ref)["candidate"]["audience"] == []
    assert_error("EXPERIENCE_AUDIENCE_INVALID", lambda: op("pending.resolve", **ref, action="accept"))
    grant = {"project": recipient, "project_id": scopes[recipient]["expected_project_id"], "access": "excerpt"}
    revised = op("pending.revise", **ref, patch={"audience": [grant]})
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: op("pending.resolve", **ref, action="accept"))
    result = op("pending.resolve", **use._pending(revised), action="accept")
    assert op("pending.resolve", **use._pending(revised), action="accept") == result
    return {k: result["share"][k] for k in ("share_id", "version")}


def test_agent_suggests_only_opened_cases_user_review_then_b_can_publish_its_own_use(projects):
    app, scopes, root = projects
    def call(name, op, **args):
        return call_as(app, scopes, name, op, **args)
    route = rec._provider("local")
    a = rec._case(app, root, scopes)
    agent, nominate, events = _agent(root, "A", route)
    proposal = {**use._case(a), "title": "Selected observation", "excerpt": "approved-original",
                "excerpt_sources": [{"seq": a["seq"], "source": a["source"]}]}
    command = {"operation": "share", "share": proposal, "index_hints": [{"path": ["Original revision"]}]}
    assert nominate(command)["error_code"] == "EXPERIENCE_EVIDENCE_INVALID"
    rec._answer(agent, route, {"operation": "open", **use._case(a)})
    assert nominate({**command, "share": {**proposal, "audience": ["B"]}})["error_code"]
    assert nominate({**command, "index_hints": [{"audience": ["B"]}]})["error_code"] == "EXPERIENCE_INDEX_INVALID"
    assert nominate({**command, "share": {**proposal, "excerpt_sources": [{"seq": 9, "source": 99}]}})["error_code"]
    draft = nominate(command)
    assert events[-1]["event"] == "experience_pending_changed"
    assert nominate(command) == draft
    assert call("A", "pending.open", **use._pending(draft))["candidate"]["index_hints"][0]["path"] == ["Original revision"]
    assert len(call("A", "pending.list")["items"]) == 1
    assert not call("B", "shared.search")["items"]
    assert not call("A", "share.outgoing")["items"]
    ref = _share(app, scopes, "A", "B", draft)
    agent, nominate, _ = _agent(root, "B", route)
    value = rec._answer(agent, route, {"operation": "open", **ref})["value"]
    assert value["excerpt"] == "approved-original" and "sources" not in value
    seq = use._tool_result(root, "B", "run", process_id=agent.process_id, task_id=agent.active_task_id)
    nomination = nominate({"operation": "use", "first_seq": seq, "reason": "Unreviewed suggestion",
        "index_hints": [{"relation": "Compare before approval"}],
        "use": {"question": "How can we compare reports?", "outcome": "adapted",
                "sources": [{**value["use_source"], "id": "reference"}],
                "claims": [{"id": "comparison", "kind": "judgment", "text": "Compare revisions side by side",
                            "inspiration": ["reference"]}]}})
    pending_use = call("B", "pending.open", **use._pending(nomination))["candidate"]["draft"]
    assert pending_use["index_hints"][0]["relation"] == "Compare before approval"
    edited = call("B", "pending.revise", **use._pending(nomination),
                  patch={"note": "Compare revisions before signing", "outcome": "idea"})
    b = call("B", "pending.resolve", **use._pending(edited), action="accept")["case"]
    close_owned_storage()
    row, = call("B", "library")["items"]
    assert row["reason"] == "Compare revisions before signing" and row["outcome"] == "idea"
    assert not call("C", "shared.search")["items"]
    draft = call("B", "share.suggest", **use._case(b), request_id="owner-draft")
    opened = call("B", "pending.open", **use._pending(draft))
    assert opened["candidate"]["excerpt"] == row["reason"]
    assert opened["candidate"]["index_hints"] == pending_use["index_hints"]
    assert opened["selected_claims"][0]["text"] == "Compare revisions side by side"
    shared = _share(app, scopes, "B", "C", draft)
    c, _, _ = _agent(root, "C", route)
    view = rec._answer(c, route, {"operation": "open", **shared})["value"]
    assert view["excerpt"] == row["reason"]
    call("A", "correct", **use._case(a), selection={"seq": a["seq"], "source": a["source"]}, reason="Incorrect")
    assert call("B", "shared.open", **ref)["review"]["status"] == "needs_review"
    assert call("C", "shared.open", **shared)["excerpt"] == row["reason"]


def test_owner_library_and_recipient_route_permissions_are_independent(projects):
    app, scopes, root = projects
    def call(name, op, **args):
        return call_as(app, scopes, name, op, **args)
    route = rec._provider("remote")
    a = rec._case(app, root, scopes)
    draft = call("A", "share.suggest", **use._case(a), request_id="first")
    ref = _share(app, scopes, "A", "B", draft)
    assert not call("B", "share.outgoing")["items"]
    outgoing = call("A", "share.outgoing")
    item, = outgoing["items"]
    assert not item["provider_id"] and outgoing["route"]["provider_revision"] == route["provider_revision"]
    target = scopes["B"]["expected_project_id"]
    settings = {**ref, **route, "purpose": "model_read", "target_project_id": target, "replace": False}
    b, _, _ = _agent(root, "B", route)
    def request():
        return rec._answer(b, route, {"operation": "open", **ref})
    assert request()["status"] == "unavailable"
    call("A", "share.egress", **settings, allow=True)
    assert request()["status"] == "unavailable"
    state = call("B", "library")["discovery"]
    call("B", "recall.configure", expected_version=state["version"], enabled=True)
    assert request()["value"]["excerpt"] == item["excerpt"]
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call("A", "share.egress",
                 **{**settings, "provider_revision": "stale"}, allow=False))
    call("A", "share.egress", **settings, allow=False)
    assert request()["status"] == "unavailable"
    assert call("B", "shared.open", **ref)["excerpt"] == item["excerpt"]
    call("A", "share.revoke", **ref, target_project_id=target)
    assert not call("A", "share.outgoing")["items"]
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call("B", "shared.open", **ref))


def test_reopen_private_proposal_preserves_edits_without_duplicating_or_granting(projects):
    app, scopes, root = projects
    case = use._case(rec._case(app, root, scopes))
    def op(name, **args):
        return call_as(app, scopes, "A", name, **args)
    first = op("share.suggest", **case, request_id="draft-a")
    edited = op("pending.revise", **use._pending(first), patch={"title": "Not yet shared", "excerpt": ""})
    again = op("share.suggest", **case, request_id="draft-b")
    assert use._pending(again) == use._pending(edited)
    current = op("pending.open", **use._pending(again))["candidate"]
    assert current["title"] == "Not yet shared" and not current["audience"]
    assert len(op("pending.list")["items"]) == 1
    assert_error("EXPERIENCE_AUDIENCE_INVALID", lambda: op("pending.resolve", **use._pending(again), action="accept"))
    op("pending.resolve", **use._pending(again), action="discard")
    replacement = op("share.suggest", **case, request_id="draft-c")
    assert replacement["pending_id"] != again["pending_id"]
    assert not op("share.outgoing")["items"]
