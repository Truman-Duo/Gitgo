import io
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from types import SimpleNamespace

import pytest

from backend.core.application.services import ApplicationServices, OperationError
from backend.core.loop.trace import TraceJournal
from backend.core.llm_config import LLMConfigManager
from backend.core.native_host import NativeHost
from backend.core.storage import StorageReferenceMissing, close_owned_storage, get_storage, resolve_existing_storage_paths
from backend.core.storage.repositories import experience_pending


@pytest.fixture
def projects(monkeypatch, tmp_path_factory):
    tmp_path = tmp_path_factory
    for key, name in {
        "GITGO_CONFIG_PATH": "config.json", "GITGO_LLM_CONFIG_PATH": "providers.json",
        "GITGO_LLM_SECRET_PATH": "secrets.json", "GITGO_STATE_HOME": "state",
    }.items():
        monkeypatch.setenv(key, str(tmp_path / name))
    monkeypatch.delenv("GITGO_OBSERVER_DIR", raising=False)
    app = ApplicationServices()
    scopes = {}
    for project in ("A", "B", "C", "D", "E"):
        workspace = tmp_path / project
        app.project_create(project, str(workspace), workspace_mode="create_new")
        app.invoke("experience.list", {"project": project})
        paths = resolve_existing_storage_paths(workspace)
        scopes[project] = {"project": project, "expected_project_id": paths.project_id}
    try:
        yield app, scopes, tmp_path
    finally:
        close_owned_storage()


def make_run(root, trace_id="run-evidence"):
    storage = get_storage(root / "A")
    with TraceJournal(root / "A", trace_id, storage=storage) as trace:
        kept = trace.append({"event": "tool_result", "tool_name": "read_file"},
                            detail={"data": {"content": "approved-original 🧪\n" * 700}})
        private = trace.append({"event": "tool_result", "tool_name": "read_file"},
                               detail={"data": {"content": "PRIVATE_SOURCE_MARKER"}})
    return kept["seq"], private["seq"]


def capture_args(first, last, trace_id="run-evidence"):
    return {"trace_id": trace_id, "first_seq": first, "last_seq": last, "reason": "One observed contrast"}


def assert_error(code, call):
    with pytest.raises(OperationError) as caught:
        call()
    assert caught.value.code == code
    return caught.value.to_dict()


def call_as(app, scopes, project, operation, **arguments):
    return app.invoke("experience." + operation, {**scopes[project], **arguments})


def test_capture_pending_is_private_and_commits_one_case_after_reopen(projects):
    app, scopes, root = projects
    first, last = make_run(root)
    candidate = call_as(app, scopes, "A", "capture.prepare", **capture_args(first, last))
    ref = {key: candidate[key] for key in ("pending_id", "version")}
    assert candidate["kind"] == "run_to_instance"
    assert app.invoke("experience.list", {"project": "A"})["cases"] == []
    assert call_as(app, scopes, "B", "pending.list")["items"] == []
    assert_error("EXPERIENCE_CASE_NOT_FOUND", lambda: app.invoke(
        "experience.open", {"project": "A", "case_id": candidate["candidate"]["case_id"]}))
    assert_error("EXPERIENCE_PENDING_NOT_FOUND", lambda: call_as(app, scopes, "B", "pending.open", **ref))
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "pending.resolve", pending_id=ref["pending_id"], version="stale", action="accept"))
    close_owned_storage()
    preview = call_as(app, scopes, "A", "pending.open", **ref)
    assert preview["candidate"] == candidate["candidate"]
    assert preview["preview"]["transfer"]["status"] == "pending"
    sources = preview["preview"]["events"][0]["sources"]
    source = next(i for i, entry in enumerate(sources) if entry["kind"] == "file_content")
    page = call_as(app, scopes, "A", "pending.source", **ref, seq=first, source=source)
    assert "approved-original" in page["text"]
    assert_error("EXPERIENCE_PENDING_NOT_FOUND", lambda: call_as(
        app, scopes, "B", "pending.source", **ref, seq=first, source=source))
    assert call_as(app, scopes, "A", "capture.prepare", **capture_args(first, last)) == candidate
    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(workers.map(lambda _: call_as(app, scopes, "A", "pending.resolve", **ref, action="accept"), range(2)))
    assert results[0] == results[1]
    saved = results[0]["case"]
    assert saved["transfer"]["status"] == results[0]["status"] == "committed"
    assert app.invoke("experience.capture", {"project": "A", **capture_args(first, last)}) == saved
    assert app.invoke("experience.list", {"project": "A"})["cases"] == [saved]
    assert call_as(app, scopes, "A", "pending.list")["items"] == []


