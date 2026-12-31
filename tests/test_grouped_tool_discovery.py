"""Real local pipeline/discovery sequences; no paid model/API experiment."""
from copy import deepcopy
import json

import pytest

from backend.core.loop.agent_tool import AgentTool, ApprovalMode
from backend.core.loop.execution_contract import data_broker
from backend.core.loop.executor import _build_internal_tools
from backend.core.loop.provider_route_runtime import ProviderRouteRuntime
from backend.core.loop.provider_context import decode_records
from backend.core.loop.tool_context import required_tool_context, tool_definition
from backend.core.loop.tool_discovery import INITIAL_CONTRACT_CHARS, INITIAL_CATALOG_CHARS, discover, encode
from backend.core.loop.tool_surface import _select_authorized_tools
from tests.test_mechanism_interactions import runtime


def test_compact_question_contract_is_not_crowded_out_by_file_interfaces(runtime):
    from backend.core.loop.tool_discovery import project_catalog
    _, process, _, _, _, batch, _ = runtime
    internal = _build_internal_tools(process, {}, str(batch.workspace_path))
    live = {name: tool_definition(internal[name]) for name in ('capability_status', 'request_user_decision')}
    for name in ('read_file', 'list_files', 'search_text'):
        live[name] = {'name': name, 'description': 'File interface details. ' * 60,
            'parameters': {'type': 'object', 'properties': {'path': {'type': 'string'}}, 'required': ['path']}}
    view = project_catalog(live)
    assert view['runtime.tool_contracts']['request_user_decision'] == live['request_user_decision']
    assert 'detail_state' not in view['runtime.tool_contracts']['request_user_decision']
    assert len(encode(view['runtime.tool_contracts'])) <= INITIAL_CONTRACT_CHARS
    assert len(encode(view)) <= INITIAL_CATALOG_CHARS


def test_live_completion_contract_needs_no_discovery_round_before_delivery(runtime):
    from backend.core.loop.tool_discovery import project_catalog
    from tests.test_alignment_semantics import process, pending_reply
    _, _, _, _, _, batch, _ = runtime
    p = process(batch.workspace_path)
    from backend.core.loop.tools import ToolRegistry
    p.task_kind = 'answer'
    p.tool_registry = ToolRegistry(['capability_status', 'request_user_decision'])
    pending_reply(p, 'Only summarize the current rules.')
    internal = _build_internal_tools(p, {}, str(batch.workspace_path))
    active = _select_authorized_tools(p, internal, issue_protocol_scopes=False)[0]
    live = {name: tool_definition(internal[name]) for name in (
        'capability_status', 'request_user_decision')}
    live['complete_task'] = tool_definition(active['complete_task'])
    view = project_catalog(live)
    assert view['runtime.tool_contracts']['complete_task'] == live['complete_task']
    assert 'detail_state' not in view['runtime.tool_contracts']['complete_task']
    assert len(encode(view['runtime.tool_contracts'])) <= INITIAL_CONTRACT_CHARS


def test_first_answer_turn_distinguishes_business_choices_from_tool_restrictions(tmp_path_factory):
    from backend.core.loop.capabilities import CapabilityProfiles
    from backend.core.loop.prompt_compiler import PromptCompiler
    from backend.core.loop.tools import ToolRegistry
    from tests.test_alignment_semantics import process as supervisor

    process = supervisor(tmp_path_factory)
    process.task_kind = 'answer'
    process.tool_registry = ToolRegistry(CapabilityProfiles.pre_contract_tools())
    internal = _build_internal_tools(process, {}, str(tmp_path_factory))
    active, _ = _select_authorized_tools(process, internal, issue_protocol_scopes=False)
    assert 'task_mechanism' in active
    route = ProviderRouteRuntime(process, process.session, None, 'fixture', None, lambda: None)
    route.prepare_envelope([tool.to_openai_function() for tool in active.values()], {
        'tool_behaviors': {name: tool_definition(tool)['runtime_behavior'] for name, tool in active.items()}})
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    first = decode_records(wire)
    assert "business_questions" not in first["runtime.capability"]
    assert "example" not in first["runtime.capability"]["task_rules"]
    question = first['runtime.tool_contracts']['request_user_decision']
    assert 'detail_state' not in question
    proposal = 'task_mechanism(operation=propose_execution_policy)'
    assert proposal in question['description'] and 'Answers change no permissions' in question['description']
    assert proposal in first['runtime.phase_guidance']
    _, sections = PromptCompiler.compile(process=process, tools=active, workspace_path=str(tmp_path_factory))
    collaboration = next(s.content for s in sections if s.name == 'User collaboration protocol')
    assert proposal in collaboration and 'exact public argument values' in collaboration
    assert 'narrower coverage' in collaboration and 'unresolved business choice' in collaboration


