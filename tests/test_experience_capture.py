import hashlib
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Barrier, Event

import pytest

from backend.core.config import ConfigManager, ProjectConfig
from backend.core.loop.trace import TraceJournal
from backend.core.native_host import NativeHost
from backend.core.storage import StorageBlocked, StoragePolicy, StorageRuntime
from backend.core.storage.models import ExperienceError, StorageReferenceMissing


def _expired_time():
    return (datetime.now(timezone.utc) - timedelta(days=60)).isoformat()


def _age_objects(storage):
    past = time.time() - 60 * 86400
    for path in storage.paths.cas_dir.glob("*/*"):
        os.utime(path, (past, past))


def _read_file_source(runtime, case_id, sequence):
    case = runtime.open_experience(case_id)
    saved = next(event for event in case["events"] if event["seq"] == sequence)
    source = next(i for i, item in enumerate(saved["sources"]) if item["kind"] == "file_content")
    page = runtime.read_experience_source(case_id, sequence, source)
    text = page["text"]
    while page["has_more"]:
        page = runtime.read_experience_source(case_id, sequence, source, page["next_offset"])
        text += page["text"]
    return text, page["sha256"]


def test_selected_history_survives_retention_and_reopen(tmp_path_factory):
    workspace = tmp_path_factory / "workspace"
    workspace.mkdir()
    text = "真实原文 🧪\n" * 3100
    detail = {"data": {"content": text, "truncated": True}}
    with StorageRuntime(workspace) as storage:
        with TraceJournal(workspace, "task-compare", storage=storage) as trace:
            first = trace.append({"event": "tool_result", "tool_name": "file_read", "time": _expired_time()}, detail=detail)
            later = trace.append({"event": "tool_result", "tool_name": "file_read", "time": _expired_time()}, detail=detail)
            other = trace.append({"event": "tool_result", "time": _expired_time()}, detail={"data": {"content": "ordinary"}})
        assert storage.list_experiences()["cases"] == []
        receipt = storage.capture_experience("task-compare", first["seq"], later["seq"], "两次结果一样")
        assert first["detail_ref"] == later["detail_ref"]
        body = storage.read_blob(first["detail_ref"].replace("trace-object:", "sha256:"), repair=False)
        manifest = storage.read_blob(receipt["version"], repair=False)
        assert receipt["transfer"]["added_bytes"] == len(body) + len(manifest)
        assert receipt["integrity"] == "excerpt"
        assert storage.maintain_observability(force=True)["deleted"] == 3
        _age_objects(storage)
        assert storage.maintain_cas(force=True)["deleted"] == 1
        with pytest.raises(StorageReferenceMissing):
            storage.read_blob(other["detail_ref"].replace("trace-object:", "sha256:"), repair=False)

    with StorageRuntime(workspace) as reopened:
        assert reopened.list_traces() == []
        assert reopened.list_experiences()["cases"] == [receipt]
        assert reopened.capture_experience("task-compare", first["seq"], later["seq"]) == receipt
        assert _read_file_source(reopened, receipt["case_id"], first["seq"]) == (text, hashlib.sha256(body).hexdigest())
        assert reopened.open_experience(receipt["case_id"])["missing_sequences"] == []
        with TraceJournal(workspace, "task-compare", storage=reopened) as continued:
            event = continued.append({"event": "text_delta", "delta": "later observation"})
        assert event["seq"] > later["seq"]
        new = reopened.capture_experience("task-compare", event["seq"], event["seq"])
        assert new["case_id"] != receipt["case_id"]


def test_budget_counts_each_new_retained_object_once_and_refuses_large_selection(tmp_path_factory):
    policy = replace(StoragePolicy(), experience_max_retained_bytes=56000)
    with StorageRuntime(tmp_path_factory, policy=policy) as storage:
        with TraceJournal(tmp_path_factory, "task-budget", storage=storage) as trace:
            repeated = {"data": {"content": "a" * 44000}}
            first = trace.append({"event": "tool_result"}, detail=repeated)
            second = trace.append({"event": "tool_result"}, detail=repeated)
            third = trace.append({"event": "tool_result"}, detail={"data": {"content": "b" * 44000}})
        initial = storage.capture_experience("task-budget", first["seq"], first["seq"])
        additional = storage.capture_experience("task-budget", second["seq"], second["seq"])
        assert additional["transfer"]["added_bytes"] == len(storage.read_blob(additional["version"], repair=False))
        assert initial["transfer"]["added_bytes"] > 44000
        with pytest.raises(ExperienceError) as exceeded:
            storage.capture_experience("task-budget", third["seq"], third["seq"])
        assert exceeded.value.code == "EXPERIENCE_BUDGET_EXCEEDED"
        assert storage.list_experiences(limit=1)["next_before"] is not None
        assert len(storage.list_experiences()["cases"]) == 2