def test_direct_capture_settles_staged_copy_and_expiration_releases_objects(projects, monkeypatch):
    app, scopes, root = projects
    first, last = make_run(root)
    first_candidate = call_as(app, scopes, "A", "capture.prepare", **capture_args(first, first))
    receipt = app.invoke("experience.capture", {"project": "A", **capture_args(first, first)})
    assert receipt["version"] == first_candidate["candidate"]["case_version"]
    assert call_as(app, scopes, "A", "pending.list")["items"] == []
    second = call_as(app, scopes, "A", "capture.prepare", **capture_args(last, last))
    ref = {key: second[key] for key in ("pending_id", "version")}
    assert call_as(app, scopes, "A", "pending.resolve", **ref, action="discard")["status"] == "discarded"
    retry = call_as(app, scopes, "A", "capture.prepare", **capture_args(last, last))
    assert retry["pending_id"] == second["pending_id"]
    assert retry["version"] != second["version"]
    after = (datetime.fromisoformat(retry["expires_at"]) + timedelta(seconds=1)).isoformat()
    monkeypatch.setattr(experience_pending, "_utc_now", lambda: after)
    assert call_as(app, scopes, "A", "pending.list")["items"] == []
    assert call_as(app, scopes, "A", "pending.open", pending_id=retry["pending_id"],
                   version=retry["version"])["status"] == "expired"
    assert app.invoke("experience.list", {"project": "A"})["cases"] == [receipt]
    storage = get_storage(root / "A")
    manifest = retry["candidate"]["case_version"]
    digest = manifest.removeprefix("sha256:")
    past = time.time() - 60 * 86400
    os.utime(storage.paths.cas_dir / digest[:2] / digest[2:], (past, past))
    storage.maintain_cas(force=True)
    with pytest.raises(StorageReferenceMissing):
        storage.read_blob(manifest, repair=False)


def test_capture_revision_keeps_nomination_and_only_commits_the_reviewed_range(projects):
    app, scopes, root = projects
    first, last = make_run(root)
    storage = get_storage(root / "A")
    pending = storage.prepare_experience("run-evidence", first, last, "Observation by the child",
                                         nomination={"role": "child", "process_id": "child", "task_id": "work"})
    old = {"pending_id": pending["pending_id"], "version": pending["version"]}
    revised = call_as(app, scopes, "A", "pending.revise", **old, patch={
        "last_seq": first, "reason": "Confirmed only the displayed result",
    })
    new = {"pending_id": revised["pending_id"], "version": revised["version"]}
    assert new["pending_id"] == old["pending_id"] and new["version"] != old["version"]
    assert revised["expires_at"] == pending["expires_at"]
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "pending.resolve", **old, action="accept"))
    assert_error("EXPERIENCE_PENDING_REVIEW_REQUIRED", lambda: app.invoke(
        "experience.capture", {"project": "A", **capture_args(first, last)}))
    assert app.invoke("experience.list", {"project": "A"})["cases"] == []
    close_owned_storage()
    preview = call_as(app, scopes, "A", "pending.open", **new)["preview"]
    assert preview["reason"] == "Confirmed only the displayed result"
    assert preview["nomination"]["reason"] == "Observation by the child"
    assert [event["seq"] for event in preview["events"]] == [first]
    assert_error("EXPERIENCE_SOURCE_NOT_FOUND", lambda: call_as(
        app, scopes, "A", "pending.source", **new, seq=last, source=0))
    saved = call_as(app, scopes, "A", "pending.resolve", **new, action="accept")["case"]
    assert saved["source"]["last_seq"] == first
    assert saved["reason"] == preview["reason"]
    assert app.invoke("experience.capture", {"project": "A", **capture_args(first, first)}) == saved
    assert_error("EXPERIENCE_SELECTION_CHANGED", lambda: app.invoke(
        "experience.capture", {"project": "A", **capture_args(first, last)}))
    assert call_as(app, scopes, "A", "capture.prepare", **capture_args(first, last))["case"] == saved
    assert app.invoke("experience.list", {"project": "A"})["cases"] == [saved]


