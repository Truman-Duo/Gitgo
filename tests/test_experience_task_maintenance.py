"""Explicit task dependencies, current permissions and independent maintenance retries."""
from copy import deepcopy
import sqlite3
from threading import RLock
from types import SimpleNamespace

import pytest

from backend.core.application.experience_recall import queue_request, requests_for_task
from backend.core.loop.manager import AgentProcessManager, SessionStore
from backend.core.loop.mechanism_catalog import maintenance_schema
from backend.core.loop.models import RingLevel
from backend.core.loop.task_contract import preview_contract, validate_contract_proposal
from backend.core.loop.task_maintenance import guard, inspect, state_for, synchronize
from backend.core.loop.tools import ToolRegistry
from backend.core.native_host import NativeHost
from backend.core.storage import get_storage
from backend.core.storage.models import StorageBlocked, StorageCommitUnknown, StorageCorruptionDetected
from tests import test_experience_recall as recall
from tests.test_experience_transfers import call_as, projects
from tests.test_task_maintenance import publish, raw, surface


def _runtime(root, name, route):
    workspace = root / name
    manager = AgentProcessManager()
    manager.storage = get_storage(workspace)
    store = SessionStore(str(workspace), storage=manager.storage, migrate_legacy=False)
    manager.session_store = store
    process = manager.fork(None, "supervisor", ToolRegistry(["unit", "other"]), 30, RingLevel.RING_0,
                           workspace_path=str(workspace), task_id="dependency-task", actor_kind="supervisor",
                           capability_profile_id="supervisor.control")
    process.runtime_preferences["effective_provider_id"] = route["provider_id"]
    process.session.append_user("Review the feature.")
    return manager, process, store, workspace


def _declare(runtime, receipt):
    _, process, _, workspace = runtime
    dep = {"kind": "experience", "id": receipt["request_id"], "affected_tools": ["unit"]}
    proposal = raw(process, dependencies=[dep])
    preview_contract(process, validate_contract_proposal(proposal, str(workspace)))
    assert not state_for(process)
    publish(runtime, proposal)
    mounted = surface(runtime)
    mounted.synchronize()
    assert guard(process) is None
    return mounted, dep


def _assert_pending_review(runtime, mounted, dep):
    _, process, _, _ = runtime
    # The source changed between supplying the prompt and receiving an answer.
    assert guard(process)[0] == "TASK_MAINTENANCE_REQUIRED"
    assert guard(process, "unit", inherited=True)[0] == "TASK_MAINTENANCE_REQUIRED"
    assert guard(process, "other", inherited=True) is None
    mounted.synchronize()
    current = state_for(process)
    assert current["phase"] == "needs_review"
    (trigger,) = current["maintenance_items"].values()
    assert trigger["source"] == "experience:" + dep["id"]
    assert trigger["source_revision"].startswith("unavailable:")
    assert guard(process, "unit")[0] == "TASK_MAINTENANCE_REQUIRED"
    assert guard(process, "other") is None
    assert not synchronize(process, mounted.tools) and state_for(process) == current
    # A plan cannot be rubber-stamped while the chosen material is unavailable.
    update = raw(process, revision=1, maintenance_revision=current["revision"])
    update["maintenance"]["resolve_maintenance"] = [trigger["id"]]
    retain = deepcopy(update)
    retain["maintenance"].pop("plan")
    retain["maintenance"]["plan_review"] = {"action": "retain", "reason": "No change"}
    with pytest.raises(ValueError, match="unavailable"):
        publish(runtime, retain)
    assert state_for(process) == current
    update["maintenance"]["plan"]["summary"] = "Use the new local checks independently."
    publish(runtime, update)
    mounted.synchronize()
    assert guard(process) is None
    assert "experience_reads" not in state_for(process)
    assert not any(key.startswith("experience:") for key in state_for(process)["dependency_versions"])


@pytest.mark.parametrize("change", ["correct", "revoke", "egress"])
def test_declared_share_survives_eviction_then_revalidates_before_delivery(projects, change):
    app, scopes, root = projects
    route = recall._provider("remote")
    case = recall._case(app, root, scopes)
    material = recall._publish_excerpt(app, scopes, route, case, "access", "approved-original", original=True)
    call_as(app, scopes, "B", "recall.configure", enabled=True)
    runtime = _runtime(root, "B", route)
    _, process, store, _ = runtime
    read = recall._answer(process, route, {"operation": "open", **material})
    assert read["value"]["excerpt"] == "approved-original"
    mounted, dep = _declare(runtime, read)
    assert "experience_reads" not in inspect(process)["state"]
    checkpoint = store.load_process_state(process.process_id)["runtime_state"]["context_snapshot"]["task_maintenance"]
    assert checkpoint["experience_reads"][dep["id"]]["reference"] == material
    assert "approved-original" not in str(checkpoint)
    for i in range(5):
        queue_request(process, {"operation": "open", "share_id": "share_" + str(i) * 64, "version": "missing"})
    assert not any(item["request_id"] == dep["id"] for item in requests_for_task(process))
    assert not synchronize(process, mounted.tools)
    if change == "correct":
        call_as(app, scopes, "A", "correct", case_id=case["case_id"], version=case["version"],
                selection={"seq": case["seq"], "source": case["source"]}, reason="private owner correction")
    elif change == "revoke":
        call_as(app, scopes, "A", "share.revoke", **material)
    else:
        call_as(app, scopes, "A", "share.egress", **material, **route, purpose="model_read", allow=False,
                target_project_id=scopes["B"]["expected_project_id"])
    _assert_pending_review(runtime, mounted, dep)
    view = str(inspect(process))
    assert all(text not in view for text in ("private owner correction", "approved-original", material["share_id"]))


