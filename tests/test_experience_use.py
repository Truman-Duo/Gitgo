import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event, RLock
from types import SimpleNamespace

import pytest

from backend.core.loop.trace import TraceJournal
from backend.core.storage import StorageCommitUnknown, close_owned_storage, get_storage
from tests.test_experience_transfers import assert_error, call_as, projects, receiver
from tests.test_storage_repository_outcomes import inject


def _pending(item):
    return {key: item[key] for key in ("pending_id", "version")}


def _case(item):
    return {key: item[key] for key in ("case_id", "version")}


def _tool_result(root, project, trace_id, *, success=True, **identity):
    storage = get_storage(root / project)
    with TraceJournal(root / project, trace_id, storage=storage) as journal:
        event = journal.append(
            {"event": "tool_result", "tool_name": "read_file", "is_error": not success,
             "tool_call_id": f"{project}-call", **identity,
             "receipt": {"receipt_id": f"{project}-receipt", "execution_id": f"{project}-execution",
                         "succeeded": success, "committed": success, "effect": "read", "call_index": 0}},
            detail={"data": {"content": f"{project} observation {trace_id}"}},
        )
    return event["seq"]


def _capture(app, project, trace_id, seq):
    return app.invoke("experience.capture",
                      {"project": project, "trace_id": trace_id, "first_seq": seq, "last_seq": seq})


def _publish(app, scopes, owner, receiver, request, case, *, originals=None, claim_ids=None):
    draft = call_as(
        app, scopes, owner, "share.prepare", request_id=request, title=f"Approved {request}",
        case_id=case["case_id"], case_version=case["version"], claim_ids=claim_ids, originals=originals,
        audience=[{**{"project": receiver, "project_id": scopes[receiver]["expected_project_id"]},
                   "access": "original" if originals else "excerpt"}], excerpt="Approved excerpt.",
    )
    return {key: value for key, value in call_as(
        app, scopes, owner, "pending.resolve", **_pending(draft), action="accept",
    )["share"].items() if key in ("share_id", "version")}


def _select(app, scopes, who, trace, *refs):
    return call_as(app, scopes, who, "use.prepare", request_id=trace, trace_id=trace,
                   question="Can this mechanism help the current decision?", sources=list(refs))


def _save(app, scopes, who, proposal, seq, claims=None, **changes):
    arguments = dict(action="accept", outcome="adapted", note="The selection changed the comparison.",
                     first_seq=seq, last_seq=seq, claims=claims)
    return call_as(app, scopes, who, "use.resolve", **_pending(proposal), **{**arguments, **changes})


def _claim(claim_id, *, evidence=(), observation=None):
    return {"id": claim_id, "kind": "observation" if observation else "judgment",
            "text": f"Recorded claim {claim_id}", "evidence": list(evidence),
            **({"observation": observation} if observation else {})}


def _review_unsaved_use(app, scopes, root, pending, saved_note, monkeypatch):
    from backend.core.application.experience_redraft import draft_patch
    from backend.core.daemon.dispatch import _cmd_task_body
    from backend.core.llm_config import LLMConfigManager

    ref = _pending(pending)
    working = {"note": "User's unsaved first-feedback note.", "outcome": "adapted"}
    suggested = {**working, "note": "User's note with a clearer observation."}
    response = {"choices": [{"message": {"content": json.dumps(suggested)}, "finish_reason": "stop"}]}
    with receiver(response) as (endpoint, requests):
        provider = {"id": "review", "name": "Local review", "base_url": endpoint, "auth_mode": "none",
                    "model_id": "stub", "kind": "local"}
        LLMConfigManager.save({"active_provider": provider["id"], "providers": [provider]})
        scope = call_as(app, scopes, "B", "pending.btw_context", **ref, working_draft=working)
        assert scope["context"]["draft"] == working
        assert any("B observation current" in item["excerpt"] for item in scope["context"]["evidence"])
        assert draft_patch(scope["context"], json.dumps({"claims": []})) is None
        approved = {key: scope[key] for key in ("project_id", "pending_id", "version", "context_id")}
        approved.update(approved=True, working_draft=working)
        done = Event()
        events = []

        def emit(event):
            events.append(event)
            if event["event"] == "btw_complete":
                done.set()

        def run(process, llm_provider, instruction, *, workspace_path, **_kwargs):
            assert not workspace_path and not process.tool_registry.list_all()
            text = "\n".join(message["content"] for message in process.session.messages)
            reply = llm_provider.chat([{"role": "user", "content": text + instruction}], max_retries=0)
            return {"response": reply, "status": "completed"}

        monkeypatch.setattr("backend.core.loop.executor.agent_step", run)
        session = SimpleNamespace(workspace_path=root / "B")
        project = SimpleNamespace(name="B")
        command = {"action": "btw", "question": "Clarify the current observation"}
        tampered = {**approved, "working_draft": {**working, "note": "Unapproved edit"}}
        _cmd_task_body({**command, "experience_review": tampered}, session, project, {}, emit)
        assert events[-1]["code"] == "EXPERIENCE_EGRESS_DENIED" and not requests
        _cmd_task_body({**command, "experience_review": approved}, session, project, {}, emit)
        assert done.wait(8)
        assert events[-1].get("error") is None
        assert events[-1]["result"]["experience_draft"] == {"note": suggested["note"]}
        assert len(requests) == 1
        wire = requests[0][1]["messages"][0]["content"]
        assert working["note"] in wire and "B observation current" in wire
        assert "A observation source" not in wire and "Unapproved edit" not in wire
        assert call_as(app, scopes, "B", "pending.open", **ref)["candidate"]["draft"]["note"] == saved_note