def test_revising_shared_draft_rechecks_recipients_and_publishes_only_the_new_version(projects):
    app, scopes, root = projects
    first, _ = make_run(root)
    case = app.invoke("experience.capture", {"project": "A", **capture_args(first, first)})
    grant = lambda p: {"project": p, "project_id": scopes[p]["expected_project_id"], "access": "excerpt"}
    share = call_as(app, scopes, "A", "share.prepare", request_id="draft-review",
                    case_id=case["case_id"], case_version=case["version"], title="First draft",
                    excerpt="First wording", audience=[grant("B")])
    old = {key: share[key] for key in ("pending_id", "version")}
    assert_error("EXPERIENCE_ARGUMENT_INVALID", lambda: call_as(
        app, scopes, "A", "pending.revise", **old, patch={"case_id": "other-case"}))
    revised = call_as(app, scopes, "A", "pending.revise", **old, patch={
        "title": "Reviewed draft", "excerpt": "Reviewed wording", "audience": [grant("C")],
    })
    new = {key: revised[key] for key in ("pending_id", "version")}
    assert new["pending_id"] == old["pending_id"] and new["version"] != old["version"]
    preview = call_as(app, scopes, "A", "pending.open", **new)["preview"]
    index = next(i for i, entry in enumerate(preview["events"][0]["sources"]) if entry["kind"] == "file_content")
    assert "approved-original" in call_as(app, scopes, "A", "pending.source", **new, seq=first, source=index)["text"]
    assert_error("EXPERIENCE_PENDING_NOT_FOUND", lambda: call_as(
        app, scopes, "C", "pending.source", **new, seq=first, source=index))
    assert call_as(app, scopes, "B", "shared.search", query="draft")["items"] == []
    assert call_as(app, scopes, "C", "shared.search", query="draft")["items"] == []
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "pending.resolve", **old, action="accept"))
    published = call_as(app, scopes, "A", "pending.resolve", **new, action="accept")["share"]
    assert published["version"] == new["version"]
    assert call_as(app, scopes, "B", "shared.search", query="draft")["items"] == []
    assert call_as(app, scopes, "C", "shared.search", query="draft")["items"][0]["title"] == "Reviewed draft"
    assert_error("EXPERIENCE_PENDING_INACTIVE", lambda: call_as(
        app, scopes, "A", "pending.source", **new, seq=first, source=index))


def test_nomination_binds_observation_to_the_actual_agent(projects):
    from backend.core.loop.protocol_tools import experience

    app, scopes, root = projects
    storage = get_storage(root / "A")
    with TraceJournal(root / "A", "primary-run", storage=storage) as trace:
        main = trace.append({"event": "tool_result", "tool_name": "read_file", "process_id": "main",
                             "task_id": "primary-run", "result_preview": "Main observation"}, detail={})
        lookup = trace.append({"event": "tool_result", "tool_name": "lesson_search", "process_id": "main",
                               "task_id": "primary-run", "result_preview": "A previously confirmed lesson"}, detail={})
        child = trace.append({"event": "tool_result", "tool_name": "read_file", "process_id": "child",
                              "task_id": "primary-run", "agent_task_id": "subtask",
                              "result_preview": "Child observation"}, detail={})
    events = []
    for process_id, task, parent, expected in (("main", "primary-run", None, main), ("child", "subtask", "main", child)):
        process = SimpleNamespace(bound_storage=storage, role="executor", parent_id=parent,
                                  process_id=process_id, active_task_id=task,
                                  runtime_preferences={"experience_trace_id": "primary-run"})
        ctx = SimpleNamespace(process=process, tools={}, on_stream_event=events.append)
        experience.install(ctx)
        nominate = ctx.tools["experience_nominate"].execute
        assert nominate({"operation": "sources"})["sources"] == [
            {"seq": expected["seq"], "event": "tool_result", "tool_name": "read_file"},
        ]
        if parent is None:
            retry = nominate({"first_seq": lookup["seq"], "reason": "Repeat a historical lesson"})
            assert retry["error_code"] == "EXPERIENCE_SOURCE_UNAVAILABLE"
            skip = nominate({"operation": "skip", "first_seq": child["seq"], "reason": "Reviewed the child read"})
            assert skip["error_code"] == "EXPERIENCE_SOURCE_UNAVAILABLE"
        assert nominate({"first_seq": main["seq"], "last_seq": child["seq"],
                         "reason": "Both events"})["error_code"] == "EXPERIENCE_SOURCE_UNAVAILABLE"
        reply = nominate({"reason": "Relevant observation by " + process_id})
        assert reply["source"]["first_seq"] == expected["seq"]
        preview = call_as(app, scopes, "A", "pending.open",
                          pending_id=reply["pending_id"], version=reply["version"])["preview"]
        assert preview["nomination"]["process_id"] == process_id
        assert preview["nomination"]["task_id"] == task
        assert preview["reason"] == "Relevant observation by " + process_id
    assert [event["process_id"] for event in events] == ["main", "child"]
    assert call_as(app, scopes, "B", "pending.list")["items"] == []


