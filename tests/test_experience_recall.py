"""Authorized model recall over committed Instance and Abstract records."""
import json
from threading import RLock
from types import SimpleNamespace

import pytest

from backend.core.application.experience_recall import queue_request, requested_materials, resolve_use_reference
from backend.core.llm_config import LLMConfigManager
from backend.core.loop.provider_context import ContextSections
from backend.core.loop.provider_route_runtime import ProviderRouteRuntime
from backend.core.loop.protocol_tools.experience import install
from backend.core.loop.session import AgentSession
from backend.core.loop.trace import TraceJournal
from backend.core.storage import get_storage
from backend.core.storage.experience_index import normalize_index_hints
from backend.core.storage.models import ExperienceError
from tests.test_experience_transfers import assert_error, call_as, capture_args, make_run, projects


def _provider(kind):
    provider = {"id": "recall-model", "name": "Test recall", "kind": kind, "auth_mode": "none",
                "base_url": "http://127.0.0.1:1/v1", "model_id": "fixture"}
    LLMConfigManager.save({"active_provider": provider["id"], "providers": [provider]})
    configured = LLMConfigManager.load()["providers"][0]
    return {"provider_id": configured["id"], "provider_revision": LLMConfigManager.revision(configured)}


def _process(storage):
    return SimpleNamespace(process_id="recall-process", active_task_id="recall-task", bound_storage=storage,
                           role="supervisor",
                           runtime_preferences={}, _coordination_lock=RLock(), session=AgentSession())


def _answer(process, route, args):
    receipt = queue_request(process, args)
    assert set(receipt) == {"status", "request_id", "result_location"}
    replies = requested_materials(process, route["provider_id"])
    return next(item for item in replies if item["request_id"] == receipt["request_id"])


def _case(app, root, scopes, reason="One observed contrast"):
    first, _ = make_run(root)
    pending = call_as(app, scopes, "A", "capture.prepare", **{**capture_args(first, first), "reason": reason})
    ref = {key: pending[key] for key in ("pending_id", "version")}
    case = call_as(app, scopes, "A", "pending.resolve", **ref, action="accept")["case"]
    opened = app.invoke("experience.open", {"project": "A", "case_id": case["case_id"]})
    source = next(i for i, item in enumerate(opened["events"][0]["sources"]) if item["kind"] == "file_content")
    return {"case_id": case["case_id"], "version": case["version"], "seq": first, "source": source}


def _bind(app, scopes, name, route, process, source):
    entry = call_as(app, scopes, name, "binding.register", binding_id="recall", target_path="answer.md",
                    experience_sources=[source])
    selected = {key: entry[key] for key in ("binding_id", "version")}
    with pytest.raises(ExperienceError) as error:
        app.experience.bind_task(name, scopes[name]["expected_project_id"], selected, process.active_task_id)
    assert error.value.code == "EXPERIENCE_BINDING_PROVIDER_CHANGED"
    process.runtime_preferences["experience_binding"] = app.experience.bind_task(
        name, scopes[name]["expected_project_id"], {**selected, **route}, process.active_task_id,
    )


def _publish_excerpt(app, scopes, route, case, name, excerpt, *, hints=None, original=False):
    target = scopes["B"]["expected_project_id"]
    pending = call_as(
        app, scopes, "A", "share.prepare", request_id=name, title=name,
        case_id=case["case_id"], case_version=case["version"], excerpt=excerpt, index_hints=hints,
        audience=[{"project": "B", "project_id": target, "access": "original" if original else "excerpt"}],
        originals=[{"seq": case["seq"], "source": case["source"]}] if original else [],
    )
    share = call_as(app, scopes, "A", "pending.resolve", pending_id=pending["pending_id"],
                    version=pending["version"], action="accept")["share"]
    ref = {key: share[key] for key in ("share_id", "version")}
    call_as(app, scopes, "A", "share.egress", **ref, **route, purpose="model_read", allow=True,
            target_project_id=target)
    return ref


