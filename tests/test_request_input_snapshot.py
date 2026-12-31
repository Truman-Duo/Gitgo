"""Request observations bind actual selected input, not later live files/state."""
from copy import deepcopy
from types import SimpleNamespace

from backend.core.loop.llm import LLMProvider
from backend.core.loop.provider_protocol import ProviderEventType, ProviderRequest, deterministic_hash
from backend.core.loop.request_input import request_input_detail
from backend.core.loop.provider_turn_runtime import ProviderTurnRuntime
from backend.core.loop.session import AgentSession


def messages():
    return [{"role":"system", "content":"Original project rules", "message_type":"compiled_system_prompt",
             "prompt_schema_version":11,
             "prompt_sections":[{"name":"Project rules", "provenance":"project:rules", "version":"old-version"}]},
            {"role":"user", "content":"Actual task"}]


def test_observation_freezes_declared_sources_and_keeps_unavailable_versions_unknown():
    source = messages()
    source.append({"role":"user", "content":"Current snapshot", "host_authority":True,
                   "message_type":"host_context_update", "context_snapshot":{"set":[["/rules", "original"]]}})
    request = ProviderRequest(messages=tuple(source))
    detail = request_input_detail(request, {"model":"one", "messages":source})
    source[0]["prompt_sections"][0]["version"] = "later-version"
    source[0]["content"] = "Later rules"
    assert detail["messages"][0]["content"] == "Original project rules"
    assert detail["input_provenance"]["sources"][0]["sections"][0]["version"] == "old-version"
    assert detail["input_provenance"]["sources"][1]["sections"] == []
    assert detail["input_provenance"]["server_confirmed"] is False


def test_stream_input_and_observation_are_unchanged_if_the_callers_live_messages_change():
    bodies = []
    class Transport:
        def stream_sse(self, url, body, headers, **kwargs):
            bodies.append(deepcopy(body))
            yield "message", {"choices":[{"index":0,"delta":{"content":"ok"}, "finish_reason":"stop"}]}
    source = messages()
    provider = LLMProvider("https://fixture.invalid/v1", "fixture-key", "model", transport=Transport())
    stream = provider.stream_events(source, before_request=lambda:10)
    notice = next(stream)
    assert notice.type == ProviderEventType.ROUTING_NOTICE
    source[0]["content"] = "Changed after request construction"
    source[0]["prompt_sections"][0]["version"] = "changed"
    list(stream)
    detail = notice.artifact["_trace_detail"]
    assert bodies[0]["messages"][0]["content"] == "Original project rules"
    assert detail["messages"][0]["content"] == "Original project rules"
    assert detail["input_provenance"]["wire_body_sha256"] == deterministic_hash(bodies[0])


def test_runtime_uses_actual_snapshot_without_reopening_current_context_or_exposing_detail_inline():
    process = SimpleNamespace(session=AgentSession(), active_task_id="task", process_id="a")
    details, events = [], []
    def emit(event, **kwargs):
        events.append(event)
        details.append(kwargs["detail"])
    def cannot_reconstruct():
        raise AssertionError("the actual request observation must not reconstruct current context")
    runtime = ProviderTurnRuntime(process, process.session, None, emit=emit, frontend_emit=None,
        route_changed=lambda artifact:None, route=lambda:"route", envelope=cannot_reconstruct, compact=None)
    runtime.request_observation = {"event":"provider_request_started"}
    detail = request_input_detail(ProviderRequest(messages=tuple(messages())), {"input":"exact body"})
    runtime.route_notice({"event":"provider_request_started", "_trace_detail":detail})
    assert details == [detail]
    assert "_trace_detail" not in events[0] and "messages" not in events[0]