def test_complete_rule_proposal_reaches_the_user_on_the_first_call(runtime):
    from backend.core.loop.task_execution_policy import projection
    from backend.core.loop.tool_discovery import project_catalog
    from backend.core.loop.tools import ToolRegistry

    _, process, effects, unit, _, batch, _ = runtime
    process.actor_kind = "supervisor"
    process.task_kind = "answer"
    process.tool_registry = ToolRegistry(["unit", "task_mechanism", "capability_status"])
    active = _build_internal_tools(process, {"unit": unit}, str(batch.workspace_path))
    tools = {name: active[name] for name in ("task_mechanism", "capability_status")}
    tools["unit"] = unit
    batch.get_tools = lambda: tools
    view = project_catalog({name: tool_definition(tool) for name, tool in tools.items()})
    process.session.provider_context_cache = {"snapshot": view}
    contract = view["runtime.tool_contracts"]["task_mechanism"]
    assert contract["detail_state"] == "on_demand"
    assert contract["runtime_behavior"]["immediate_operations"] == ["propose_execution_policy"]
    assert "optional_parameters" not in contract
    assert contract["parameters"]["properties"]["execution_policy"] == {"type": "object"}
    assert set(contract["parameters"]["properties"]) == {"operation", "execution_policy"}
    assert "disposition" not in encode(contract)
    assert "disposition" in tool_definition(tools["task_mechanism"])["parameters"]["properties"]
    assert '"action":"ask"' in contract["description"] and "alone" in contract["description"]
    assert "Never covers all access paths" in contract["description"]
    assert len(encode(view)) <= INITIAL_CATALOG_CHARS
    args = {"operation": "propose_execution_policy", "execution_policy": {
        "rules": [{"tool": "unit", "action": "ask", "arguments": {"value": "one"}}]}}
    call = {"name": "task_mechanism", "id": "proposal", "args": args}
    assert not required_tool_context(process, [call], tools)
    for operation in ("status", "extend_execution", "suspend"):
        other = {**call, "args": {"operation": operation}}
        assert required_tool_context(process, [other], tools)
    malformed = {**call, "args": {**args, "execution_policy": {
        **args["execution_policy"], "description": "ask for this read"}}}
    invalid = batch.execute_live_batch([malformed])
    assert invalid.results[0].is_error and not process.pending_decision
    assert "TASK_EXECUTION_POLICY_INVALID" in invalid.results[0].formatted
    assert "Omit description" in invalid.results[0].formatted
    assert "Unexpected fields in execution_policy: description" in invalid.results[0].formatted
    assert not projection(process) and not effects
    premature = batch.execute_live_batch([{"name": "unit", "id": "before", "args": {"value": "one"}}])
    assert "execution_policy_proposal_needs_correction" in premature.results[0].formatted
    assert premature.results[0].diagnostics["execution_state"] == "not_started"
    assert not effects and not process.pending_decision
    outcome = batch.execute_live_batch([call])
    assert not outcome.results[0].is_error
    assert process.pending_decision["kind"] == "execution_policy"
    assert process.pending_decision["display_context"]["parameters"]["rules"] == args["execution_policy"]["rules"]
    assert not effects and not process.approval_grants and not projection(process)