def test_capture_marks_sequence_and_detail_loss(tmp_path_factory):
    with StorageRuntime(tmp_path_factory) as storage:
        detail = storage.append_trace_record("task-gaps", {"event": "tool_result", "seq": 2},
                                             detail={"data": {"content": "lost"}})
        digest = detail["detail_ref"].removeprefix("trace-object:")
        (storage.paths.cas_dir / digest[:2] / digest[2:]).unlink()
        receipt = storage.capture_experience("task-gaps", 1, 2)
        case = storage.open_experience(receipt["case_id"])
        assert case["integrity"] == "missing"
        assert case["missing_sequences"] == [1]
        assert case["events"][0]["sources"][1] == {"kind": "detail", "state": "missing"}
        with pytest.raises(ExperienceError) as source:
            storage.read_experience_source(receipt["case_id"], 2, 1)
        assert source.value.code == "EXPERIENCE_SOURCE_UNAVAILABLE"
        with pytest.raises(ExperienceError) as empty:
            storage.capture_experience("task-gaps", 3, 4)
        assert empty.value.code == "EXPERIENCE_SOURCE_UNAVAILABLE"


def test_retains_provider_delta_bases_and_owned_tool_result(tmp_path_factory):
    with StorageRuntime(tmp_path_factory) as storage, TraceJournal(tmp_path_factory, "task-sources", storage=storage) as trace:
        body = {"representation":"canonical_provider_input", "messages":[{"role":"user","content":"request"}], "tools":[]}
        initial = trace.append({"event":"provider_request_started", "process_id":"agent"}, detail=body)
        second = trace.append({"event":"provider_request_started", "process_id":"agent"},
                              detail={**body, "messages":[*body["messages"], {"role":"assistant","content":"result"}]})
        spill = storage.put_tool_result("long source result", process_id="agent", task_id="task-sources", tool_name="read")
        tool = trace.append({"event":"tool_result", "process_id":"agent", "tool_name":"read", "tool_result":spill},
                            detail={"formatted_result":"preview"})
        saved = storage.capture_experience("task-sources", second["seq"], tool["seq"])
        case = storage.open_experience(saved["case_id"])
        assert case["events"][0]["sources"][2]["sha256"] == initial["detail_ref"].removeprefix("trace-object:")
        assert '"request"' in storage.read_experience_source(saved["case_id"], second["seq"], 2)["text"]
        assert storage.read_experience_source(saved["case_id"], tool["seq"], 2)["text"] == "long source result"


def test_process_exit_and_concurrent_retry_preserve_one_receipt(tmp_path_factory):
    with StorageRuntime(tmp_path_factory) as first, StorageRuntime(tmp_path_factory) as second:
        with TraceJournal(tmp_path_factory, "task-retry", storage=first) as trace:
            event = trace.append({"event":"tool_result"}, detail={"data":{"content":"kept"}})
        script = """
import os
import sys
from backend.core.storage import StorageRuntime
storage = StorageRuntime(sys.argv[1], state_home=sys.argv[2])
register = storage._register_object
def exit_before_publication(connection, descriptor):
    if descriptor["media_type"] == "application/vnd.gitgo.experience-case+json":
        os._exit(73)
    register(connection, descriptor)
storage._register_object = exit_before_publication
storage.capture_experience("task-retry", int(sys.argv[3]), int(sys.argv[3]))
"""
        crash = subprocess.run([sys.executable, "-B", "-c", script, str(tmp_path_factory),
                                str(first.paths.state_home), str(event["seq"])],
                               cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=20)
        assert crash.returncode == 73, crash.stderr
        assert second.list_experiences()["cases"] == []
        _age_objects(first)
        assert first.maintain_cas(force=True)["deleted"] == 1

        barrier = Barrier(2)
        def capture(storage):
            barrier.wait(timeout=5)
            return storage.capture_experience("task-retry", event["seq"], event["seq"])
        with ThreadPoolExecutor(2) as pool:
            receipts = list(pool.map(capture, [first, second]))
        assert receipts[0] == receipts[1]
        assert second.list_experiences()["cases"] == receipts[:1]