def test_use_joins_capture_and_retries_without_a_second_case(projects):
    app, scopes, root = projects
    a_seq = _tool_result(root, "A", "source")
    a = _capture(app, "A", "source", a_seq)
    share = _publish(app, scopes, "A", "B", "action-reference", a,
                     originals=[{"seq": a_seq, "source": i} for i in (0, 2)])
    replay = call_as(app, scopes, "B", "shared.replay", **share)
    assert replay["actions"][0]["receipt"]["receipt_id"] == "A-receipt"
    seq = _tool_result(root, "B", "current")
    proposal = _select(app, scopes, "B", "current", {**share, "original": {"seq": a_seq, "source": 2}})
    assert proposal["kind"] == "abstract_to_instance"
    assert call_as(app, scopes, "B", "pending.list")["items"] == []
    assert call_as(app, scopes, "B", "use.list")["items"][0]["pending_id"] == proposal["pending_id"]
    assert_error("EXPERIENCE_PENDING_NOT_FOUND", lambda: call_as(app, scopes, "C", "use.open", **_pending(proposal)))
    capture = call_as(app, scopes, "B", "capture.prepare", trace_id="current", first_seq=seq, last_seq=seq)
    invalid = _claim("made-up", observation={"seq": seq, "source": 0, "conditions": "local test"})
    assert_error("EXPERIENCE_OBSERVATION_INVALID", lambda: _save(app, scopes, "B", proposal, seq, [invalid]))
    assert app.invoke("experience.list", {"project": "B"})["cases"] == []
    assert call_as(app, scopes, "B", "pending.open", **_pending(capture))["status"] == "pending"

    claim = _claim("fresh-result", observation={"seq": seq, "source": 2, "conditions": "local test"})
    with ThreadPoolExecutor(max_workers=2) as workers:
        saved, retry = workers.map(lambda _: _save(app, scopes, "B", proposal, seq, [claim]), range(2))
    assert retry == saved and saved["case"]["case_id"] == capture["candidate"]["case_id"]
    assert call_as(app, scopes, "B", "pending.open", **_pending(capture))["status"] == "committed"
    assert app.invoke("experience.list", {"project": "B"})["cases"] == [saved["case"]]
    close_owned_storage()
    assert _save(app, scopes, "B", proposal, seq, [claim]) == saved
    assert_error("EXPERIENCE_REQUEST_CONFLICT", lambda: _save(app, scopes, "B", proposal, seq, []))
    assert call_as(app, scopes, "B", "use.list")["items"] == []
    b_replay = call_as(app, scopes, "B", "replay", **_case(saved["case"]))
    assert b_replay["actions"][0]["receipt"]["execution_id"] == "B-execution"
    local = call_as(app, scopes, "B", "use.read", **_case(saved["case"]))
    assert local["claims"][0]["local_observation_review"]["status"] == "available"