@pytest.mark.parametrize("operation", [None, "proposal", "status", "extend_execution", "suspend"])
def test_misplaced_policy_cannot_be_ignored_or_discarded_by_discovery(runtime, operation):
    from backend.core.loop.task_execution_policy import needs_policy_repair, projection
    from backend.core.loop.tool_discovery import project_catalog
    from backend.core.loop.tools import ToolRegistry

    _, process, effects, unit, _, batch, _ = runtime
    process.actor_kind = "supervisor"
    process.task_kind = "answer"
    process.tool_registry = ToolRegistry(["unit", "task_mechanism"])
    active = _build_internal_tools(process, {"unit": unit}, str(batch.workspace_path))
    tools = {"task_mechanism": active["task_mechanism"], "unit": unit}
    batch.get_tools = lambda: tools
    process.session.provider_context_cache = {"snapshot": project_catalog(
        {name: tool_definition(tool) for name, tool in tools.items()})}
    args = {"execution_policy": {"rules": [{"tool": "unit", "action": "ask"}]}}
    if operation is not None:
        args["operation"] = operation
    bad = {"id": "wrong", "name": "task_mechanism", "args": args}
    assert not required_tool_context(process, [bad], tools)
    result = batch.execute_live_batch([bad]).results[0]
    assert result.is_error and not process.pending_decision and not projection(process)
    assert "TOOL_NOT_IN_REGISTRY" not in result.formatted
    if operation in ("status", "extend_execution", "suspend"):
        assert "operation=propose_execution_policy" in result.formatted
    assert needs_policy_repair(process)
    work = {"id": "read", "name": "unit", "args": {"value": "one"}}
    held = batch.execute_live_batch([work]).results[0]
    assert held.is_error and "execution_policy_proposal_needs_correction" in held.formatted
    assert not effects and not process.pending_decision and not process.approval_grants


def test_rule_scope_is_visible_in_active_answer_turns_but_not_advertised_to_workers(runtime):
    from backend.core.loop.tools import ToolRegistry

    _, process, _, _, _, batch, _ = runtime
    process.task_kind = "answer"
    process.tool_registry = ToolRegistry(["task_mechanism", "capability_status"])
    for actor in ("worker", "supervisor"):
        process.actor_kind = actor
        tools = _build_internal_tools(process, {}, str(batch.workspace_path))
        active = {name: tools[name] for name in ("task_mechanism", "capability_status")}
        route = ProviderRouteRuntime(process, process.session, None, "fixture", None, lambda: None)
        route.prepare_envelope([tool.to_openai_function() for tool in active.values()], {
            "tool_behaviors": {name: tool_definition(tool)["runtime_behavior"] for name, tool in active.items()}})
        wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route="fixture")
        values = decode_records(wire)
        capability = values["runtime.capability"]
        assert capability["surface_phase"] == "active_execution"
        entry = values["runtime.tool_contracts"]["task_mechanism"]
        operations = entry["parameters"]["properties"]["operation"]["enum"]
        if actor == "worker":
            assert "task_rules" not in capability
            assert "propose_execution_policy" not in operations
            assert "execution_policy" not in entry["parameters"]["properties"]
            assert "immediate_operations" not in entry["runtime_behavior"]
        else:
            assert "propose_execution_policy" in operations
            scope = capability["task_rules"]
            assert scope["current"] == "no task rules set"
            assert "Cannot guarantee every access path" in scope["scope"]
            assert "换工具或换路径" in scope["scope"] and "不提案、不访问" in scope["scope"]
            assert "不试读" in scope["change"]
            assert "task_mechanism(operation=propose_execution_policy)" in scope["change"]
            assert "runtime.task_execution_policy" not in values


def test_rule_example_survives_a_full_catalog_without_mounting_any_tool(runtime, monkeypatch):
    from backend.core.loop import tool_discovery
    from backend.core.loop.tools import ToolRegistry

    _, process, effects, _, _, batch, _ = runtime
    process.task_kind = "answer"
    process.actor_kind = "supervisor"
    process.tool_registry = ToolRegistry(["task_mechanism", "capability_status"])
    tools = _build_internal_tools(process, {}, str(batch.workspace_path))
    active = {name: tools[name] for name in ("task_mechanism", "capability_status")}
    batch.get_tools = lambda: active
    route = ProviderRouteRuntime(process, process.session, None, "fixture", None, lambda: None)
    limit = len(encode({"capability_status": tool_definition(active["capability_status"])}))
    monkeypatch.setattr(tool_discovery, "INITIAL_CONTRACT_CHARS", limit)
    route.prepare_envelope([tool.to_openai_function() for tool in active.values()], {
        "tool_behaviors": {name: tool_definition(tool)["runtime_behavior"] for name, tool in active.items()}})
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route="fixture")
    values = decode_records(wire)
    assert set(values["runtime.tool_contracts"]) == {"capability_status"}
    view = values["runtime.capability"]
    assert set(view["available_tools"]) == set(active)
    assert '"action":"ask"' in view["task_rules"]["example"]
    assert "in your reply" in view["business_questions"]
    missing = batch.execute_live_batch([{"id": "unavailable", "name": "request_user_decision",
        "args": {"question": "May I open this file?"}}])
    failure = missing.results[0]
    assert failure.is_error and "TOOL_NOT_FOUND" in failure.formatted
    assert "distinguish_choice_from_rule" in failure.formatted
    assert "propose_execution_policy" in failure.formatted
    assert not process.pending_decision and not process.approval_grants and not effects
    assert "request_user_decision" not in active