def test_recall_is_project_scoped_and_past_approval_is_a_readable_source(projects):
    app, scopes, root = projects
    route = _provider("local")
    ref = _case(app, root, scopes)
    a, b = (_process(get_storage(root / name)) for name in ("A", "B"))
    search = {"operation": "search", "query": "observed contrast", "scope": "instance"}
    context = SimpleNamespace(process=a, tools={})
    install(context)
    receipt = context.tools["experience_recall"].execute({**search, "_allowed_roots": []})
    assert receipt["status"] == "requested"
    result = requested_materials(a, route["provider_id"])[0]["value"]["items"]
    assert [row["case_id"] for row in result] == [ref["case_id"]]
    assert _answer(b, route, search)["value"]["items"] == []
    opened = _answer(a, route, {"operation": "open", "case_id": ref["case_id"], "version": ref["version"]})["value"]
    assert opened["origin"]["authority"] == "historical_reference"
    assert opened["read_archived_source"] == {"operation": "source", **ref, "offset": 0}
    assert any(item["seq"] == ref["seq"] and item["source"] == ref["source"] for item in opened["sources"])
    args = {"operation": "source", **ref}
    assert "approved-original" in _answer(a, route, args)["value"]["text"]
    assert _answer(b, route, args)["status"] == "unavailable"
    assert _answer(a, route, {**args, "version": "outdated"})["code"] == "EXPERIENCE_VERSION_CHANGED"
    source_id = queue_request(a, args)["request_id"]
    search_ids = [
        queue_request(a, {**search, "query": query})["request_id"]
        for query in ("old topic", "second topic", "third topic", "new topic")
    ]
    rows = requested_materials(a, route["provider_id"])
    assert [row["request_id"] for row in rows[-3:]] == search_ids[-3:]
    assert "approved-original" in next(row["value"]["text"] for row in rows if row["request_id"] == source_id)
    a.active_task_id = "later-task"
    assert requested_materials(a, route["provider_id"]) == []


def test_remote_recall_is_limited_to_the_selected_page_and_route(projects):
    app, scopes, root = projects
    route = _provider("remote")
    ref = _case(app, root, scopes, reason="PRIVATE_NOMINATION_REASON")
    process = _process(get_storage(root / "A"))
    args = {"operation": "source", **ref}
    assert _answer(process, route, args)["code"] == "EXPERIENCE_MODEL_ACCESS_REQUIRED"
    _bind(app, scopes, "A", route, process, ref)
    identity = {key: ref[key] for key in ("case_id", "version")}
    search = {"operation": "search", "scope": "instance"}
    assert _answer(process, route, {**search, "query": "approved-original"})["value"]["items"] == [
        {**identity, "scope": "instance"},
    ]
    assert _answer(process, route, {**search, "query": "PRIVATE_NOMINATION_REASON"})["value"]["items"] == []
    opened = _answer(process, route, {"operation": "open", **identity})["value"]
    assert "PRIVATE_NOMINATION_REASON" not in json.dumps(opened)
    assert "approved-original" in opened["evidence"]["text"]
    assert opened["read_archived_source"] == {**args, "offset": 0}
    assert "approved-original" in _answer(process, route, opened["read_archived_source"])["value"]["text"]
    assert _answer(process, route, {**args, "offset": 1})["code"] == "EXPERIENCE_EGRESS_DENIED"
    call_as(app, scopes, "A", "correct", **identity, selection={key: ref[key] for key in ("seq", "source")},
            reason="The subsequent measurement superseded this observation.")
    assert _answer(process, route, args)["code"] == "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED"
    assert _answer(process, route, {"operation": "open", **identity})["code"] == "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED"
    assert _answer(process, route, {**search, "query": "approved-original"})["value"]["items"] == []
    configured = LLMConfigManager.load()
    configured["providers"][0]["model_id"] = "changed"
    LLMConfigManager.save(configured)
    assert _answer(process, route, args)["code"] == "EXPERIENCE_BINDING_PROVIDER_CHANGED"