def test_conversation_nomination_checks_original_user_turn_and_session(projects):
    from backend.core.loop.protocol_tools import experience
    from backend.core.loop.session import AgentSession

    app, scopes, root = projects
    storage = get_storage(root / "A")
    session = AgentSession()
    original = "Trial GL-4 compared the same batch at two settings."

    def record(task_id, content, session_id, *, workspace=root / "A", runtime=storage):
        session.host_ledger.append({"event": "task_user_instruction_received", "task_id": task_id,
                                    "process_id": "agent", "content": content})
        with TraceJournal(workspace, task_id, storage=runtime) as trace:
            row = trace.append({"event": "task_admitted", "task_id": task_id, "process_id": "agent",
                                "session_id": session_id}, detail={"instruction": content})
            return {"trace_id": row["trace_id"], "seq": row["seq"]}

    source_ref = record("earlier turn", original, session.session_id)
    other_session = record("foreign", "GL-4 text in another session", "different-session")
    other_project = record("other-project", "GL-4 in a different project", session.session_id,
                           workspace=root / "B", runtime=get_storage(root / "B"))
    current = record("current", "Keep my earlier observation.", session.session_id)
    future = record("later", "GL-4 from a later turn", session.session_id)
    process = SimpleNamespace(session=session, bound_storage=storage, role="supervisor", parent_id=None,
                              process_id="agent", active_task_id="current", runtime_preferences={"experience_trace_id": "current"})
    ctx = SimpleNamespace(process=process, tools={}, on_stream_event=None)
    experience.install(ctx)
    nominate = ctx.tools["experience_nominate"].execute

    expected = {"source_ref": source_ref, "role": "user", "excerpt": original, "truncated": False}
    assert nominate({"operation": "search", "query": "gl-4 settings batch"})["sources"] == [expected]
    assert nominate({"operation": "search"})["sources"] == [expected]
    assert nominate({"operation": "search", "query": "gl-4 missing"})["sources"] == []
    assert nominate({"operation": "sources"})["sources"] == [{"seq": current["seq"], "event": "task_admitted"}]
    for ref in (other_session, other_project, current, future, {**source_ref, "seq": source_ref["seq"] + 1}):
        denied = nominate({"operation": "propose", "source_ref": ref, "reason": "Take that observation"})
        assert denied["error_code"] == "EXPERIENCE_SOURCE_UNAVAILABLE"
    conflict = nominate({"operation": "propose", "source_ref": source_ref, "first_seq": 1, "reason": "Mixed sources"})
    assert conflict["error_code"] == "EXPERIENCE_SELECTION_INVALID"
    assert call_as(app, scopes, "A", "pending.list")["items"] == []

    args = {"operation": "propose", "source_ref": source_ref, "reason": "The user chose the earlier comparison."}
    pending = nominate(args)
    assert pending["status"] == "pending" and nominate(args) == pending
    ref = {key: pending[key] for key in ("pending_id", "version")}
    view = call_as(app, scopes, "A", "pending.open", **ref)["preview"]
    assert view["source"] == {"trace_id": source_ref["trace_id"], "first_seq": source_ref["seq"],
                              "last_seq": source_ref["seq"]}
    assert view["nomination"]["task_id"] == "current"
    detail = next(index for index, entry in enumerate(view["events"][0]["sources"]) if entry["kind"] == "detail")
    saved = call_as(app, scopes, "A", "pending.resolve", **ref, action="accept")["case"]
    page = app.invoke("experience.source", {"project": "A", "case_id": saved["case_id"],
                   "seq": source_ref["seq"], "source": detail})
    assert json.loads(page["text"])["instruction"] == original


@pytest.mark.parametrize('settled_status', ['discarded', 'expired'])
def test_agent_retry_does_not_reopen_settled_evidence(projects, monkeypatch, settled_status):
    from backend.core.loop.protocol_tools import experience as nomination_tool
    from backend.core.storage.repositories import experience as repository

    app, scopes, root = projects
    storage = get_storage(root / 'A')
    with TraceJournal(root / 'A', 'run', storage=storage) as trace:
        first, second = [trace.append({
            'event': 'tool_result', 'tool_name': 'read_file', 'process_id': 'main', 'task_id': 'run',
        }, detail={'data': {'content': text}})['seq'] for text in ('First finding', 'Other finding')]

    notifications = []
    process = SimpleNamespace(bound_storage=storage, role='executor', parent_id=None, process_id='main',
                              active_task_id='run', runtime_preferences={'experience_trace_id': 'run'})
    ctx = SimpleNamespace(process=process, tools={}, on_stream_event=notifications.append)
    nomination_tool.install(ctx)
    observed = {'first_seq': first, 'reason': 'Preserve the first finding'}
    candidate = ctx.tools['experience_nominate'].execute(observed)
    reference = {key: candidate[key] for key in ('pending_id', 'version')}
    if settled_status == 'discarded':
        assert call_as(app, scopes, 'A', 'pending.resolve', **reference, action='discard')['status'] == 'discarded'
    else:
        pending, = call_as(app, scopes, 'A', 'pending.list')['items']
        after_expiry = (datetime.fromisoformat(pending['expires_at']) + timedelta(seconds=1)).isoformat()
        monkeypatch.setattr(repository, '_utc_now', lambda: after_expiry)

    close_owned_storage()
    process.bound_storage = get_storage(root / 'A')
    nomination_tool.install(ctx)
    nominate = ctx.tools['experience_nominate'].execute
    retry = nominate(observed)
    assert retry['status'] == settled_status
    assert {key: retry[key] for key in reference} == reference
    assert call_as(app, scopes, 'A', 'pending.list')['items'] == []
    assert len(notifications) == 1

    next_proposal = nominate({'first_seq': second, 'reason': 'Preserve the separate finding'})
    assert next_proposal['status'] == 'pending'
    assert next_proposal['pending_id'] != reference['pending_id']
    assert len(notifications) == 2