def test_rejected_policy_names_only_bounded_field_names_not_their_values():
    from backend.core.loop.task_execution_policy import proposal_correction

    correction = proposal_correction("TASK_EXECUTION_POLICY_INVALID", {
        "rules": [], "disposition": "private value", "unsafe\nkey": True, "x" * 128: True})
    assert "Unexpected fields in execution_policy: disposition." in correction
    assert "private value" not in correction and "unsafe" not in correction and "x" * 128 not in correction
    assert "ask before narrowing" in correction
    assert proposal_correction("UNKNOWN", {"bad": True}) is None


def test_workspace_tools_can_use_their_first_call(runtime):
    from backend.core.loop.tool_discovery import project_catalog
    from backend.core.tools.catalog import build_workspace_tools
    from tests.test_alignment_semantics import process as supervisor_process

    _, _, _, _, _, batch, _ = runtime
    process = supervisor_process(batch.workspace_path)
    available = build_workspace_tools(batch.workspace_path)
    internal = _build_internal_tools(process, {}, str(batch.workspace_path))
    tools = {name: internal[name] for name in ('capability_status', 'request_user_decision')}
    tools.update({name: available[name] for name in ('read_file', 'list_files', 'search_text', 'run_test')})
    route = ProviderRouteRuntime(process, process.session, None, 'fixture', None, lambda: None)
    route.prepare_envelope([tool.to_openai_function() for tool in tools.values()], {
        'tool_behaviors': {name: tool_definition(tool)['runtime_behavior'] for name, tool in tools.items()}})
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    catalog = decode_records(wire)['runtime.tool_contracts']
    assert catalog == project_catalog({name: tool_definition(tool) for name, tool in tools.items()})['runtime.tool_contracts']
    for name in ('read_file', 'list_files', 'search_text', 'run_test'):
        assert catalog[name]['runtime_behavior']['immediate_interface']
        assert catalog[name].get('detail_state') is None
        assert not required_tool_context(process, [{'name': name, 'args': {}}], tools)
    assert 'ranges' in catalog['read_file']['parameters']['properties']
    preview = catalog['read_file']['description']
    assert '{"path":"file.txt"}' in preview and 'Omit ranges' in preview
    for name in ('wait_agents', 'list_agents', 'read_child_artifact', 'decision_evidence'):
        assert internal[name].immediate_interface
        assert not required_tool_context(process, [{'name': name, 'args': {}}], internal)