def test_only_declared_source_in_current_task_affects_plan(projects):
    app, scopes, root = projects
    route = recall._provider("local")
    case = recall._case(app, root, scopes)
    runtime = _runtime(root, "A", route)
    _, process, _, _ = runtime
    schema = maintenance_schema()["properties"]["plan"]["properties"]["dependencies"]["items"]
    assert "experience" in schema["properties"]["kind"]["enum"]
    search = recall._answer(process, route, {"operation": "search", "query": "contrast"})
    for invalid in (search["request_id"], case["case_id"]):
        with pytest.raises(ValueError, match="request_id"):
            publish(runtime, raw(process, dependencies=[{"kind": "experience", "id": invalid}]))
    directory = recall._answer(process, route, {"operation": "open", "case_id": case["case_id"], "version": case["version"]})
    assert directory["value"]["read_archived_source"]
    with pytest.raises(ValueError, match="source page"):
        publish(runtime, raw(process, dependencies=[{"kind": "experience", "id": directory["request_id"]}]))
    read = recall._answer(process, route, {"operation": "source", **case})
    process.active_task_id = "another-task"
    with pytest.raises(ValueError, match="request_id"):
        publish(runtime, raw(process, dependencies=[{"kind": "experience", "id": read["request_id"]}]))
    process.active_task_id = "dependency-task"
    mounted, dep = _declare(runtime, read)
    call_as(app, scopes, "A", "correct", case_id=case["case_id"], version=case["version"],
            selection={"seq": case["seq"], "source": case["source"]}, reason="now obsolete")
    _assert_pending_review(runtime, mounted, dep)


def test_open_without_declaration_has_no_plan_effect(projects):
    app, scopes, root = projects
    route = recall._provider("local")
    case = recall._case(app, root, scopes)
    runtime = _runtime(root, "A", route)
    _, process, _, _ = runtime
    read = recall._answer(process, route, {"operation": "source", **case})
    assert read["status"] == "available"
    publish(runtime, raw(process))
    mounted = surface(runtime)
    mounted.synchronize()
    call_as(app, scopes, "A", "correct", case_id=case["case_id"], version=case["version"],
            selection={"seq": case["seq"], "source": case["source"]}, reason="now obsolete")
    assert not synchronize(process, mounted.tools)
    assert not state_for(process)["maintenance_items"] and guard(process) is None


def test_indirect_correction_only_invalidates_the_declared_evidence(projects):
    from tests import test_experience_use as use

    app, scopes, root = projects
    route = recall._provider("local")
    case = recall._case(app, root, scopes)
    location = {"seq": case["seq"], "source": case["source"]}
    upstream = use._publish(app, scopes, "A", "B", "earlier-trial", case, originals=[location])
    seq = use._tool_result(root, "B", "new-observation")
    use_draft = use._select(app, scopes, "B", "new-observation", {**upstream, "original": location})
    evidence = [use_draft["candidate"]["sources"][0]["id"]]
    saved = use._save(app, scopes, "B", use_draft, seq, [
        use._claim("dependent", evidence=evidence),
        {**use._claim("idea"), "inspiration": evidence},
        use._claim("measured", observation={"seq": seq, "source": 2, "conditions": "B's test"}),
    ])["case"]
    local = _runtime(root, "B", route)
    local_read = recall._answer(local[1], route, {"operation": "open", **use._case(saved)})
    assert local_read["value"]["use"]["outcome"] == "adapted"
    local_mounted, local_dep = _declare(local, local_read)
    runtime = _runtime(root, "C", route)
    _, process, _, _ = runtime
    selected = []
    for claim, tool in (("dependent", "unit"), ("idea", "other"), ("measured", "other")):
        ref = use._publish(app, scopes, "B", "C", claim, saved, claim_ids=[claim])
        receipt = recall._answer(process, route, {"operation": "open", **ref})
        assert receipt["value"]["claims"][0]["id"] == claim
        selected.append({"kind": "experience", "id": receipt["request_id"], "affected_tools": [tool]})
    publish(runtime, raw(process, dependencies=selected))
    mounted = surface(runtime)
    mounted.synchronize()
    call_as(app, scopes, "A", "correct", **use._case(case), selection=location, reason="private correction")
    _assert_pending_review(local, local_mounted, local_dep)
    mounted.synchronize()
    (trigger,) = state_for(process)["maintenance_items"].values()
    assert trigger["source"] == "experience:" + selected[0]["id"]
    assert guard(process, "unit")[0] == "TASK_MAINTENANCE_REQUIRED"
    assert guard(process, "other") is None
    assert upstream["share_id"] not in str(inspect(process))