def test_approved_share_tiers_and_revocation_after_reopen(projects):
    app, scopes, root = projects
    first, last = make_run(root)
    saved = app.invoke("experience.capture", {"project": "A", **capture_args(first, last)})
    case = app.invoke("experience.open", {"project": "A", "case_id": saved["case_id"]})
    file_source = next(i for i, entry in enumerate(case["events"][0]["sources"]) if entry["kind"] == "file_content")
    share_args = {
        "request_id": "one-selection", "case_id": saved["case_id"], "case_version": saved["version"],
        "title": "Single contrast", "keywords": ["mechanism"], "excerpt": "Approved_EXCERPT_ONLY",
        "originals": [{"seq": first, "source": file_source}],
        "audience": [{"project": project, "project_id": scopes[project]["expected_project_id"], "access": access}
                     for project, access in (("B", "discover"), ("C", "excerpt"), ("D", "original"))],
    }
    candidate = call_as(app, scopes, "A", "share.prepare", **share_args)
    assert "PRIVATE_SOURCE_MARKER" not in json.dumps(candidate)
    assert call_as(app, scopes, "A", "share.prepare", **share_args) == candidate
    assert call_as(app, scopes, "B", "shared.search", query="mechanism") == {"items": []}
    assert_error("EXPERIENCE_REQUEST_CONFLICT", lambda: call_as(
        app, scopes, "A", "share.prepare", **{**share_args, "title": "Changed selection"}))
    pending = {key: candidate[key] for key in ("pending_id", "version")}
    assert_error("EXPERIENCE_PENDING_NOT_FOUND", lambda: call_as(app, scopes, "B", "pending.open", **pending))
    close_owned_storage()
    with ThreadPoolExecutor(max_workers=2) as workers:
        published = list(workers.map(lambda _: call_as(
            app, scopes, "A", "pending.resolve", **pending, action="accept"), range(2)))
    assert published[0] == published[1]
    assert call_as(app, scopes, "A", "pending.list")["items"] == []
    ref = {key: published[0]["share"][key] for key in ("share_id", "version")}
    for project, access in (("B", "discover"), ("C", "excerpt"), ("D", "original")):
        hit, = call_as(app, scopes, project, "shared.search", query="mechanism")["items"]
        assert hit["share_id"] == ref["share_id"]
        view = call_as(app, scopes, project, "shared.open", **ref)
        assert view["access"] == access
        assert ("excerpt" in view) == (access != "discover")
        assert ("sources" in view) == (access == "original")
        assert str(root) not in json.dumps(view)
    assert call_as(app, scopes, "B", "shared.search", query="Approved_EXCERPT_ONLY")["items"] == []
    assert len(call_as(app, scopes, "C", "shared.search", query="Approved_EXCERPT_ONLY")["items"]) == 1
    assert call_as(app, scopes, "E", "shared.search")["items"] == []
    source = {**ref, "seq": first, "source": file_source}
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "C", "shared.source", **source))
    hidden = assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "E", "shared.open", **ref))
    assert hidden == assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(
        app, scopes, "E", "shared.open", **{**ref, "share_id": "unavailable"}))
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(
        app, scopes, "D", "shared.source", **{**source, "seq": last}))
    page = call_as(app, scopes, "D", "shared.source", **source)
    assert page["has_more"]
    assert "approved-original" in page["text"] and "PRIVATE_SOURCE_MARKER" not in page["text"]
    target = scopes["D"]["expected_project_id"]
    assert call_as(app, scopes, "A", "share.revoke", **ref, target_project_id=target)["status"] == "revoked"
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(
        app, scopes, "D", "shared.source", **source, offset=page["next_offset"]))
    assert call_as(app, scopes, "C", "shared.open", **ref)["excerpt"] == "Approved_EXCERPT_ONLY"
    call_as(app, scopes, "A", "share.revoke", **ref)
    close_owned_storage()
    assert call_as(app, scopes, "B", "shared.search")["items"] == []
    assert_error("EXPERIENCE_SHARE_NOT_FOUND", lambda: call_as(app, scopes, "C", "shared.open", **ref))
    assert call_as(app, scopes, "A", "pending.resolve", **pending, action="accept") == published[0]
    assert call_as(app, scopes, "C", "shared.search")["items"] == []
    assert app.invoke("experience.open", {"project": "A", "case_id": saved["case_id"]})["version"] == saved["version"]