def test_readback_checks_retained_source_integrity(tmp_path_factory):
    with StorageRuntime(tmp_path_factory) as storage, TraceJournal(tmp_path_factory, "task-integrity", storage=storage) as trace:
        event = trace.append({"event":"tool_result"}, detail={"data":{"content":"original source"}})
        saved = storage.capture_experience("task-integrity", event["seq"], event["seq"])
        assert saved["integrity"] == "complete"
        digest = event["detail_ref"].removeprefix("trace-object:")
        (storage.paths.cas_dir / digest[:2] / digest[2:]).write_bytes(b"corrupted")
        with pytest.raises(StorageBlocked, match="cas_object_digest_mismatch"):
            storage.read_experience_source(saved["case_id"], event["seq"], 1)


def test_cas_sweep_rechecks_case_registered_after_initial_mark(tmp_path_factory, monkeypatch):
    with StorageRuntime(tmp_path_factory) as capture, StorageRuntime(tmp_path_factory) as sweeper:
        with TraceJournal(tmp_path_factory, "task-race", storage=capture) as trace:
            event = trace.append({"event":"tool_result", "time":_expired_time()}, detail={"data":{"content":"still here"}})
        _age_objects(capture)
        read = capture.read_trace_events
        mark = sweeper._referenced_cas_digests
        rows_deleted, marked = Event(), Event()
        def read_then_expire(*args, **kwargs):
            result = read(*args, **kwargs)
            assert sweeper.maintain_observability(force=True)["deleted"] == 1
            rows_deleted.set()
            assert marked.wait(timeout=5)
            return result
        def mark_after_expiration():
            assert rows_deleted.wait(timeout=5)
            result = mark()
            assert event["detail_ref"].removeprefix("trace-object:") not in result
            marked.set()
            return result
        monkeypatch.setattr(capture, "read_trace_events", read_then_expire)
        monkeypatch.setattr(sweeper, "_referenced_cas_digests", mark_after_expiration)
        with ThreadPoolExecutor(2) as pool:
            saving = pool.submit(capture.capture_experience, "task-race", event["seq"], event["seq"])
            collecting = pool.submit(sweeper.maintain_cas, force=True)
            saved = saving.result(timeout=15)
            assert collecting.result(timeout=15)["deleted"] == 0
        assert _read_file_source(capture, saved["case_id"], event["seq"])[0] == "still here"


def test_native_case_operations_are_project_scoped_without_a_daemon(tmp_path_factory):
    config = ConfigManager.load()
    for name in ("source", "other"):
        workspace = tmp_path_factory / name
        workspace.mkdir()
        project = ProjectConfig(name=name)
        project.workspace_path = str(workspace)
        config.projects.append(project)
    ConfigManager.save(config)
    with TraceJournal(tmp_path_factory / "source", "native-task") as trace:
        event = trace.append({"event":"text_delta", "delta":"从正常入口保存"})

    def forbidden_daemon(*_args, **_kwargs):
        raise AssertionError("historical capture and readback must not start a daemon")

    host = NativeHost(daemon_factory=forbidden_daemon)
    def invoke(operation, project, **arguments):
        responses = []
        host._handle_request({"operation":operation, "request_id":operation,
                              "arguments":{"project":project, **arguments}}, response_callback=responses.append)
        return responses[0]
    try:
        args = {"trace_id":"native-task", "first_seq":event["seq"], "last_seq":event["seq"], "reason":"业务记录"}
        capture = invoke("experience.capture", "source", **args)["result"]
        assert invoke("experience.capture", "source", **args)["result"] == capture
        assert invoke("experience.list", "source")["result"]["cases"] == [capture]
        assert invoke("experience.open", "other", case_id=capture["case_id"])["error"]["code"] == "EXPERIENCE_CASE_NOT_FOUND"
        assert invoke("experience.capture", "other", **args)["error"]["code"] == "EXPERIENCE_SOURCE_UNAVAILABLE"
        result = invoke("experience.source", "source", case_id=capture["case_id"], seq=event["seq"], source=0)
        assert "从正常入口保存" in result["result"]["text"]
    finally:
        host.close()