def test_file_version_rechecked_after_compaction_and_checkpoint_restore(projects):
    from backend.core.loop.context_window import ContextWindow
    from backend.core.loop.recovery import restore_incomplete_processes
    from tests.test_experience_files import _file

    app, scopes, root = projects
    route = recall._provider("local")
    runtime = _runtime(root, "B", route)
    _, process, store, workspace = runtime
    folder = root / "external"
    index = _file(folder, "MEMORY.md", "[Reference](topic.md)")
    topic = _file(folder, "topic.md", "Unselected detail")
    call_as(app, scopes, "B", "domains.register", domain_id="registered", root=str(folder), expected_revision=None)
    files = recall._answer(process, route, {"operation": "search", "scope": "files"})["value"]["items"]
    read = recall._answer(process, route, files[0]["open_arguments"])
    assert read["value"]["path"] == "MEMORY.md" and read["value"]["topic_leads"]
    mounted, dep = _declare(runtime, read)
    topic.write_text("New independent detail", encoding="utf-8")
    assert not synchronize(process, mounted.tools)
    assert ContextWindow(128000).force_compact(process.session, reason="fixture")
    store.save_process_checkpoint(process)
    index.write_text("Unapproved replacement", encoding="utf-8")
    recovered = AgentProcessManager()
    recovered.storage = process.bound_storage
    recovered.session_store = store
    restore_incomplete_processes(store, recovered, str(workspace), include_process_ids=[process.process_id])
    restored = recovered.get(process.process_id)
    assert state_for(restored)["experience_reads"] == state_for(process)["experience_reads"]
    assert guard(restored)[0] == "TASK_MAINTENANCE_REQUIRED"
    assert synchronize(restored, mounted.tools)
    (trigger,) = state_for(restored)["maintenance_items"].values()
    assert trigger["source"] == "experience:" + dep["id"]
    assert "Unapproved replacement" not in str(inspect(restored))


def _maintenance(events, *, sweeps=10, callback=None):
    ticks = iter([False] * (sweeps * 10) + [True])
    attempts, lifecycle, deletion, emitted = [], [], [], []

    def maintain():
        attempts.append(len(lifecycle) + 1)
        if events and (error := events.pop(0)):
            raise error
        if callback:
            callback()

    def no_op():
        return None

    host = SimpleNamespace(
        _stopping=SimpleNamespace(wait=lambda _: next(ticks)),
        _check_experience_pending_alarms=no_op, _poll_project_documents=no_op,
        _read_config_fingerprint=no_op, _config_fingerprint=None,
        services=SimpleNamespace(
            experience=SimpleNamespace(maintain=maintain), _write_lock=RLock(),
            maintain_project_lifecycle=lambda: lifecycle.append(1) or [],
            deletion=SimpleNamespace(run_due=lambda: deletion.append(1) or [])),
        _emit=lambda event: emitted.append(event["payload"]))
    NativeHost._maintenance_loop(host)
    assert len(lifecycle) == len(deletion) == sweeps
    return attempts, emitted


def test_host_retries_transient_maintenance_without_stalling_deletion_or_replaying_actions():
    attempts, emitted = _maintenance([OSError("brief interruption")], sweeps=3)
    assert attempts == [1, 2, 3]
    assert [e["event"] for e in emitted] == ["experience_maintenance_retry", "experience_maintenance_recovered"]
    busy = sqlite3.OperationalError("busy")
    busy.sqlite_errorcode = sqlite3.SQLITE_BUSY
    attempts, emitted = _maintenance([busy, busy, None, busy])
    assert attempts == [1, 2, 4, 5, 6, 7, 8, 9, 10]
    assert [e["retry"] for e in emitted if "retry" in e] == [1, 2, 1]
    attempts, emitted = _maintenance([busy] * 6)
    assert attempts == [1, 2, 4, 8]
    assert emitted[-1]["event"] == "experience_maintenance_blocked"


def test_recovery_requires_revisiting_the_failed_maintenance_slice(projects, monkeypatch):
    app, _, root = projects
    first = get_storage(root / "A")
    original, visits = first.maintain_cas, []

    def interrupted():
        visits.append(first.paths.project_id)
        if len(visits) == 1:
            raise OSError("transient")
        original()

    monkeypatch.setattr(first, "maintain_cas", interrupted)
    _, events = _maintenance([], sweeps=2, callback=app.experience.maintain)
    assert len(visits) == 2
    assert events[-1]["event"] == "experience_maintenance_recovered"


@pytest.mark.parametrize("failure", [StorageBlocked("unsafe"), StorageCommitUnknown("commit"),
                         StorageCorruptionDetected("private-db", "damaged"), PermissionError("denied")])
def test_host_does_not_retry_unrecoverable_maintenance(failure):
    attempts, emitted = _maintenance([failure])
    assert attempts == [1]
    assert len(emitted) == 1 and emitted[0]["event"] == "experience_maintenance_blocked"
    assert "private-db" not in str(emitted)
