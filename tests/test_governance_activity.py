from types import SimpleNamespace

from backend.core.application import ApplicationServices
from backend.core.application import services
from backend.core.history import HistoryManager
from backend.core.loop.trace import TraceJournal


def test_native_governance_feed_reads_existing_trace_without_copying_history(tmp_path_factory, monkeypatch):
    workspace = tmp_path_factory / "ws"
    workspace.mkdir()
    monkeypatch.setattr(services, "_project", lambda _name: (None, SimpleNamespace(workspace_path=workspace)))
    trace = TraceJournal(workspace, "task")
    trace.append({"event": "governance_snapshot", "process_id": "a", "signal_count": 2})
    trace.append({"event": "reasoning_delta", "delta": "not public governance content"})
    service = ApplicationServices()
    feed = service.governance_feed("p")
    assert len(feed) == 1
    assert feed[0]["operation"] == "governance_snapshot"
    assert feed[0]["detail"]["signal_count"] == 2
    assert service.governance_feed("p", limit=0) == []
    with HistoryManager.workspace_scope(str(workspace)):
        assert HistoryManager.load() == []


def test_governance_feed_pages_complete_native_event_scope(tmp_path_factory, monkeypatch):
    workspace = tmp_path_factory / "ws-paged"
    workspace.mkdir()
    monkeypatch.setattr(services, "_project", lambda _name: (None, SimpleNamespace(workspace_path=workspace)))
    trace = TraceJournal(workspace, "task-paged")
    for event in (
        "governance_snapshot", "context_compaction_failed", "worktree_cleanup_failed",
    ):
        trace.append({"event": event, "process_id": "a"})
    service = ApplicationServices()
    first = service.governance_feed("p", limit=2, cursor="")
    second = service.governance_feed("p", limit=2, cursor=first["page"]["next_cursor"])

    assert first["page"]["scope"] == "governance_history_and_native_trace"
    assert first["page"]["has_more"] is True
    assert second["page"]["has_more"] is False
    assert {item["operation"] for item in [*first["items"], *second["items"]]} == {
        "governance_snapshot", "context_compaction_failed", "worktree_cleanup_failed",
    }


def test_history_scope_is_nested_and_restores_previous_thread_context(tmp_path_factory):
    previous = getattr(HistoryManager._local, "workspace_path", None)
    with HistoryManager.workspace_scope(str(tmp_path_factory / "a")):
        assert HistoryManager._local.workspace_path.endswith("a")
        with HistoryManager.workspace_scope(str(tmp_path_factory / "b")):
            assert HistoryManager._local.workspace_path.endswith("b")
        assert HistoryManager._local.workspace_path.endswith("a")
    assert getattr(HistoryManager._local, "workspace_path", None) == previous


def test_feed_orders_real_instants_in_both_cursor_streams_without_rounding(tmp_path_factory, monkeypatch):
    from datetime import datetime
    from backend.core.storage import get_storage
    ws = tmp_path_factory / "mix"
    ws.mkdir()
    monkeypatch.setattr(services, "_project", lambda _: (None, SimpleNamespace(workspace_path=ws)))
    storage = get_storage(ws)
    local = datetime.fromisoformat("2026-12-16T06:24:08.337234+00:00").astimezone().replace(tzinfo=None)
    times = {
        "completion_gate": "2026-12-16T06:24:18.633274+00:00",
        "rejection": "2026-12-15T22:24:18.633273-08:00",
        "governance_snapshot": "2026-12-16T06:24:18.633272Z",
        "worktree_promoted": "2026-12-16T17:24:10.000000+11:00",
        "governance_drift": local.isoformat(),
        "governance_synced": "2026-12-16T19:24:01.000000+13:00",
        "governance_pushed": "undated legacy entry",
    }
    for event, time in times.items():
        if event in services._GOVERNANCE_TRACE_EVENTS:
            storage.append_trace_record("q", {"event":event, "time":time})
        else:
            storage.append_history_record({"timestamp":time, "operation":event, "project_name":"p"})
    app = ApplicationServices()
    assert [e["operation"] for e in app.governance_feed("p")] == list(reversed(times))
    assert app.governance_feed("p", limit=1)[0]["operation"] == "completion_gate"
    for size in (1, 2, 3, 6):
        cursor, result = "", []
        for _ in range(len(times)):
            page = app.governance_feed("p", limit=size, cursor=cursor)
            result.extend(page["items"])
            cursor = page["page"]["next_cursor"]
            if not page["page"]["has_more"]:
                break
            assert cursor
        assert cursor is None
        assert [(e["operation"],e["timestamp"]) for e in result] == list(times.items())