def test_project_experience_shapes_reach_the_provider_in_the_initial_catalog(runtime):
    from backend.core.loop.capabilities import CapabilityProfiles
    from backend.core.loop.tools import ToolRegistry
    from backend.core.tools.catalog import build_workspace_tools
    from tests.test_alignment_semantics import process as supervisor_process

    _, _, _, _, _, batch, store = runtime
    process = supervisor_process(batch.workspace_path)
    process.task_kind = 'answer'
    process.runtime_storage = store._storage
    process.runtime_preferences['experience_trace_id'] = 'project-nomination'
    process.tool_registry = ToolRegistry(list(CapabilityProfiles.get('supervisor.control').tool_names))
    available = build_workspace_tools(batch.workspace_path)
    internal = _build_internal_tools(process, available, str(batch.workspace_path))
    tools, _ = _select_authorized_tools(process, {**available, **internal}, issue_protocol_scopes=False)
    route = ProviderRouteRuntime(process, process.session, None, 'fixture', None, lambda: None)
    route.prepare_envelope([tool.to_openai_function() for tool in tools.values()], {
        'tool_behaviors': {name: tool_definition(tool)['runtime_behavior'] for name, tool in tools.items()}})
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    sections = decode_records(wire)
    catalog = sections['runtime.tool_contracts']
    nomination = catalog['experience_nominate']
    properties = nomination['parameters']['properties']
    assert set(properties) == {'operation', 'query', 'source_ref', 'reason', 'first_seq', 'last_seq', 'use', 'share', 'index_hints'}
    assert properties['operation']['enum'] == ['propose', 'skip', 'sources', 'search', 'use', 'share']
    assert properties['share']['required'] == ['case_id', 'version', 'title', 'excerpt']
    assert properties['share']['properties']['excerpt_sources']['items']['required'] == ['seq', 'source']
    assert 'audience' not in properties['share']['properties']
    guidance = sections['runtime.experience_nomination']
    assert 'share + share object' in guidance and 'use + reason + use object' in guidance
    assert 'outcome=idea and kind=judgment' in guidance
    assert '240 characters' in guidance
    assert properties['source_ref']['required'] == ['trace_id', 'seq']
    assert properties['use']['required'] == ['question', 'outcome', 'sources', 'claims']
    assert set(properties['index_hints']['items']['properties']) == {'path', 'aliases', 'relation'}
    assert 'observed relation in terms another project could use' in nomination['description']
    assert 'detail_state' not in nomination
    assert not required_tool_context(process, [{'name': 'experience_nominate', 'args': {'operation': 'sources'}}], tools)
    recall = catalog['experience_recall']
    recall_properties = recall['parameters']['properties']
    assert recall_properties['operation']['enum'] == ['search', 'open', 'source']
    assert {'case_id', 'share_id', 'version', 'relation'} <= recall_properties.keys()
    assert 'optional topics for the decision or unknown condition' in recall['description']
    assert recall_properties['query']['maxLength'] == 240
    assert recall_properties['relation']['maxLength'] == 240
    assert recall_properties['topics']['maxItems'] == 2
    contrasts = recall_properties['contrasts']
    assert contrasts['maxItems'] == 2 and contrasts['items']['required'] == ['given', 'check']
    for aspect in ('given', 'check'):
        assert contrasts['items']['properties'][aspect]['type'] == 'string'
    from backend.core.storage.experience_index import CONTRAST_ASPECTS
    assert all(aspect in sections['runtime.experience_index_topics'] for aspect in CONTRAST_ASPECTS)
    topics = recall_properties['topics']['items']['enum']
    assert all(topic in sections['runtime.experience_index_topics'] for topic in topics)
    assert 'Signal validity' in topics
    assert 'detail_state' not in recall
    assert not required_tool_context(process, [{'name': 'experience_recall', 'args': {'operation': 'search'}}], tools)
    assert {'capability_status', 'request_user_decision', 'read_file'} <= catalog.keys()
    assert len(encode(catalog)) <= INITIAL_CONTRACT_CHARS
    assert len(encode({key: sections[key] for key in ('runtime.tool_contracts', 'runtime.tool_groups')})) <= INITIAL_CATALOG_CHARS


def discovery_surface(runtime, count=35):
    _, process, effects, unit, _, batch, _ = runtime
    tools = {'unit': unit}
    for index in range(count):
        name = f'extension_{index:03d}'
        tools[name] = AgentTool(name, 'Inspect extension evidence.\n' + 'Unrelated full manual. ' * 140,
            {'type': 'object', 'properties': {'value': {'type': 'string'}}},
            lambda args: {}, execution_contract=data_broker('test.discovery'))
        process.tool_registry.add_scoped(name)
    process.tool_registry.add_scoped('capability_status')
    internal = _build_internal_tools(process, tools, str(batch.workspace_path))
    catalog = {**tools, **internal}
    batch.get_tools = lambda: _select_authorized_tools(process, catalog, issue_protocol_scopes=False)[0]
    active = batch.get_tools()
    route = ProviderRouteRuntime(process, process.session, None, 'fixture', None, lambda: None)
    route.prepare_envelope([tool.to_openai_function() for tool in active.values()], {
        'tool_behaviors': {name: tool_definition(tool)['runtime_behavior'] for name, tool in active.items()}})
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    return process, effects, unit, batch, active, route, wire


def execute(batch, name, args, call_id):
    call = {'name': name, 'args': args, 'id': call_id}
    batch.session.append_assistant('', tool_calls=[call])
    result = batch.execute_live_batch([call])
    return result, batch.session.messages[-1]


