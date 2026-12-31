"""Transient memory estimates and source-bound quotations across context epochs."""
import json
from types import SimpleNamespace

import pytest

from backend.core.loop.context_window import ContextWindow
from backend.core.loop.manager import SessionStore
from backend.core.loop.provider_adapters import AnthropicMessagesAdapter, OpenAIChatAdapter, OpenAIResponsesAdapter
from backend.core.loop.provider_context import ContextSections
from backend.core.loop.provider_protocol import ProviderRequest
from backend.core.loop.provider_route_runtime import ProviderRouteRuntime
from backend.core.loop.provider_turn_runtime import _to_provider_tool_calls
from backend.core.loop.session import AgentSession
from backend.core.loop.turn_preparation import TurnPreparation
from backend.core.storage import close_owned_storage, get_storage
from backend.core.storage.models import ExperienceError
from tests.test_experience_recall import _answer, _case, _process, _provider, _publish_excerpt
from tests.test_experience_transfers import call_as, projects


TOKEN = "FIRST_PASS_ONLY_APPROVED_EXCERPT"
SECOND = "DISTINCT_SHARED_INSPECTION"
CONCLUSION = "We measured the new value independently."
COMMON = "return result[0]"


def _prepare(projects):
    app, scopes, root = projects
    route = _provider("remote")
    case = _case(app, root, scopes)
    ref = _publish_excerpt(app, scopes, route, case, "first", TOKEN + " " + "p" * 1600 + "\n" + COMMON)
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    p = _process(get_storage(root / "B"))
    pid = route["provider_id"]
    p.runtime_preferences["effective_provider_id"] = pid
    assert _answer(p, route, {"operation": "open", **ref})["status"] == "available"
    client = SimpleNamespace(provider_id=pid, _base="http://127.0.0.1:1/v1", _model="fixture")
    runtime = ProviderRouteRuntime(p, p.session, client, "", None, None)
    runtime.envelope = ContextSections("", {"runtime.probe": "same"}, scope=p.active_task_id)

    def wire():
        env = runtime.request_envelope(root / "B")
        result = p.session.to_provider_messages(dynamic_envelope=env, provider_route="probe")
        runtime.verify_recall_input(client)
        return result

    def revoke():
        call_as(app, scopes, "A", "share.egress", **ref, **route, purpose="model_read",
                target_project_id=scopes["B"]["expected_project_id"], allow=False)

    return p, runtime, wire, revoke