def _failed_stream_turn(*, finish=False, revoke=False, retry=False, malformed=False):
    from backend.core.loop.models import AgentProcess, RingLevel
    from backend.core.loop.provider_transport import ProviderHttpError
    from backend.core.storage.models import ExperienceError
    bodies, events, checks = [], [], []
    class Transport:
        def stream_sse(self, url, body, headers, **kwargs):
            bodies.append(deepcopy(body))
            raise ProviderHttpError(503 if retry and len(bodies) == 1 else 400, "private response", {})
        def post_json(self, url, body, headers, **kwargs):
            bodies.append(deepcopy(body))
            if malformed:
                return {"choices": [], "content": "private response"}
            if finish:
                return {"choices": [{"message": {"content": "recovered"}, "finish_reason": "stop"}]}
            raise ProviderHttpError(400, "private response", {})

    client = LLMProvider("https://fixture.invalid/v1", "fixture-key", "model", transport=Transport())
    client.provider_id = "isolated"
    session = AgentSession()
    session.append_user("Review this checkout")
    process = AgentProcess("p", "supervisor", RingLevel.RING_0, session=session, active_task_id="t")
    def verify(provider):
        checks.append(provider.provider_id)
        if revoke and len(checks) > 2:
            raise ExperienceError("EXPERIENCE_RECALL_CHANGED", "Revoked during fallback")
    runtime = ProviderTurnRuntime(process, session, client,
        emit=lambda event, **kw: events.append((event, kw.get("detail"))), frontend_emit=None,
        route_changed=lambda _: None, route=lambda: client.route_key, envelope=lambda: "", compact=None,
        verify_recall_input=verify)
    assert runtime.run([], "disabled", "openai_chat").retry
    boundary = runtime.run([], "disabled", "openai_chat")
    return boundary, events, bodies, checks


def test_sync_recovery_observes_every_actual_attempt_and_exact_frozen_body():
    boundary, events, bodies, checks = _failed_stream_turn()
    assert boundary.result["status"] == "failed"
    assert [bool(b.get("stream")) for b in bodies] == [True, True, False]
    starts = [(event, detail) for event, detail in events if event["event"] == "provider_request_started"]
    assert len(starts) == len(bodies) == len(checks)
    assert not [e for e, _ in events if e["event"] == "provider_request_parameters"]
    for (event, detail), body in zip(starts, bodies):
        assert event["model"] == "model" and event["provider_id"] == "isolated"
        assert event["request_parameters"]["stream"] == bool(body.get("stream"))
        assert detail["input_provenance"]["wire_body_sha256"] == deterministic_hash(body)
        assert not event["request_parameters"]["server_confirmed"]
    failures = [e for e, _ in events if e["event"] == "provider_request_failed"]
    assert [e["http_status"] for e in failures] == [400, 400, 400]
    assert all("private response" not in str(e) and "fixture-key" not in str(e) for e in failures)


def test_sync_recovery_malformed_body_emits_a_terminal_failure_without_response_text():
    boundary, events, bodies, checks = _failed_stream_turn(malformed=True)
    assert boundary.result["status"] == "failed"
    failures = [e for e, _ in events if e["event"] == "provider_request_failed"]
    assert len(failures) == len(bodies) == len(checks) == 3
    assert failures[-1]["stream"] is False
    assert "private response" not in str(failures)


def test_sync_recovery_verifies_permission_again_and_never_records_an_unsent_dispatch():
    boundary, events, bodies, checks = _failed_stream_turn(revoke=True)
    assert boundary.result["error"]["code"] == "EXPERIENCE_RECALL_CHANGED"
    assert len(bodies) == 2 and checks == ["isolated"] * 3
    assert len([e for e, _ in events if e["event"] == "provider_request_started"]) == 2


def test_internal_stream_retry_and_successful_sync_recovery_have_distinct_receipts():
    boundary, events, bodies, checks = _failed_stream_turn(finish=True, retry=True)
    assert boundary.result is None and not boundary.retry
    assert len(bodies) == len(checks) == 4
    assert [e["event"] for e, _ in events if e["event"].startswith(("provider_request_", "provider_response_"))] == [
        "provider_request_started", "provider_request_failed",
        "provider_request_started", "provider_request_failed",
        "provider_request_started", "provider_request_failed",
        "provider_request_started", "provider_response_completed",
    ]