def test_host_pending_events_are_scoped_and_observer_omits_memory_bodies(projects, monkeypatch):
    _app, scopes, root = projects
    first, _last = make_run(root)
    out = io.StringIO()
    host = NativeHost(stdout=out)
    logs = []
    host._observer = SimpleNamespace(trial=None, recorder=SimpleNamespace(
        submit=lambda _channel, message, **_kw: logs.append(message),
    ))
    try:
        host._handle_request({
            "request_id": "prepare", "operation": "experience.capture.prepare",
            "arguments": {**scopes["A"], **capture_args(first, first), "reason": "PRIVATE_REASON_MARKER"},
        })
        envelopes = [json.loads(line) for line in out.getvalue().splitlines()]
        assert envelopes[0]["project"] == "A"
        assert envelopes[0]["payload"] == {
            "event": "experience_pending_changed", "project_id": scopes["A"]["expected_project_id"],
        }
        assert envelopes[1]["result"]["summary"] == "PRIVATE_REASON_MARKER"
        assert "PRIVATE_REASON_MARKER" not in "\n".join(logs)
        assert sum("body_omitted" in line for line in logs) == 2
        host._dispatch({"operation": "experience.pending.list", "arguments": scopes["A"]})
        assert ("A", scopes["A"]["expected_project_id"]) in host._experience_pending_alarms
        ref = {"project_id": scopes["A"]["expected_project_id"], "pending_id": "pending",
               "version": "revision", "context_id": "preview", "approved": True}

        def send_btw(cmd, timeout):
            event = {"event": "btw_complete", "sidecar_id": cmd["sidecar_id"],
                     "result": {"answer": "REVIEW_DRAFT_MARKER"}}
            host._on_daemon_event("A", event)
            return event["result"]

        monkeypatch.setattr(host, "_get_daemon", lambda *_args, **_kwargs: SimpleNamespace(send_btw=send_btw))
        host._handle_request({"request_id": "review-answer", "operation": "runtime.btw", "arguments": {
            "project": "A", "question": "REVIEW_COMMENT_MARKER", "experience_review": ref,
        }})
        assert "REVIEW_DRAFT_MARKER" in out.getvalue()
        assert "REVIEW_DRAFT_MARKER" not in "\n".join(logs)
        assert "REVIEW_COMMENT_MARKER" not in "\n".join(logs)
    finally:
        host._observer = None
        host._pool.shutdown()
        host._summary_pool.shutdown()