def test_transient_input_measured_before_first_window_check_and_replaced(projects):
    p, runtime, wire, revoke = _prepare(projects)
    s = p.session
    s.to_provider_messages(dynamic_envelope=runtime.envelope, provider_route="probe")
    baseline = s.estimate_tokens()
    window = ContextWindow(1536)
    p.runtime_preferences["auto_compact"] = True
    prep = TurnPreparation(p, s, SimpleNamespace(context_window=1536), lambda: window,
                           SimpleNamespace(harness=None), None, None, lambda _: None)
    assert window.check(s)["action"] == "none"
    check = prep._window_boundary().window
    assert check["action"] in ("soft_warn", "prune")
    transient = sum(len(m["content"]) for m in wire() if m.get("message_type") == "host_experience_references")
    assert transient > 1600 and check["tokens"] == s.estimate_tokens()
    assert abs(s.estimate_tokens() - baseline - transient // 4) <= 1
    assert {r["name"]: r["estimated_tokens"] for r in s.context_breakdown()["sections"]}[
        "Transient context"] == transient // 4
    assert TOKEN in str(wire()) and check["tokens"] == s.estimate_tokens()
    assert TOKEN not in str(s.messages) + str(s.provider_context_cache)
    revoke()
    with pytest.raises(ExperienceError) as error:
        runtime.verify_recall_input(runtime.provider)
    assert error.value.code == "EXPERIENCE_RECALL_CHANGED"
    assert TOKEN not in str(wire()) and s.estimate_tokens() < check["tokens"]
    p.active_task_id = "another"
    assert prep._window_boundary().window["tokens"] == baseline
    assert TOKEN not in str(wire()) and s.transient_context_characters == 0


def _answer_with_quote(p, wire):
    s = p.session
    for i in range(4):
        s.append_user("What is the next step?")
        s.append_assistant("Look at input " + str(i))
    assert TOKEN in str(wire())
    s.append_assistant(CONCLUSION + " I quoted " + TOKEN + " above.")
    assert TOKEN in next(m for m in wire() if CONCLUSION in m["content"])["content"]


def _recovered_wire(workspace, process_id, withdrawn):
    """Called by a fresh Python interpreter. Only the project's durable state is inherited."""
    from backend.core.loop.manager import AgentProcessManager
    from backend.core.loop.recovery import restore_incomplete_processes
    from backend.core.loop.task_maintenance import guard, state_for
    from tests.test_task_maintenance import surface
    manager = AgentProcessManager()
    manager.storage = get_storage(workspace)
    manager.session_store = SessionStore(workspace, storage=manager.storage, migrate_legacy=False)
    try:
        restore_incomplete_processes(manager.session_store, manager, workspace, include_process_ids=[process_id])
        process = manager.get(process_id)
        assert process and TOKEN in str(process.session.messages)
        # Recovery requires the current tooling to acknowledge the restored
        # generation. Refresh both arms, without re-declaring the dependency.
        mounted = surface((manager, process, manager.session_store, workspace))
        mounted.synchronize()
        client = SimpleNamespace(provider_id="recall-model", _base="http://127.0.0.1:1/v1", _model="fixture")
        route = ProviderRouteRuntime(process, process.session, client, "", None, None)
        route.envelope = ContextSections("", {"runtime.probe": "same"}, scope=process.active_task_id)
        envelope = route.request_envelope(workspace)
        wire = process.session.to_provider_messages(dynamic_envelope=envelope, provider_route="probe")
        route.verify_recall_input(client)
        assert CONCLUSION in str(wire)
        if withdrawn:
            assert TOKEN not in str(wire)
            assert guard(process)[0] == "TASK_MAINTENANCE_REQUIRED"
            trigger, = state_for(process)["maintenance_items"].values()
            assert trigger["source"].startswith("experience:")
        else:
            assert TOKEN in str(wire) and not state_for(process)["maintenance_items"]
            assert guard(process) is None
    finally:
        close_owned_storage()


@pytest.mark.parametrize("withdrawn", [False, True])
def test_compacted_task_recovers_grants_and_dependency_in_fresh_process(projects, withdrawn):
    import subprocess
    import sys
    from pathlib import Path
    from tests.test_experience_task_maintenance import _runtime, _declare
    app, scopes, root = projects
    route = _provider("remote")
    ref = _publish_excerpt(app, scopes, route, _case(app, root, scopes), "cold", TOKEN)
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    runtime = _runtime(root, "B", route)
    _, process, store, workspace = runtime
    read = _answer(process, route, {"operation": "open", **ref})
    _declare(runtime, read)
    client = SimpleNamespace(provider_id=route["provider_id"], _base="http://127.0.0.1:1/v1", _model="fixture")
    turn = ProviderRouteRuntime(process, process.session, client, "", None, None)
    turn.envelope = ContextSections("", {"runtime.probe": "same"}, scope=process.active_task_id)
    def wire():
        return process.session.to_provider_messages(dynamic_envelope=turn.request_envelope(workspace),
                                                     provider_route="probe")
    _answer_with_quote(process, wire)
    assert ContextWindow(8192).compact(process.session, SimpleNamespace(chat=lambda *a, **k: "Earlier work"))
    store.save_process_checkpoint(process)
    close_owned_storage()
    if withdrawn:
        call_as(app, scopes, "A", "share.egress", **ref, **route, purpose="model_read",
                target_project_id=scopes["B"]["expected_project_id"], allow=False)
        close_owned_storage()
    check = ("import sys;sys.path.insert(0,'.');from tests.test_experience_context import _recovered_wire;"
             "_recovered_wire(sys.argv[1], sys.argv[2], sys.argv[3]=='True')")
    result = subprocess.run([sys.executable, "-B", "-X", "utf8", "-c", check, str(workspace),
                             process.process_id, str(withdrawn)], cwd=Path(__file__).resolve().parents[1],
                            capture_output=True, encoding="utf-8", errors="replace", timeout=45)
    assert result.returncode == 0, result.stderr


def test_quote_does_not_reach_other_summarizer_even_with_live_grant(projects):
    p, _, wire, revoke = _prepare(projects)
    _answer_with_quote(p, wire)
    s = p.session
    for i in range(3):
        s.append_user(str(i))
    summaries = []

    def summarize(messages, **_):
        summaries.append(str(messages))
        return CONCLUSION

    assert ContextWindow(8192).compact(s, SimpleNamespace(chat=summarize))
    assert len(summaries) == 1 and TOKEN not in summaries[0] and CONCLUSION in summaries[0]
    assert TOKEN in str(s.epoch_archive) and TOKEN not in str(s.messages)
    assert TOKEN in str(wire())
    revoke()
    assert TOKEN not in str(wire()) and CONCLUSION in str(wire())


@pytest.mark.parametrize("mode", ["summary", "forced", "boundary"])
def test_revoke_quote_and_preserve_local_conclusion_after_compaction(projects, mode):
    p, _, wire, revoke = _prepare(projects)
    _answer_with_quote(p, wire)
    s = p.session
    revoke()
    assert TOKEN not in str(wire()) and CONCLUSION in str(wire())
    assert TOKEN in str(s.messages)
    if mode == "summary":
        for i in range(3):
            s.append_user(str(i))
        prompts = []

        def summarize(messages, **_):
            prompts.append(str(messages))
            return TOKEN if TOKEN in prompts[0] else CONCLUSION

        assert ContextWindow(8192).compact(s, SimpleNamespace(chat=summarize))
        assert len(prompts) == 1 and TOKEN not in prompts[0]
    elif mode == "forced":
        assert ContextWindow(8192).force_compact(s, reason="user decision")
    else:
        result = s.messages[-1]["content"]
        s.append_user("unrelated" * 600)
        assert s.compact_completed_task_boundary(checkpoint={"response": result}, token_threshold=1024)
    p.active_task_id = "later"
    assert TOKEN not in str(wire()) and CONCLUSION in str(wire())
    assert TOKEN in str(s.epoch_archive)


def test_checkpoint_after_compaction_rechecks_each_quote_and_native_continuation(projects):
    app, scopes, root = projects
    p, runtime, wire, revoke = _prepare(projects)
    route = {"provider_id": runtime.provider.provider_id}
    from backend.core.llm_config import LLMConfigManager
    route["provider_revision"] = LLMConfigManager.revision(LLMConfigManager.load()["providers"][0])
    second = _publish_excerpt(app, scopes, route, _case(app, root, scopes), "second", SECOND)
    assert _answer(p, route, {"operation": "open", **second})["status"] == "available"
    s = p.session
    s.bind_provider_route("probe")
    _answer_with_quote(p, wire)
    s.append_assistant_provider(
        f"First {TOKEN}, second {SECOND}. {CONCLUSION}",
        tool_calls=[{"id": "real-id", "type": "function", "function": {
            "name": "inspect", "arguments": json.dumps({"arg": TOKEN})}}],
        continuation_state={"reasoning_content": TOKEN})
    s.append_tool_result("Independent result", tool_name="inspect", tool_call_id="real-id")
    assert ContextWindow(8192).compact(s, SimpleNamespace(chat=lambda *a, **k: "Previous check"))
    assert "real-id" in str(wire())
    SessionStore(root / "B", storage=p.bound_storage).save_checkpoint(p.process_id, s)
    close_owned_storage()
    revoke()
    p.bound_storage = get_storage(root / "B")
    state = SessionStore(root / "B", storage=p.bound_storage).load_session_state(p.process_id)
    p.session = runtime.session = AgentSession.from_durable_state(state)
    assert p.session.transient_context_characters == 0
    assert TOKEN in str(p.session.messages) and "real-id" in str(p.session.provider_state)
    after = wire()
    assert TOKEN not in str(after) and "real-id" not in str(after)
    assert any(SECOND in m["content"] and CONCLUSION in m["content"] for m in after)
    assert SECOND not in str(p.session.provider_history())
    p.active_task_id = "later"
    assert SECOND not in str(wire()) and CONCLUSION in str(wire())
    assert _answer(p, route, {"operation": "open", **second})["status"] == "available"
    fresh = wire()
    assert SECOND in str(fresh) and all(SECOND not in m["content"] for m in fresh if m["role"] == "assistant")


def test_actual_wire_preserves_unrelated_native_transaction_across_revoke(projects):
    p, _, wire, revoke = _prepare(projects)
    s = p.session
    s.bind_provider_route("probe")
    s.append_user("Use the two tools.")
    assert TOKEN in str(wire())
    normal = "def choose():\n    " + COMMON + " + 1"
    calls = _to_provider_tool_calls([
        {"name": "write_file", "id": "first-transaction", "args": {"content": TOKEN}},
        {"name": "edit_file", "id": "second-transaction", "args": {"content": normal}},
    ])
    s.append_assistant_provider(
        "Inspection " + CONCLUSION, tool_calls=calls, continuation_state={
            "reasoning_content": "Inspect first " + TOKEN + " and decide.",
            "response_output_items": [
                {"type": "function_call", "call_id": c["id"], **c["function"]} for c in calls],
            "anthropic_content_blocks": [
                {"type": "tool_use", "id": c["id"], "name": c["function"]["name"],
                 "input": json.loads(c["function"]["arguments"])} for c in calls],
        })
    for c in calls:
        s.append_tool_result("Receipt for " + c["id"], tool_name=c["function"]["name"], tool_call_id=c["id"])
    before = wire()
    assert TOKEN in next(m for m in before if m["role"] == "assistant")["provider_state"]["reasoning_content"]
    revoke()
    after = wire()
    public = next(m for m in after if m["role"] == "assistant")
    assert TOKEN not in str(after)
    assert "Inspect first" in public["provider_state"]["reasoning_content"]
    assert public["provider_state"]["tool_calls"] == [calls[1]]
    assert TOKEN in str(s.provider_state) and "first-transaction" in str(s.messages)
    for adapter in (OpenAIChatAdapter(), OpenAIResponsesAdapter(), AnthropicMessagesAdapter()):
        body = adapter.build_body(ProviderRequest(messages=tuple(after)), "fixture")
        assert "first-transaction" not in str(body) and TOKEN not in str(body)
        assert COMMON in str(body) and "Receipt for second-transaction" in str(body)


def test_large_transient_alone_does_not_compact_completed_dialogue(projects):
    p, _, wire, _ = _prepare(projects)
    s = p.session
    s.append_user("Conversation stays short.")
    wire()
    assert s.estimate_tokens() > 1024
    assert not s.compact_completed_task_boundary(checkpoint={}, token_threshold=1024)
    assert s.transient_context_characters == 0
    assert s.context_epoch == 0