def test_working_agent_stages_one_review_with_a_verified_result(projects, monkeypatch):
    from backend.core.loop.protocol_tools.experience import install
    from tests.test_experience_recall import _answer, _provider

    app, scopes, root = projects
    a_seq = _tool_result(root, "A", "source")
    share = _publish(app, scopes, "A", "B", "comparison", _capture(app, "A", "source", a_seq))
    storage = get_storage(root / "B")
    seq = _tool_result(root, "B", "current", process_id="agent", task_id="work")
    run = call_as(app, scopes, "B", "capture.prepare", trace_id="current", first_seq=seq, last_seq=seq)
    route = _provider("local")
    process = SimpleNamespace(process_id="agent", active_task_id="work", role="supervisor", parent_id=None,
                              bound_storage=storage, _coordination_lock=RLock(), runtime_preferences={
                                  "experience_trace_id": "current", "effective_provider_id": route["provider_id"],
                              })
    opened_source = _answer(process, route, {"operation": "open", **share})["value"]["use_source"]
    events = []
    ctx = SimpleNamespace(process=process, tools={}, on_stream_event=events.append)
    install(ctx)
    args = {"operation": "use", "first_seq": seq, "reason": "Compare time to first feedback.",
            "use": {"question": "Which step revealed the mismatch?", "outcome": "adapted",
                    "sources": [{**opened_source, "id": "old"}],
                    "claims": [{"id": "method", "kind": "judgment", "text": "Record the first visible feedback.",
                                "inspiration": ["old"]},
                               {"id": "result", "kind": "observation", "text": "The setup exposed the mismatch.",
                                "observation": {"seq": seq, "conditions": "Same scripted input."}}]}}
    nominate = ctx.tools["experience_nominate"].execute
    pending = nominate(args)
    assert pending["status"] == "pending" and pending["pending_id"] == run["pending_id"]
    assert pending["version"] != run["version"] and nominate(args) == pending
    assert events[-1]["event"] == "experience_pending_changed"
    listed = call_as(app, scopes, "B", "pending.list")["items"]
    assert [(item["pending_id"], item["kind"]) for item in listed] == [(run["pending_id"], "abstract_to_instance")]
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "B", "pending.resolve", **_pending(run), action="accept"))
    opened = call_as(app, scopes, "B", "pending.open", **_pending(pending))
    assert opened["preview"]["source"]["trace_id"] == "current"
    draft = opened["candidate"]["draft"]
    assert draft["claims"][1]["observation"]["source"] != 0
    _review_unsaved_use(app, scopes, root, pending, draft["note"], monkeypatch)
    revised = call_as(app, scopes, "B", "pending.revise", **_pending(pending), patch={"note": "User reviewed the comparison."})
    close_owned_storage()
    saved = call_as(app, scopes, "B", "pending.resolve", **_pending(revised), action="accept")
    assert saved["case"]["case_id"] == run["candidate"]["case_id"]
    assert call_as(app, scopes, "B", "pending.resolve", **_pending(revised), action="accept") == saved
    local = call_as(app, scopes, "B", "use.read", **_case(saved["case"]))
    assert local["note"] == "User reviewed the comparison."
    assert local["claims"][1]["local_observation_review"]["status"] == "available"
    assert call_as(app, scopes, "B", "pending.list")["items"] == []