def test_shared_model_read_rechecks_owner_grant_before_transport(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    draft = call_as(app, scopes, "A", "share.prepare", request_id="recall-shared",
                    case_id=case["case_id"], case_version=case["version"], title="PRIVATE_TITLE",
                    excerpt="Approved packaging comparison",
                    audience=[{"project": "B", "project_id": scopes["B"]["expected_project_id"], "access": "excerpt"}])
    ref = {key: draft[key] for key in ("pending_id", "version")}
    share = call_as(app, scopes, "A", "pending.resolve", **ref, action="accept")["share"]
    selected = {key: share[key] for key in ("share_id", "version")}
    process = _process(get_storage(root / "B"))
    process.runtime_preferences["effective_provider_id"] = route["provider_id"]
    _bind(app, scopes, "B", route, process, selected)
    read = {"operation": "open", **selected}
    miss = {"operation": "search", "scope": "abstract", "query": "museum intake schedule"}
    assert _answer(process, route, read)["code"] == "EXPERIENCE_EGRESS_DENIED"
    assert _answer(process, route, miss)["value"]["recent_approved"] == []
    grant = {**selected, **route, "purpose": "model_read", "target_project_id": scopes["B"]["expected_project_id"]}
    call_as(app, scopes, "A", "share.egress", **grant, allow=True)
    results = _answer(process, route, miss)["value"]
    assert results["items"] == []
    assert [{key: lead[key] for key in selected} for lead in results["recent_approved"]] == [selected]
    assert _answer(process, route, {**miss, "scope": "instance"})["value"]["recent_approved"] == []
    read_id = queue_request(process, read)["request_id"]
    for query in ("release verification", "stage validation", "artifact agreement"):
        queue_request(process, {**miss, "query": query})
    retained = next(row["value"] for row in requested_materials(process, route["provider_id"])
                    if row["request_id"] == read_id)
    assert {key: retained[key] for key in selected} == selected
    assert retained["excerpt"] == "Approved packaging comparison"
    provider = SimpleNamespace(provider_id=route["provider_id"], _base="http://127.0.0.1:1/v1", _model="fixture")
    runtime = ProviderRouteRuntime(process, None, provider, "", None, None)
    runtime.envelope = ContextSections("", {}, scope=process.active_task_id)
    projection = runtime.request_envelope(str(root / "B"))
    recall_message, = [message for message in projection.transient
                       if message["message_type"] == "host_experience_references"]
    assert 'call experience_recall with operation="open"' in recall_message["content"]
    assert "Approved packaging comparison" in json.dumps(projection.transient)
    assert "PRIVATE_TITLE" not in json.dumps(projection.transient)
    runtime.verify_recall_input(provider)
    call_as(app, scopes, "A", "share.egress", **grant, allow=False)
    with pytest.raises(ExperienceError) as error:
        runtime.verify_recall_input(provider)
    assert error.value.code == "EXPERIENCE_RECALL_CHANGED"
    replacement = runtime.request_envelope(str(root / "B"))
    assert "Approved packaging comparison" not in json.dumps(replacement.transient)
    denied = next(row for row in requested_materials(process, route["provider_id"])
                  if row["request_id"] == read_id)
    assert denied["code"] == "EXPERIENCE_EGRESS_DENIED" and "value" not in denied
    assert _answer(process, route, miss)["value"]["recent_approved"] == []


def test_open_offers_only_available_definition_leads_and_rechecks_transport(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    callsite = _publish_excerpt(app, scopes, route, case, "callsite", "assert tray.measure_current() == 4")
    header = "def measure_current(tray):"
    body = "return tray.displayed_value"
    definition = _publish_excerpt(app, scopes, route, case, "definition", f"{header} {body}")
    hidden = _publish_excerpt(app, scopes, route, case, "hidden", f"{header}\n    return tray.internal_value")
    _publish_excerpt(app, scopes, route, case, "call-only",
                     "def rehearse(tray):\n    return tray.measure_current()")
    target = scopes["B"]["expected_project_id"]
    call_as(app, scopes, "A", "share.egress", **hidden, **route, purpose="model_read",
            allow=False, target_project_id=target)
    process = _process(get_storage(root / "B"))
    process.runtime_preferences["effective_provider_id"] = route["provider_id"]
    _bind(app, scopes, "B", route, process, callsite)
    args = {"operation": "open", **callsite}
    assert "definition_leads" not in _answer(process, route, args)["value"]

    call_as(app, scopes, "B", "recall.configure", enabled=True)
    opened = _answer(process, route, args)["value"]
    lead = {"excerpt_preview": "def measure_current(…)", "open_arguments": {"operation": "open", **definition}}
    assert opened["definition_leads"] == [lead]
    assert body not in json.dumps(opened)
    assert hidden["share_id"] not in json.dumps(opened)

    provider = SimpleNamespace(provider_id=route["provider_id"], _base="http://127.0.0.1:1/v1", _model="fixture")
    runtime = ProviderRouteRuntime(process, None, provider, "", None, None)
    runtime.envelope = ContextSections("", {}, scope=process.active_task_id)
    runtime.request_envelope(root / "B")
    runtime.verify_recall_input(provider)
    call_as(app, scopes, "A", "share.egress", **definition, **route, purpose="model_read",
            allow=False, target_project_id=target)
    with pytest.raises(ExperienceError) as error:
        runtime.verify_recall_input(provider)
    assert error.value.code == "EXPERIENCE_RECALL_CHANGED"
    reread = _answer(process, route, args)["value"]
    assert reread["excerpt"] == opened["excerpt"] and "definition_leads" not in reread
    assert _answer(process, route, lead["open_arguments"])["code"] == "EXPERIENCE_EGRESS_DENIED"


def test_workspace_lookup_explains_the_separate_approved_history_scope(projects):
    app, scopes, root = projects
    route = _provider("remote")
    process = _process(get_storage(root / "B"))
    process.runtime_preferences["effective_provider_id"] = route["provider_id"]
    runtime = ProviderRouteRuntime(process, process.session, None, "", None, None)
    capability = {"available_tools": ["list_files", "experience_recall"]}
    runtime.envelope = ContextSections("", {"runtime.capability": capability}, scope=process.active_task_id)

    def scope_notes():
        return [item["content"] for item in runtime.request_envelope(root / "B").transient
                if item["message_type"] == "host_experience_scope"]

    process.session.append_tool_result("One local file", tool_name="list_files", tool_call_id="listing")
    assert scope_notes() == []
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    notes = scope_notes()
    assert len(notes) == 1 and "experience_recall" in notes[0]
    available = runtime.envelope.sections["runtime.capability"]["available_tools"]
    available.remove("experience_recall")
    assert scope_notes() == []
    available.append("experience_recall")
    process.session.messages.append({"role": "user", "content": "A new request"})
    assert scope_notes() == []
    process.session.append_tool_result("One local file", tool_name="list_files", tool_call_id="new-listing")
    queue_request(process, {"operation": "search", "query": "observed precedent"})
    assert scope_notes() == []


def test_enabled_discovery_searches_only_excerpts_authorized_for_this_route(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)

    def publish(name, excerpt):
        draft = call_as(app, scopes, "A", "share.prepare", request_id=name,
                        case_id=case["case_id"], case_version=case["version"], title=name, excerpt=excerpt,
                        audience=[{"project": "B", "project_id": scopes["B"]["expected_project_id"], "access": "excerpt"}])
        pending = {key: draft[key] for key in ("pending_id", "version")}
        share = call_as(app, scopes, "A", "pending.resolve", **pending, action="accept")["share"]
        return {key: share[key] for key in ("share_id", "version")}

    approved = publish("TITLE_MUST_STAY_LOCAL", "First feedback is visible in the approved comparison.")
    private = publish("Private", "First feedback PRIVATE_EXCERPT_MARKER")
    grant = {**approved, **route, "purpose": "model_read", "target_project_id": scopes["B"]["expected_project_id"]}
    call_as(app, scopes, "A", "share.egress", **grant, allow=True)
    b = _process(get_storage(root / "B"))
    b.runtime_preferences["effective_provider_id"] = route["provider_id"]
    search = {"operation": "search", "scope": "abstract", "query": "first feedback"}
    assert _answer(b, route, search)["code"] == "EXPERIENCE_MODEL_ACCESS_REQUIRED"
    enabled = call_as(app, scopes, "B", "recall.configure", enabled=True)
    assert call_as(app, scopes, "B", "recall.status") == enabled
    matches = _answer(b, route, search)["value"]["items"]
    assert [{key: item[key] for key in approved} for item in matches] == [approved]
    assert "TITLE_MUST_STAY_LOCAL" not in json.dumps(matches)
    missed = _answer(b, route, {"query": "different language wording", "scope": "abstract"})["value"]
    assert missed["items"] == [] and missed["recent_approved"] == matches
    assert _answer(b, route, {**search, "query": "TITLE_MUST_STAY_LOCAL"})["value"]["items"] == []
    assert _answer(b, route, {"operation": "open", **private})["code"] == "EXPERIENCE_EGRESS_DENIED"
    opened = _answer(b, route, {"operation": "open", **approved})
    assert opened["value"]["excerpt"].startswith("First feedback")
    use_ref = opened["value"]["use_source"]["recall_ref"]
    assert resolve_use_reference(b, use_ref) == {**approved, "view": "excerpt"}
    provider = SimpleNamespace(provider_id=route["provider_id"], _base="http://127.0.0.1:1/v1", _model="fixture")
    runtime = ProviderRouteRuntime(b, None, provider, "", None, None)
    runtime.envelope = ContextSections("", {}, scope=b.active_task_id)
    projected = runtime.request_envelope(str(root / "B"))
    assert "PRIVATE_EXCERPT_MARKER" not in json.dumps(projected.transient)
    runtime.verify_recall_input(provider)
    call_as(app, scopes, "A", "share.egress", **grant, allow=False)
    with pytest.raises(ExperienceError, match="authorization changed"):
        runtime.verify_recall_input(provider)
    with pytest.raises(ExperienceError) as denied:
        resolve_use_reference(b, use_ref)
    assert denied.value.code == "EXPERIENCE_EGRESS_DENIED"
    assert _answer(b, route, search)["value"]["items"] == []
    call_as(app, scopes, "B", "recall.configure", enabled=False, expected_version=enabled["version"])
    assert _answer(b, route, search)["code"] == "EXPERIENCE_MODEL_ACCESS_REQUIRED"

def test_remote_index_hit_requires_exact_reviewed_share_and_provider_authorization(projects):
    app, scopes, root = projects
    route = _provider("remote")
    owner = _process(get_storage(root / "A"))
    owner.parent_id = None
    owner.runtime_preferences["experience_trace_id"] = "indexed-observation"
    observation = "After the reed stopped vibrating, the flag stayed upright until the latch fell."
    excerpt = ("The team set up the fixture on the long bench and ran a standard rehearsal. "
               "Two operators handled setup across several shifts and recorded their observations. "
               "The fixture was mounted by the north wall.\n\n" + observation)
    with TraceJournal(root / "A", "indexed-observation", storage=owner.bound_storage) as journal:
        event = journal.append({
            "event": "tool_result", "tool_name": "read_file", "process_id": owner.process_id,
            "agent_task_id": owner.active_task_id,
        }, detail={"data": {"content": excerpt}})
    hints = normalize_index_hints([{
        "path": ["Signal validity", "Observed completion"],
        "aliases": ["Ground truth status", "ground truth status"],
        "relation": "Confirmation evidence can lag an automated indicator until the latch fell.",
    }, {"path": ["Private workshop measurement"]}])
    assert hints[0]["aliases"] == ["Ground truth status"]
    context = SimpleNamespace(process=owner, tools={}, on_stream_event=None)
    install(context)
    candidate = context.tools["experience_nominate"].execute({
        "first_seq": event["seq"], "reason": "Retain the observed lag.", "index_hints": hints,
    })
    pending = {key: candidate[key] for key in ("pending_id", "version")}
    preview = call_as(app, scopes, "A", "pending.open", **pending)
    assert preview["candidate"]["nomination"]["index_hints"] == hints
    case = call_as(app, scopes, "A", "pending.resolve", **pending, action="accept")["case"]
    opened = app.invoke("experience.open", {"project": "A", "case_id": case["case_id"]})
    assert opened["nomination"]["index_hints"] == hints

    def share_with(target, request_id, **extra):
        draft = call_as(app, scopes, "A", "share.prepare", request_id=request_id,
                        case_id=case["case_id"], case_version=case["version"], title="PRIVATE_TITLE",
                        excerpt=excerpt, audience=[{"project": target, "access": "excerpt",
                                                     "project_id": scopes[target]["expected_project_id"]}], **extra)
        ref = {key: draft[key] for key in ("pending_id", "version")}
        opened = call_as(app, scopes, "A", "pending.open", **ref)
        assert opened["candidate"].get("index_hints", []) == extra.get("index_hints", [])
        return ref

    def accept_share(target, ref):
        receipt = call_as(app, scopes, "A", "pending.resolve", **ref, action="accept")["share"]
        identity = {key: receipt[key] for key in ("share_id", "version")}
        grant = {**identity, **route, "purpose": "model_read",
                 "target_project_id": scopes[target]["expected_project_id"]}
        return identity, grant

    reviewed = share_with("B", "indexed", index_hints=hints)
    revised = call_as(app, scopes, "A", "pending.revise", **reviewed, patch={"index_hints": hints[:1]})
    assert_error("EXPERIENCE_VERSION_CHANGED", lambda: call_as(
        app, scopes, "A", "pending.resolve", **reviewed, action="accept"))
    selected, grant = accept_share("B", {key: revised[key] for key in reviewed})
    legacy, legacy_grant = accept_share("C", share_with("C", "legacy"))
    for project in ("B", "C", "D"):
        call_as(app, scopes, project, "recall.configure", enabled=True)
    b, c, d = (_process(get_storage(root / name)) for name in ("B", "C", "D"))
    b.runtime_preferences["effective_provider_id"] = route["provider_id"]
    search = {"operation": "search", "scope": "abstract", "query": "bulletin publication",
              "relation": "Ground truth status"}
    topical = {**search, "relation": "Does the visible badge certify a revision?", "topics": ["Signal validity"]}
    assert _answer(b, route, search)["value"]["recent_approved"] == []
    assert _answer(b, route, topical)["value"]["recent_approved"] == []
    call_as(app, scopes, "A", "share.egress", **grant, allow=True)
    call_as(app, scopes, "A", "share.egress", **legacy_grant, allow=True)
    matches = _answer(b, route, search)["value"]["items"]
    assert len(matches) == 1 and matches[0]["match_basis"] == ["index"]
    assert {key: matches[0][key] for key in selected} == selected
    preview_text = matches[0]["excerpt_preview"]
    assert observation in preview_text and preview_text in excerpt
    assert _answer(b, route, {**search, "relation": "signal validity"})["value"]["items"] == matches
    assert _answer(b, route, {**search, "relation": "Private workshop measurement"})["value"]["items"] == []
    assert _answer(d, route, search)["value"]["items"] == []
    miss = _answer(c, route, search)["value"]
    assert miss["items"] == []
    assert [{key: row[key] for key in legacy} for row in miss["recent_approved"]] == [legacy]
    assert _answer(c, route, {**search, "query": "latch", "relation": ""})["value"]["items"]
    assert _answer(c, route, topical)["value"]["items"] == []
    assert _answer(d, route, topical)["value"]["items"] == []
    topical_hits = _answer(b, route, topical)["value"]["items"]
    assert len(topical_hits) == 1
    lead = topical_hits[0]
    assert lead["match_basis"] == ["topic"] and lead["matched_topics"] == ["Signal validity"]
    assert lead["open_arguments"] == {"operation": "open", **selected}
    result = _answer(b, route, lead["open_arguments"])["value"]
    assert result["excerpt"] == excerpt and "index_hints" not in result and "PRIVATE_TITLE" not in json.dumps(result)
    provider = SimpleNamespace(provider_id=route["provider_id"], _base="http://127.0.0.1:1/v1", _model="fixture")
    runtime = ProviderRouteRuntime(b, None, provider, "", None, None)
    runtime.envelope = ContextSections("", {}, scope=b.active_task_id)
    delivered = json.dumps(runtime.request_envelope(str(root / "B")).transient)
    assert observation in delivered and "Private workshop measurement" not in delivered and "PRIVATE_TITLE" not in delivered
    assert hints[0]["relation"] not in delivered
    runtime.verify_recall_input(provider)
    call_as(app, scopes, "A", "share.egress", **grant, allow=False)
    with pytest.raises(ExperienceError) as blocked:
        runtime.verify_recall_input(provider)
    assert blocked.value.code == "EXPERIENCE_RECALL_CHANGED"
    assert _answer(b, route, search)["value"]["recent_approved"] == []
    assert _answer(b, route, topical)["value"]["items"] == []
    assert _answer(b, route, lead["open_arguments"])["code"] == "EXPERIENCE_EGRESS_DENIED"


def test_remote_contrasts_find_reviewed_sources_without_words_in_common(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    comparison = [
        (["label", "identity"], "The two sleeves had the same crest. Engraved codes found the two trays.",
         "PRIVATE_INDEX_OBSERVATION_1"),
        (["identity", "version"], "The same reel carried revised markings after the second wind.",
         "PRIVATE_INDEX_OBSERVATION_2"),
    ]
    refs = [
        _publish_excerpt(app, scopes, route, case, f"private-contrast-{i}", excerpt, hints=[{
            "path": ["Comparison conditions", "Contrast", "/".join(pair)],
            "relation": summary,
        }])
        for i, (pair, excerpt, summary) in enumerate(comparison)
    ]
    for i in range(6):
        _publish_excerpt(app, scopes, route, case, f"ordinary-{i}",
                         f"The membership schedule export included a roster and report number {i}.")
    b = _process(get_storage(root / "B"))
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    search = {"operation": "search", "scope": "abstract", "query": "membership schedule export"}
    plain = _answer(b, route, search)["value"]["items"]
    assert len(plain) == 6
    assert all(row["share_id"] not in [ref["share_id"] for ref in refs] for row in plain)

    search["contrasts"] = [{"given": given, "check": check} for (given, check), _, _ in comparison]
    matches = _answer(b, route, search)["value"]["items"]
    by_id = {row["share_id"]: row for row in matches[:2]}
    assert set(by_id) == {ref["share_id"] for ref in refs}
    assert matches[2:] == plain[:4]
    for ref, (pair, excerpt, summary) in zip(refs, comparison, strict=True):
        lead = by_id[ref["share_id"]]
        assert lead["match_basis"] == ["contrast"]
        assert lead["matched_contrasts"] == [{"given": pair[0], "check": pair[1]}]
        assert lead["excerpt_preview"] == excerpt
        assert summary not in json.dumps(lead)
        opened = _answer(b, route, lead["open_arguments"])["value"]
        assert opened["excerpt"] == excerpt
        assert "index_hints" not in opened and "private-contrast" not in json.dumps(opened)
    reversed_search = {"operation": "search", "scope": "abstract", "contrasts": [["identity", "label"]]}
    assert _answer(b, route, reversed_search)["value"]["items"] == []
    with pytest.raises(ExperienceError) as error:
        queue_request(b, {**search, "contrasts": [["identity", "identity"]]})
    assert error.value.code == "EXPERIENCE_INDEX_INVALID"

    call_as(app, scopes, "A", "share.egress", **refs[0], **route, purpose="model_read", allow=False,
            target_project_id=scopes["B"]["expected_project_id"])
    after = _answer(b, route, search)["value"]["items"]
    assert after[0]["share_id"] == refs[1]["share_id"]
    assert all(row["share_id"] != refs[0]["share_id"] for row in after)
    assert _answer(b, route, by_id[refs[0]["share_id"]]["open_arguments"])["code"] == "EXPERIENCE_EGRESS_DENIED"


def test_preview_keeps_a_matching_block_heading_and_complete_read_together():
    from backend.core.application.experience_recall import _excerpt_preview

    excerpt = (
        "def inspect_assembly(expected_mass):\n"
        "        zero_sensor()\n"
        "        # Check that the fixture has reached its initial operating state.\n"
        "        # Preserve the existing monitoring window and its timing configuration.\n"
        "        assert measure_mass(after=checkpoint) == expected_mass\n"
        "    def recover_fixture():\n"
        "        # Restoring the carriage returns its original position and equipment label.\n"
        "        restore_carriage(original_position)\n"
    )
    hints = [{"relation": "Restoring the carriage returns its original position and equipment label."}]
    preview = _excerpt_preview(excerpt, "assembly mass after checkpoint", "", hints)
    assert preview.splitlines() == [
        "def inspect_assembly(expected_mass):", "…",
        "assert measure_mass(after=checkpoint) == expected_mass",
    ]
    assert len(preview) <= 160


def test_preview_names_the_enclosing_block_for_a_match_in_its_body():
    from backend.core.application.experience_recall import _excerpt_preview

    excerpt = (
        "The gauge value is used throughout the following monitoring procedure.\n"
        "This introduction describes the location, access requirements, and opening protocol.\n\n"
        "Other arrangements for the crew are covered by a separate document.\n\n"
        "def sample():\n"
        "    # The operating procedure instructs the observer to leave the filter settled before the check.\n"
        "    # Keep the standby circuit ready for the next inspection of the instrument rack.\n"
        "    return gauge.value\n"
    )
    preview = _excerpt_preview(excerpt, "gauge value", "", [])
    assert preview == "def sample():\n…\nreturn gauge.value"
    assert len(preview) <= 160


def test_specific_match_outranks_broad_topic_and_substrings(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    specific = _publish_excerpt(app, scopes, route, case, "specific", "The gauge read zero on a fresh sheet.",
                                hints=[{"path": ["Local check", "margin clearance"]}])
    for index in range(7):
        _publish_excerpt(app, scopes, route, case, f"noise-{index}", "The copper cornerstone imprint changed.",
                         hints=[{"path": ["Signal validity", f"Label {index}"]}])
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    process = _process(get_storage(root / "B"))
    search = {"query": "print margin clearance one per sheet-fixture", "scope": "abstract"}
    for topics in ([], ["Signal validity"]):
        reply = _answer(process, route, {**search, "topics": topics})["value"]
        assert reply["items"][0]["share_id"] == specific["share_id"]
        assert len(reply["items"]) == (6 if topics else 1)
        assert not any("text" in row["match_basis"] for row in reply["items"][1:])


def test_review_blocked_shares_do_not_consume_remote_discovery_capacity(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    readable = _publish_excerpt(app, scopes, route, case, "readable", "Alternating cycles used an orange marker.")
    first_blocked = None
    for index in range(19):
        blocked = _publish_excerpt(app, scopes, route, case, f"pending-review-{index}",
                                   "Alternating cycles used a blue marker.", original=True)
        if first_blocked is None:
            first_blocked = blocked
    call_as(app, scopes, "A", "correct", case_id=case["case_id"], version=case["version"],
            selection={key: case[key] for key in ("seq", "source")}, reason="The retained page was corrected.")
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    process = _process(get_storage(root / "B"))
    result = _answer(process, route, {"query": "alternating cycles", "scope": "abstract"})["value"]
    assert [item["share_id"] for item in result["items"]] == [readable["share_id"]]
    assert "recent_approved" not in result
    assert _answer(process, route, {"operation": "open", **first_blocked})["code"] == "EXPERIENCE_EVIDENCE_REVIEW_REQUIRED"