def test_skip_reason_is_retained_for_this_task_without_a_pending_case(runtime):
    from backend.core.loop import mechanisms
    from backend.core.loop.outcome import OutcomeStatus
    from backend.core.loop.protocol_tools.experience import capture_assessment
    from backend.core.loop.runtime_outcomes import _make_result
    from backend.core.loop.trace import TraceJournal

    _, process, _, _, _, batch, store = runtime
    storage = store._storage
    trace_id = 'skip-decision'
    process.runtime_preferences['experience_trace_id'] = trace_id
    process.tool_registry.add_scoped('experience_nominate')
    notifications = []
    internal = _build_internal_tools(process, {}, str(batch.workspace_path), on_stream_event=notifications.append)
    batch.get_tools = lambda: {'experience_nominate': internal['experience_nominate']}
    with TraceJournal(batch.workspace_path, trace_id, storage=storage) as trace:
        recorded = trace.append({'event': 'tool_result', 'tool_name': 'read_file',
            'process_id': process.process_id, 'task_id': process.active_task_id}, detail={})
    _, denied = execute(batch, 'experience_nominate', {'operation': 'skip', 'reason': '  '}, 'empty')
    assert denied['is_error']
    assert capture_assessment(process) == {'status': 'unassessed'}

    mechanisms.activate(process, 'manual', 0, store)
    reason = 'The checklist repeats the steps already documented in the runbook.'
    result, skipped = execute(batch, 'experience_nominate',
        {'operation': 'skip', 'reason': reason, 'first_seq': recorded['seq']}, 'skip')
    assert result.result is None and not skipped['is_error']
    proposal = {'operation': 'propose', 'reason': 'A new observation', 'first_seq': recorded['seq']}
    assert mechanisms.admit(process, internal['experience_nominate'], proposal, 'proposal', 0)
    outcome = _make_result(process, process.session, 'Handoff delivered.', outcome_status=OutcomeStatus.COMPLETED)
    decision = outcome['metadata']['experience_capture']
    assert outcome['status'] == 'completed'
    assert decision == {'status': 'skipped', 'reason': reason, 'receipt_id': skipped['receipt']['receipt_id'],
                         'source': {'trace_id': trace_id, 'first_seq': recorded['seq'], 'last_seq': recorded['seq']}}
    assert not notifications and storage.list_experience_pending(storage.paths.project_id, 'run') == []
    store.save_process_checkpoint(process)
    assert store.load_process_state(process.process_id)['task']['outcome']['metadata']['experience_capture'] == decision

    process.active_task_id = 'next-task'
    assert capture_assessment(process) == {'status': 'unassessed'}


def test_initial_grouped_catalog_is_bounded_and_every_dynamic_tool_is_discoverable(runtime):
    process, _, _, _, active, _, wire = discovery_surface(runtime, 75)
    current = decode_records(wire)
    assert len(encode(current['runtime.tool_contracts'])) <= INITIAL_CONTRACT_CHARS
    assert len(encode({key: current[key] for key in ('runtime.tool_contracts', 'runtime.tool_groups')})) <= INITIAL_CATALOG_CHARS
    assert set(current['runtime.tool_contracts']) == {'capability_status'}
    assert current['runtime.tool_groups']['other']['count'] == 76
    assert 'Unrelated full manual' not in json.dumps(wire)
    cursor, discovered = '', []
    original_grants = deepcopy(process.approval_grants)
    while True:
        result = active['capability_status'].execute({'operation': 'catalog', 'cursor': cursor, 'limit': 7})
        assert len(result['items']) <= 7 and not result['authority_granted']
        discovered += [row['name'] for row in result['items']]
        cursor = result['next_cursor']
        if not cursor:
            break
    assert sorted(discovered) == sorted(active) and len(discovered) == len(set(discovered))
    assert process.approval_grants == original_grants and process.capability_lease is None


def test_describe_then_execute_uses_exact_contract_once_and_original_effect_pipeline(runtime):
    process, effects, unit, batch, active, route, wire = discovery_surface(runtime)
    sent = deepcopy(wire)
    result, message = execute(batch, 'capability_status', {'operation': 'describe', 'name': 'unit'}, 'inspect')
    assert not result.retry and not effects and not message['is_error']
    assert message['host_authority'] and message['context_purpose'] == 'tool_contract'
    assert message['data']['definition'] == tool_definition(unit)
    assert 'Fixture effect' in message['content']
    invocation = {'name': 'unit', 'id': 'run', 'args': {'value': 'one real effect'}}
    assert not required_tool_context(process, [invocation], active)
    result, message = execute(batch, 'unit', invocation['args'], 'run')
    assert not result.retry and not message['is_error'] and effects == ['one real effect']
    assert not process.approval_grants and sent == wire
    # Original call/output IDs and transactions remain paired after discovery.
    latest = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    for name in ('inspect', 'run'):
        assert len([m for m in latest if m.get('tool_call_id') == name]) == 1