def test_transitive_review_checks_exact_evidence_and_distinguishes_lost_access(projects):
    app, scopes, root = projects
    seq_a = _tool_result(root, "A", "original")
    a = _capture(app, "A", "original", seq_a)
    location = {"seq": seq_a, "source": 2}
    a_links = [_publish(app, scopes, "A", "B", name, a, originals=[location])
               for name in ("lesson-A", "another-view-of-A")]
    seq_b = _tool_result(root, "B", "adapt")
    b_proposal = _select(app, scopes, "B", "adapt", *({**ref, "original": location} for ref in a_links))
    evidence = [item["id"] for item in b_proposal["candidate"]["sources"]]
    b = _save(app, scopes, "B", b_proposal, seq_b, [
        _claim("dependent", evidence=evidence),
        _claim("experiment", observation={"seq": seq_b, "source": 2, "conditions": "New B fixture"}),
        {**_claim("inspiration"), "inspiration": evidence},
    ])["case"]
    b_link = _publish(app, scopes, "B", "C", "B-way", b, claim_ids=["dependent", "experiment", "inspiration"])
    seq_c = _tool_result(root, "C", "continue")
    c_proposal = _select(app, scopes, "C", "continue", {**b_link, "claim_id": "dependent"})
    c = _save(app, scopes, "C", c_proposal, seq_c, [
        _claim("downstream", evidence=[c_proposal["candidate"]["sources"][0]["id"]]),
    ])["case"]
    c_link = _publish(app, scopes, "C", "D", "C-way", c, claim_ids=["downstream"])

    def check(issues):
        b_view = call_as(app, scopes, "C", "shared.open", **b_link)
        in_b = {claim["id"]: claim for claim in b_view["claims"]}
        in_c = call_as(app, scopes, "D", "shared.open", **c_link)
        assert in_b["experiment"]["review"]["status"] == "available"
        assert in_b["inspiration"]["has_inspiration"] is True
        assert in_b["inspiration"]["review"]["status"] == "recorded"
        assert in_b["dependent"]["review"]["issues"] == in_c["claims"][0]["review"]["issues"] == issues
        assert ("excerpt" in b_view) is (not issues)
        assert ("text" in in_c["claims"][0]) is not any(issue in issues for issue in ("source_unavailable", "permission_denied"))
        assert "text" in in_b["experiment"]
        sanitized = json.dumps(in_c)
        assert a_links[0]["share_id"] not in sanitized and "private-sentinel" not in sanitized
        return in_c["claims"][0]["review"]

    assert check([])["origin_count"] == 1
    assert not call_as(app, scopes, "C", "shared.search", query="excerpt")["items"]
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "C", "shared.open", **a_links[0]))
    storage = get_storage(root / "A")
    page = storage.read_experience_source(a["case_id"], **location)
    digest = page["sha256"]
    blob = storage.paths.cas_dir / digest[:2] / digest[2:]
    original = blob.read_bytes()
    blob.unlink()
    assert check(["source_unavailable"])["status"] == "needs_review"
    blob.write_bytes(original)
    correction = call_as(app, scopes, "A", "correct", **_case(a), selection=location, reason="private-sentinel")
    assert call_as(app, scopes, "A", "correct", **_case(a), selection=location, reason="private-sentinel") == correction
    close_owned_storage()
    assert check(["corrected"])["origin_count"] == 1
    call_as(app, scopes, "A", "share.revoke", **a_links[0])
    assert check(["corrected", "permission_denied"])["origin_count"] == 1


def test_discard_and_unreadable_selection_do_not_save_cases(projects):
    app, scopes, root = projects
    seq = _tool_result(root, "A", "source")
    a = _capture(app, "A", "source", seq)
    ref = _publish(app, scopes, "A", "B", "excerpt", a)
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: _select(
        app, scopes, "C", "browse", {**ref, "view": "metadata"},
    ))
    proposal = _select(app, scopes, "B", "browse", {**ref, "view": "excerpt"})
    assert call_as(app, scopes, "B", "use.resolve", **_pending(proposal), action="discard")["status"] == "discarded"
    assert call_as(app, scopes, "B", "use.list")["items"] == []
    assert app.invoke("experience.list", {"project": "B"})["cases"] == []


@pytest.mark.parametrize("position", ["before", "after"])
def test_use_recovers_from_unconfirmed_transaction(projects, position):
    app, scopes, root = projects
    a_seq = _tool_result(root, "A", "original")
    a = _capture(app, "A", "original", a_seq)
    ref = _publish(app, scopes, "A", "B", "source", a)
    b_seq = _tool_result(root, "B", "apply")
    proposal = _select(app, scopes, "B", "apply", {**ref, "view": "excerpt"})
    storage = get_storage(root / "B")
    with inject(storage, "state", position):
        with pytest.raises(StorageCommitUnknown):
            _save(app, scopes, "B", proposal, b_seq)
    close_owned_storage()
    cases = app.invoke("experience.list", {"project": "B"})["cases"]
    assert len(cases) == (position == "after")
    saved = _save(app, scopes, "B", proposal, b_seq)
    assert app.invoke("experience.list", {"project": "B"})["cases"] == [saved["case"]]
    assert _save(app, scopes, "B", proposal, b_seq) == saved