@contextmanager
def receiver(reply):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, body))
            data = json.dumps(reply).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        thread = Thread(target=http.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{http.server_port}/v1", requests
        finally:
            http.shutdown()
            thread.join()


def test_btw_requires_the_displayed_scope_and_returns_only_an_unapplied_patch(projects, monkeypatch):
    from backend.core.daemon.dispatch import _cmd_task_body

    app, scopes, root = projects
    with TraceJournal(root / "A", "scoped-review", storage=get_storage(root / "A")) as trace:
        shown = trace.append({"event": "tool_result", "tool_name": "read_file", "result_preview": "APPROVED_OBSERVATION"},
                             detail={})
        trace.append({"event": "tool_result", "tool_name": "read_file", "result_preview": "PRIVATE_OUTSIDE_SELECTION"},
                     detail={})
    item = call_as(app, scopes, "A", "capture.prepare", **capture_args(shown["seq"], shown["seq"], "scoped-review"))
    ref = {key: item[key] for key in ("pending_id", "version")}
    answer = '```json\n{"reason":"Shorter finding based on the excerpt"}\n```\n\nThe selected range still supports it.'
    with receiver({"choices": [{"message": {"content": answer}, "finish_reason": "stop"}]}) as (endpoint, requests):
        provider = {"id": "review-service", "name": "Review", "base_url": endpoint, "auth_mode": "none",
                    "model_id": "stub", "kind": "local"}
        LLMConfigManager.save({"active_provider": provider["id"], "providers": [provider]})
        scope = call_as(app, scopes, "A", "pending.btw_context", **ref)
        approved = {key: scope[key] for key in ("project_id", "pending_id", "version", "context_id")}
        events = []
        done = Event()

        def emit(event):
            events.append(event)
            if event["event"] == "btw_complete":
                done.set()

        def run(process, llm_provider, instruction, *, workspace_path, **_kwargs):
            assert not process.tool_registry.list_all()
            assert not workspace_path
            steering = "\n".join(str(message) for message in process.session.messages)
            reply = llm_provider.chat([{"role": "user", "content": steering + instruction}], max_retries=0)
            return {"response": reply, "status": "completed"}

        monkeypatch.setattr("backend.core.loop.executor.agent_step", run)
        command = {"action": "btw", "question": "Shorten the reason"}
        session = SimpleNamespace(workspace_path=root / "A")
        project = SimpleNamespace(name="A")
        _cmd_task_body({**command, "experience_review": {**approved, "approved": False}}, session, project, {}, emit)
        assert events[-1]["code"] == "EXPERIENCE_EGRESS_DENIED" and not requests
        _cmd_task_body({**command, "experience_review": {**approved, "context_id": "changed", "approved": True}},
                       session, project, {}, emit)
        assert events[-1]["code"] == "EXPERIENCE_EGRESS_DENIED" and not requests
        _cmd_task_body({**command, "experience_review": {**approved, "approved": True}}, session, project, {}, emit)
        assert done.wait(8)
        assert events[-1].get("error") is None
        assert events[-1]["result"]["experience_draft"] == {"reason": "Shorter finding based on the excerpt"}
        assert len(requests) == 1
        wire = json.dumps(requests[0][1])
        assert "APPROVED_OBSERVATION" in wire and "PRIVATE_OUTSIDE_SELECTION" not in wire
        assert call_as(app, scopes, "A", "pending.open", **ref)["preview"]["reason"] == "One observed contrast"


def test_review_working_drafts_are_bound_to_the_preview_without_changing_scope_or_pending(projects):
    app, scopes, root = projects
    provider = {"id":"review", "name":"Local review", "model_id":"stub", "auth_mode":"none",
                "base_url":"http://127.0.0.1:1/v1", "kind":"local"}
    LLMConfigManager.save({"active_provider":provider["id"], "providers":[provider]})
    with TraceJournal(root / "A", "draft-range", storage=get_storage(root / "A")) as trace:
        first, *_, last = [trace.append({"event":"tool_result", "tool_name":"read_file",
                                          "result_preview":description}, detail={})["seq"]
                            for description in ("EARLY_EVENT", *(["OMIT_THIS_EVENT"] * 6), "KEEP_THIS_EVENT")]
    item = call_as(app, scopes, "A", "capture.prepare", **capture_args(first, last, "draft-range"))
    ref = {key:item[key] for key in ("pending_id","version")}
    def context(draft):
        return call_as(app, scopes, "A", "pending.btw_context", **ref, working_draft=draft)
    narrowed = {"reason":"New wording", "first_seq":last, "last_seq":last}
    preview = context(narrowed)
    assert preview["context"]["draft"] == narrowed
    assert [row["excerpt"] for row in preview["context"]["evidence"]] == ["KEEP_THIS_EVENT"]
    early = context({**narrowed, "first_seq":first, "last_seq":first})["context"]
    assert [row["excerpt"] for row in early["evidence"]] == ["EARLY_EVENT"]
    assert early["provenance"]["source"]["last_seq"] == first
    assert len(context({"reason":"Full window"})["context"]["evidence"]) == 6
    assert context({**narrowed, "reason":"Later wording"})["context_id"] != preview["context_id"]
    assert_error("EXPERIENCE_ACTION_INVALID", lambda: context({**narrowed, "title":"Different kind"}))
    assert_error("EXPERIENCE_ARGUMENT_INVALID", lambda: context({**narrowed, "last_seq":last+1}))
    assert context({**narrowed, "reason":"A"*241})["context"]["draft"]["reason"] == "A"*241
    assert_error("EXPERIENCE_ARGUMENT_INVALID", lambda: context({**narrowed, "reason":"A"*2001}))
    assert call_as(app, scopes, "A", "pending.open", **ref)["preview"]["reason"] == "One observed contrast"
    saved = call_as(app, scopes, "A", "pending.resolve", **ref, action="accept")["case"]
    item = call_as(app, scopes, "A", "share.prepare", request_id="review-share", case_id=saved["case_id"],
                   case_version=saved["version"], title="Original", keywords=["listed"], excerpt="Saved excerpt",
                   audience=[{"project":"B","project_id":scopes["B"]["expected_project_id"],"access":"excerpt"}])
    ref = {key:item[key] for key in ("pending_id","version")}
    edits = {"excerpt":"A local edit", "title":"Changed", "keywords":["edited"]}
    preview = context(edits)
    assert preview["context"]["draft"] == edits
    assert "audience" not in preview["context"] and "KEEP_THIS_EVENT" not in json.dumps(preview)
    assert context({**edits, "excerpt":"Different content"})["context_id"] != preview["context_id"]
    for name in ("originals", "index_hints", "audience", "claim_ids", "case_version"):
        assert_error("EXPERIENCE_ACTION_INVALID", lambda: context({**edits, name:[]}))
    assert_error("EXPERIENCE_ARGUMENT_INVALID", lambda: context({**edits, "keywords":["x"]*17}))
    assert_error("EXPERIENCE_ARGUMENT_INVALID", lambda: context({**edits, "excerpt":"x"*4001}))
    untouched = call_as(app, scopes, "A", "pending.open", **ref)
    assert untouched["status"] == "pending" and untouched["candidate"]["excerpt"] == "Saved excerpt"


def test_summary_and_embedding_send_only_approved_excerpt_to_each_live_authority(projects):
    app, scopes, root = projects
    first, last = make_run(root)
    saved = app.invoke("experience.capture", {"project": "A", **capture_args(first, last)})
    candidate = call_as(
        app, scopes, "A", "share.prepare", request_id="egress", case_id=saved["case_id"],
        case_version=saved["version"], title="Approved display title", keywords=["local searchable"],
        excerpt="EXACT_APPROVED_EXCERPT", audience=[
            {"project": "B", "project_id": scopes["B"]["expected_project_id"], "access": "discover"},
            {"project": "C", "project_id": scopes["C"]["expected_project_id"], "access": "excerpt"},
        ],
    )
    share = call_as(app, scopes, "A", "pending.resolve", pending_id=candidate["pending_id"],
                    version=candidate["version"], action="accept")["share"]
    ref = {key: share[key] for key in ("share_id", "version")}
    model_response = {
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "Scoped summary"},
                     "finish_reason": "stop"}],
    }
    with receiver(model_response) as (model_url, model_requests), receiver(
        {"data": [{"embedding": [0.25, 0.5]}]},
    ) as (embedding_url, embedding_requests):
        LLMConfigManager.save({"providers": [{
            "id": name, "name": name, "base_url": url, "model_id": name + "-model",
            "kind": "local", "auth_mode": "none", "protocol": "openai_chat",
        } for name, url in (("summary", model_url), ("embedding", embedding_url))]})
        providers = {p["id"]: p["revision"] for p in app.invoke("provider.status")["providers"]}

        def service(purpose):
            return {**ref, "purpose": purpose, "provider_id": purpose, "provider_revision": providers[purpose]}

        def grant(project, purpose, allow=True):
            return call_as(app, scopes, "A", "share.egress",
                           target_project_id=scopes[project]["expected_project_id"], allow=allow, **service(purpose))

        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: call_as(app, scopes, "C", "shared.derive", **service("summary")))
        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: grant("B", "summary"))
        assert not model_requests and not embedding_requests
        grant("C", "summary")
        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: call_as(app, scopes, "C", "shared.derive", **service("embedding")))
        assert call_as(app, scopes, "C", "shared.derive", **service("summary"))["summary"] == "Scoped summary"
        assert len(model_requests) == 1
        assert model_requests[0][1]["messages"][-1] == {"role": "user", "content": "EXACT_APPROVED_EXCERPT"}
        grant("C", "embedding")
        assert call_as(app, scopes, "C", "shared.derive", **service("embedding"))["embedding"] == [0.25, 0.5]
        assert embedding_requests == [("/v1/embeddings", {"model": "embedding-model", "input": "EXACT_APPROVED_EXCERPT"})]
        grant("C", "embedding", allow=False)
        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: call_as(app, scopes, "C", "shared.derive", **service("embedding")))
        assert len(embedding_requests) == 1
        assert call_as(app, scopes, "C", "shared.search", query="local searchable")["items"]
        config = LLMConfigManager.load()
        config["providers"][0]["base_url"] = embedding_url
        LLMConfigManager.save(config)
        assert_error("EXPERIENCE_PROVIDER_CHANGED", lambda: call_as(
            app, scopes, "C", "shared.derive", **service("summary")))
        assert len(model_requests) == len(embedding_requests) == 1
    captured = json.dumps([model_requests, embedding_requests])
    assert "PRIVATE_SOURCE_MARKER" not in captured and "Approved display title" not in captured