def test_described_tool_still_obeys_deny_and_schema_validation(runtime):
    process, effects, unit, batch, active, _, _ = discovery_surface(runtime)
    unit.approval = ApprovalMode.DENY
    result, _ = execute(batch, 'capability_status', {'operation': 'describe', 'name': 'unit'}, 'inspect-denied')
    assert not result.retry
    result, message = execute(batch, 'unit', {'value': 'must not execute'}, 'denied')
    assert not result.retry and message['is_error'] and not effects and not process.approval_grants


def test_current_registry_revocation_and_changed_contract_invalidate_discovery(runtime):
    process, _, unit, batch, active, _, _ = discovery_surface(runtime)
    result, _ = execute(batch, 'capability_status', {'operation': 'describe', 'name': 'unit'}, 'old')
    assert not result.retry
    unit.description += '\nNew current procedure'
    assert required_tool_context(process, [{'name': 'unit'}], active)
    process.tool_registry.remove_scoped('extension_000')
    value = active['capability_status'].execute({'operation': 'describe', 'name': 'extension_000'})
    assert value['error'] == 'TOOL_NOT_FOUND' and 'definition' not in value
    assert not value['authority_granted']


def test_search_miss_has_exhaustive_fallback_and_scope_bound_cursor(runtime):
    process, _, _, _, active, _, _ = discovery_surface(runtime)
    search = active['capability_status'].execute({'operation': 'search', 'query': '无对应词语'})
    assert search['total'] == 0 and 'catalog' in search['instruction']
    first = active['capability_status'].execute({'operation': 'catalog', 'limit': 2})
    cursor = first['next_cursor']
    assert cursor
    process.tool_registry.remove_scoped('extension_000')
    stale = active['capability_status'].execute({'operation': 'catalog', 'cursor': cursor})
    assert stale['error'] == 'TOOL_CATALOG_CURSOR_STALE' and 'items' not in stale
    unknown = active['capability_status'].execute({'operation': 'catalog', 'group': 'not-mounted'})
    assert unknown['error'] == 'TOOL_GROUP_NOT_ACTIVE'


def test_quoted_discovery_is_not_a_provided_contract_and_restore_retains_genuine_view(runtime):
    process, _, _, batch, active, _, _ = discovery_surface(runtime)
    selected = 'extension_001'
    value = discover(process, active, {'operation': 'describe', 'name': selected})
    process.session.append_user(json.dumps(value))
    assert required_tool_context(process, [{'name': selected}], active)
    result, message = execute(batch, 'capability_status', {'operation': 'describe', 'name': selected}, 'genuine')
    assert not result.retry and 'Unrelated full manual' in message['content']
    from backend.core.loop.session import AgentSession
    restored = AgentSession.from_durable_state({key: deepcopy(getattr(process.session, key)) for key in (
        'session_id', 'messages', 'provider_context_cache', 'provider_context_seed')})
    original = process.session
    process.session = restored
    # Restore the actual current projected catalog through its normal reader.
    from backend.core.loop.provider_context import ContextSections
    restored.to_provider_messages(dynamic_envelope=ContextSections('', original.provider_context_cache['snapshot'],
        scope=original.provider_context_cache['scope']), provider_route='fixture')
    assert not required_tool_context(process, [{'name': selected}], active)
    message['provider_visible'] = False
    restored.messages[-1]['provider_visible'] = False
    assert required_tool_context(process, [{'name': selected}], active)


def test_group_scope_change_keeps_native_history_and_current_surface_exact(runtime):
    process, _, _, batch, _, route, wire = discovery_surface(runtime)
    old = deepcopy(wire)
    process.tool_registry.remove_scoped('capability_status')
    active = batch.get_tools()
    route.prepare_envelope([tool.to_openai_function() for tool in active.values()])
    current = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    decoded = decode_records(current)
    assert 'runtime.tool_groups' not in decoded
    assert set(decoded['runtime.tool_contracts']) == set(active)
    assert wire == old


def test_spilled_long_contract_is_not_marked_as_fully_provided(runtime):
    process, effects, _, batch, active, _, _ = discovery_surface(runtime)
    selected = 'extension_001'
    active[selected].description += '\n' + 'Long exact contract text. ' * 12000
    result, message = execute(batch, 'capability_status', {'operation': 'describe', 'name': selected}, 'large')
    assert not result.retry and not message['is_error'] and not effects
    assert '[TOOL_RESULT_SPILL]' in message['content']
    assert message.get('context_purpose') != 'tool_contract'
    assert required_tool_context(process, [{'name': selected}], active)
    # The existing unexecuted-intent path supplies exact details before effects.
    result, message = execute(batch, selected, {}, 'refine')
    assert result.retry and message['data']['executed'] is False
    assert message['data']['definition'] == tool_definition(active[selected])