def test_history_writes_local_times_with_explicit_offset(tmp_path_factory):
    from datetime import datetime
    with HistoryManager.workspace_scope(str(tmp_path_factory)):
        HistoryManager.add_operation("p","rejection")
        HistoryManager.add_suggestion("p","check",{}, {})
        rows = HistoryManager.load()
        assert len(rows) == 2
        assert all(datetime.fromisoformat(e.timestamp).tzinfo is not None for e in rows)


def test_history_consumers_share_the_same_clock_across_offsets_and_legacy_entries(monkeypatch):
    from datetime import datetime
    from backend.core.history import HistoryEntry
    from backend.core.fact.file_patterns import derive_file_facts
    from backend.core.governance.patterns import detect_trial_impact
    from backend.core.governance.releases import list_releases, add_release_note

    # The later event has a lexicographically smaller date.
    first, second = "2026-12-16T09:00:00+08:00", "2026-12-15T18:15:00-07:00"
    legacy = datetime.fromisoformat("2026-12-16T01:30:00Z").astimezone().replace(tzinfo=None).isoformat()
    def entry(when, operation, **fields):
        return HistoryEntry(timestamp=when, project_name="p", operation=operation, **fields)
    entries = [entry(first,"push"), entry(second,"push"),
               entry(first,"triage_accept",correlation_id="x"),
               entry(second,"scan",correlation_id="x",detail={"entries_changed":1})]
    monkeypatch.setattr(HistoryManager,"load",lambda:entries)
    saved = []
    monkeypatch.setattr(HistoryManager,"save",saved.extend)
    assert [r["pushed_at"] for r in list_releases("p")["releases"]] == [second,first]
    assert add_release_note("p","note")
    assert saved[1].detail.get("release_note") == "note" and not saved[0].detail
    assert detect_trial_impact("p")["triggered_workspace_change"] == 1
    warnings = [entry(when,"policy_check_result",status="warning") for when in (first,second,legacy)]
    def in_window(now):
        return any(f.fact_type=="consecutive_policy_warnings" for f in derive_file_facts(warnings,"p",now))
    assert in_window(legacy) and in_window("2026-12-16T02:00:00Z")
    assert not in_window("2026-12-16T02:00:00.000001Z")


def test_feed_paginates_same_instant_and_identical_history_entries_without_losing_identity(tmp_path_factory, monkeypatch):
    from backend.core.storage import get_storage
    ws = tmp_path_factory / "ties"
    ws.mkdir()
    monkeypatch.setattr(services, "_project", lambda _: (None, SimpleNamespace(workspace_path=ws)))
    storage = get_storage(ws)
    when = "2026-12-16T06:24:18.633274Z"
    for _ in range(2):
        storage.append_history_record({"timestamp":when, "operation":"rejection", "project_name":"p"})
    for trace in ("try", "try-1", "try-2"):
        storage.append_trace_record(trace, {"event":"completion_gate", "time":when})
    app = ApplicationServices()
    full = app.governance_feed("p", limit=10, cursor="")["items"]
    assert len(full) == 5
    for size in (1, 2, 3):
        cursor, result = "", []
        for _ in range(6):
            page = app.governance_feed("p", limit=size, cursor=cursor)
            result.extend(page["items"])
            cursor = page["page"]["next_cursor"]
            if not page["page"]["has_more"]:
                break
        assert result == full
        assert len({item["event_id"] for item in result}) == 5
    assert all("event_id" not in row for row in storage.load_history_records())