def test_oversized_custom_discovery_contract_retains_a_discoverable_compatibility_surface(runtime):
    process, _, _, _, active, route, _ = discovery_surface(runtime)
    active['capability_status'].description += '\n' + 'Custom discovery instructions. ' * 500
    route.prepare_envelope([tool.to_openai_function() for tool in active.values()])
    wire = process.session.to_provider_messages(dynamic_envelope=route.envelope, provider_route='fixture')
    current = decode_records(wire)
    assert 'runtime.tool_groups' not in current
    assert set(current['runtime.tool_contracts']) == set(active)
    assert current['runtime.tool_contracts']['capability_status']['detail_state'] == 'on_demand'

@pytest.mark.parametrize(("bad", "code", "hint"), [
    ({"exceptions": [{"arguments": {"path": "do not echo"}}]},
     "TASK_EXECUTION_POLICY_INVALID", "exceptions"),
    ({"allow_only": ["ordinary.txt"]}, "TASK_EXECUTION_POLICY_UNKNOWN_TOOL", "allow_only"),
    ({"allow_only": ["dir/ordinary.txt"]}, "TASK_EXECUTION_POLICY_INVALID_ALLOWLIST", "allow_only"),
    ({"rules": [{"tool": "unit", "action": "allow"}]}, "TASK_EXECUTION_POLICY_INVALID_RULE", "allow"),
])
def test_rule_correction_distinguishes_an_unchanged_target_from_a_tool_allowlist(runtime, bad, code, hint):
    from backend.core.loop.task_execution_policy import projection
    from backend.core.loop.tools import ToolRegistry

    _, process, effects, unit, _, batch, _ = runtime
    process.actor_kind = "supervisor"
    process.task_kind = "answer"
    process.tool_registry = ToolRegistry(["unit", "task_mechanism"])
    internal = _build_internal_tools(process, {"unit": unit}, str(batch.workspace_path))
    batch.get_tools = lambda: {"unit": unit, "task_mechanism": internal["task_mechanism"]}

    def proposal(key, policy):
        return {"name": "task_mechanism", "id": key, "args": {
            "operation": "propose_execution_policy", "execution_policy": policy}}

    invalid = batch.execute_live_batch([proposal("invalid", bad)]).results[0]
    assert invalid.is_error and code in invalid.formatted
    assert hint in invalid.formatted and "照常" in invalid.formatted
    assert "do not echo" not in invalid.formatted
    assert not process.pending_decision and not projection(process) and not process.approval_grants
    rules = [{"tool": "unit", "action": "ask", "arguments": {"value": "selected"}}]
    valid = batch.execute_live_batch([proposal("corrected", {"rules": rules})]).results[0]
    assert not valid.is_error and not effects and not process.approval_grants
    preview = process.pending_decision["display_context"]["parameters"]
    assert preview["allow_only"] is None and preview["rules"] == rules


def test_workspace_computation_is_discoverable_before_and_after_admission(runtime):
    _, process, _, _, _, batch, _ = runtime
    tools = _build_internal_tools(process, {}, str(batch.workspace_path))
    bench, compute = (tools[k] for k in ('workbench', 'workbench_compute'))
    observe = {bench.name: bench}
    query = {'operation': 'search', 'query': 'Python breakpoint'}
    before = discover(process, observe, query)
    assert before['authority_granted'] is False
    assert [item['name'] for item in before['items']] == ['workbench']
    overview = before['items'][0]['description']
    assert 'workbench_compute' in overview and 'breakpoint' in overview
    assert 'development.workspace' in overview
    unavailable = discover(process, observe, {'operation': 'describe', 'name': compute.name})
    assert 'definition' not in unavailable
    execute = {**observe, compute.name: compute}
    after = discover(process, execute, {'operation': 'catalog', 'group': 'execution'})
    assert {item['name'] for item in after['items']} == {'workbench', 'workbench_compute'}
    detail = discover(process, execute, {'operation': 'describe', 'name': compute.name})
    assert 'debug_python' in str(detail['definition'])
    assert compute.approval == ApprovalMode.ASK and compute.approval_per_invocation
    assert not process.approval_grants and not detail['authority_granted']
