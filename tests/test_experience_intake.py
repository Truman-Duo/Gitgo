"""Onboarding through the Native Host, real file reads and model HTTP transport."""
from contextlib import contextmanager
import io
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from backend.core.knowledge.experience_intake import guidance_references
from backend.core.llm_config import LLMConfigManager
from backend.core.native_host import NativeHost
from backend.core.storage import close_owned_storage, get_storage
from backend.core.storage.runtime import StorageRuntime
from tests.test_experience_transfers import assert_error


OBSERVATION = "| Caching made packaging take three hours | A stale dataset was bundled | Exclude it before packaging |\n"
REASON = "The document records the size driver and the observed packaging delay."
CORROBORATION = "The old packaging task copied the entire staging directory, including the local dataset.\n"
GROUP_REASON = "The log records the delay and the guide records how the dataset entered the package."
EVENT = "experience_pending_changed"


@contextmanager
def model_api(*, kind="local", group_sources=False):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            sources = []
            for item in json.loads(body["messages"][-1]["content"]):
                for index, line in enumerate(item["lines"], item["first_line"]):
                    if line == OBSERVATION or (group_sources and line == CORROBORATION):
                        sources.append({"section": item["section"], "first_line": index, "last_line": index})
            if group_sources:
                cases = [{"reason": GROUP_REASON, "sources": sources}] if sources else []
            else:
                cases = [{**source, "reason": REASON} for source in sources]
            data = json.dumps({"choices": [{"message": {"role": "assistant",
                "content": json.dumps({"cases": cases})}, "finish_reason": "stop"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        provider = {"id": "test-review", "name": "Test review", "kind": kind,
                    "base_url": f"http://127.0.0.1:{server.server_port}/v1",
                    "auth_mode": "none", "model_id": "intake-test"}
        try:
            yield provider, requests
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture
def isolated_host(tmp_path_factory, monkeypatch):
    tmp_path = tmp_path_factory
    for variable, name in {"GITGO_CONFIG_PATH": "config.json", "GITGO_STATE_HOME": "state",
                           "GITGO_LLM_CONFIG_PATH": "llm.json", "GITGO_LLM_SECRET_PATH": "secrets.json"}.items():
        monkeypatch.setenv(variable, str(tmp_path / name))
    monkeypatch.delenv("GITGO_OBSERVER_DIR", raising=False)
    output = io.StringIO()
    host = NativeHost(stdout=output)
    try:
        yield host, output, tmp_path
    finally:
        host.close()
        close_owned_storage()


def _call(host, operation, **args):
    return host._dispatch({"operation": operation, "arguments": args})


def _write(workspace, name, data):
    file = workspace / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(data.encode())
    return file


def _sources(workspace):
    original = "\n".join(["# Introduction", "", "Instructions for the workspace."] + [""] * 161)
    original += "\n### Packaging failures\n\n| Problem | Cause | Recovery |\n" + OBSERVATION
    file = _write(workspace, "CLAUDE.md", original)
    _write(workspace, "AGENTS.md", "Read \x60docs/engineering-guide.md\x60 before changing code.\n")
    _write(workspace, "docs/engineering-guide.md", "Frontend work must read [the standard](ui/interaction.md).\n")
    _write(workspace, "docs/ui/interaction.md", "# Focus behavior\nPreserve the selected row.\n")
    _write(workspace, ".gitignore", "docs/**\n")
    _write(workspace, "docs/unlinked-private.md", "# Private marker NEVER_IN_DEFAULT_SCAN\n")
    _write(workspace, ".codebuddy/CLAUDE.md", "UNRELATED_MARKER\n")
    return file


def _settled(host):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        with host._intake_lock:
            if not host._intake_active:
                return
        time.sleep(.02)
    pytest.fail("Document intake did not settle")


def _attach(host, workspace):
    _call(host, "project.create", name="Imported", workspace_path=str(workspace), workspace_mode="attach_existing")
    _settled(host)
    projects = _call(host, "project.list")
    return {"project": "Imported", "expected_project_id": projects[0]["project_id"]}


def test_attached_previous_documents_become_reviewable_and_survive_restart(isolated_host):
    host, output, root = isolated_host
    workspace = root / "workspace"
    file = _sources(workspace)
    with model_api() as (provider, requests):
        LLMConfigManager.save({"providers": [provider], "active_provider": provider["id"]})
        scope = _attach(host, workspace)
        assert not _call(host, "experience.list", project="Imported")["cases"]
        item, = _call(host, "experience.pending.list", **scope)["items"]
        ref = {key: item[key] for key in ("pending_id", "version")}
        assert [event["payload"]["project_id"] for line in output.getvalue().splitlines()
                if (event := json.loads(line)).get("payload", {}).get("event") == EVENT] == [scope["expected_project_id"]]
        guides = guidance_references(get_storage(workspace))
        assert {row["path"] for row in guides} >= {"AGENTS.md", "docs/engineering-guide.md", "docs/ui/interaction.md"}
        assert len(requests) == 1
        wire = requests[0]["messages"][-1]["content"]
        assert "NEVER_IN_DEFAULT_SCAN" not in wire and "UNRELATED_MARKER" not in wire
        assert "three hours" in wire

        host.close()
        close_owned_storage()
        host = NativeHost(stdout=io.StringIO())
        try:
            _call(host, "project.enter", name="Imported")
            _settled(host)
            review = _call(host, "experience.pending.open", **scope, **ref)["preview"]
            doc = review["source"]["document"]
            assert doc["path"] == "CLAUDE.md" and doc["first_line"] > 160
            assert review["nomination"]["role"] == "document_intake"
            assert review["reason"] == REASON
            source = _call(host, "experience.pending.source", **scope, **ref, seq=1, source=1)
            assert source["text"] == OBSERVATION
            btw = _call(host, "experience.pending.btw_context", **scope, **ref)
            assert btw["context"]["evidence"][0]["excerpt"] == OBSERVATION
            kept = _call(host, "experience.pending.resolve", **scope, **ref, action="accept")["case"]
            file.write_bytes(b"# Unrelated new prefix\n\n" + file.read_bytes())
            _call(host, "project.enter", name="Imported")
            host._track_project_documents("Imported", str(workspace), refresh=True)
            _settled(host)
            assert not _call(host, "experience.pending.list", **scope)["items"]
            assert _call(host, "experience.list", project="Imported")["cases"] == [kept]
            assert _call(host, "experience.source", project="Imported", case_id=kept["case_id"],
                         seq=1, source=1)["text"] == OBSERVATION
        finally:
            host.close()


def test_exact_approval_and_local_scope_before_remote_review(isolated_host):
    host, _, root = isolated_host
    workspace = root / "workspace"
    file = _sources(workspace)
    with model_api(kind="remote") as (provider, requests):
        LLMConfigManager.save({"providers": [provider], "active_provider": provider["id"]})
        provider = LLMConfigManager.load()["providers"][0]
        scope = _attach(host, workspace)
        assert not requests
        status = _call(host, "experience.intake.status", **scope)
        assert {item["state"] for item in status["files"]} == {"awaiting_review"}
        route = {"provider_id": provider["id"], "provider_revision": LLMConfigManager.revision(provider)}
        first = _call(host, "experience.intake.preview", **scope, **route)
        assert first["section_count"] and not requests
        args = {**scope, **route, "approval_id": first["approval_id"]}
        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: _call(host, "experience.intake.review", **args, approved=False))
        LLMConfigManager.save({"providers": [{**provider, "model_id": "replacement-model"}], "active_provider": provider["id"]})
        assert_error("EXPERIENCE_PROVIDER_CHANGED", lambda: _call(host, "experience.intake.review", **args, approved=True))
        LLMConfigManager.save({"providers": [provider], "active_provider": provider["id"]})
        _call(host, "experience.intake.configure", **scope, directories=["docs"])
        _settled(host)
        assert _call(host, "experience.intake.status", **scope)["directories"] == ["docs"]
        assert "docs/unlinked-private.md" in [x["path"] for x in _call(host, "experience.intake.status", **scope)["files"]]
        file.write_bytes(file.read_bytes() + b"\nA changed source document.\n")
        assert_error("EXPERIENCE_FILE_VERSION_CHANGED", lambda: _call(host, "experience.intake.review", **args, approved=True))
        assert not requests
        host._track_project_documents("Imported", str(workspace), refresh=True)
        _settled(host)
        second = _call(host, "experience.intake.preview", **scope, **route)
        outcome = _call(host, "experience.intake.review", **{**args, "approval_id": second["approval_id"]}, approved=True)
        assert outcome["nominated"] == 1 and len(requests) == 1
        assert requests[0]["messages"] == second["messages"]
        statuses = {item["path"]: item["state"] for item in _call(host, "experience.intake.status", **scope)["files"]}
        assert statuses["CLAUDE.md"] == "reviewed_with_candidates"
        assert statuses["docs/ui/interaction.md"] == "reviewed_no_candidate"
        assert_error("EXPERIENCE_EGRESS_DENIED", lambda: _call(host, "experience.intake.review",
                     **{**args, "approval_id": second["approval_id"]}, approved=True))
        assert len(requests) == 1


def test_one_nomination_reason_covers_two_files(isolated_host):
    host, _, root = isolated_host
    workspace = root / "workspace"
    _sources(workspace)
    guide = workspace / "docs" / "engineering-guide.md"
    guide.write_bytes(guide.read_bytes() + CORROBORATION.encode())
    with model_api(group_sources=True) as (provider, requests):
        LLMConfigManager.save({"providers": [provider], "active_provider": provider["id"]})
        scope = _attach(host, workspace)
        items = _call(host, "experience.pending.list", **scope)["items"]
        assert len(requests) == 1 and len(items) == 2
        retained, groups = {}, set()
        for item in items:
            ref = {key: item[key] for key in ("pending_id", "version")}
            preview = _call(host, "experience.pending.open", **scope, **ref)["preview"]
            assert preview["reason"] == GROUP_REASON
            nomination = preview["nomination"]
            groups.add((nomination["review_id"], nomination["reason_group"]))
            document = preview["source"]["document"]
            page = _call(host, "experience.pending.source", **scope, **ref, seq=1, source=1)
            retained[document["path"]] = page["text"]
            action = "accept" if document["path"] == "CLAUDE.md" else "discard"
            _call(host, "experience.pending.resolve", **scope, **ref, action=action)
        assert len(groups) == 1
        assert retained == {"CLAUDE.md": OBSERVATION, "docs/engineering-guide.md": CORROBORATION}
        [accepted] = _call(host, "experience.list", project="Imported")["cases"]
        assert accepted["reason"] == GROUP_REASON


def test_indexed_guidance_link_rebuild_keeps_the_reviewed_sections(isolated_host, monkeypatch):
    from threading import Event
    from backend.core.knowledge import experience_intake as inventory

    host, _, root = isolated_host
    workspace = root / "workspace"
    _write(workspace, "CLAUDE.md", 'Read [the report](<docs/Release.md notes.md#checks> "handoff").\n')
    _write(workspace, "docs/Release.md notes.md", "Selected report")
    _write(workspace, "docs/Release.md", "Different report")
    scope = _attach(host, workspace)
    storage = get_storage(workspace)
    _, cached = inventory.load_inventory(storage)
    guide = cached["files"]["CLAUDE.md"]
    # A pre-upgrade catalog had already reviewed this unchanged section and
    # recorded only the truncated link. The projection may be rebuilt locally.
    guide.pop("link_format", None)
    guide["links"] = [{"path": "docs/Release.md", "source_line": 1, "required": True}]
    guide["sections"][0]["state"] = "no_candidate"
    with monkeypatch.context() as limited:
        limited.setattr(inventory, "MAX_FILES_PER_PASS", 0)
        deferred = inventory.scan(storage, cached, Event())
    assert deferred["files"]["CLAUDE.md"]["links"] == []
    assert deferred["files"]["CLAUDE.md"]["sections"] == guide["sections"]
    refreshed = inventory.scan(storage, deferred, Event())
    result = refreshed["files"]["CLAUDE.md"]
    assert result["links"] == [{"path": "docs/Release.md notes.md", "source_line": 1, "required": True}]
    assert result["sections"] == guide["sections"]
    assert refreshed["files"]["docs/Release.md notes.md"]["authority"]["path"] == "CLAUDE.md"
    assert "authority" not in refreshed["files"].get("docs/Release.md", {})
    assert not _call(host, "experience.pending.list", **scope)["items"]


def test_model_selection_survives_failure_before_pending_write(isolated_host, monkeypatch):
    host, _, root = isolated_host
    workspace = root / "workspace"
    _sources(workspace)
    (workspace / "MEMORY.md").write_bytes(b"\xff")
    begin_capture = StorageRuntime.prepare_experience_document

    def interrupted(*args, **kwargs):
        raise OSError("simulated interruption after saving the review")

    with model_api() as (provider, requests):
        LLMConfigManager.save({"providers": [provider], "active_provider": provider["id"]})
        monkeypatch.setattr(StorageRuntime, "prepare_experience_document", interrupted)
        scope = _attach(host, workspace)
        assert not _call(host, "experience.pending.list", **scope)["items"]
        rows = {file["path"]: file for file in _call(host, "experience.intake.status", **scope)["files"]}
        assert rows["CLAUDE.md"]["state"] == "awaiting_capture"
        assert rows["MEMORY.md"]["state"] == "blocked"
        host.close()
        close_owned_storage()
        monkeypatch.setattr(StorageRuntime, "prepare_experience_document", begin_capture)
        host = NativeHost(stdout=io.StringIO())
        try:
            _call(host, "project.enter", name="Imported")
            _settled(host)
            item, = _call(host, "experience.pending.list", **scope)["items"]
            ref = {key: item[key] for key in ("pending_id", "version")}
            discarded = _call(host, "experience.pending.resolve", **scope, **ref, action="discard")
            assert discarded["status"] == "discarded"
            host._track_project_documents("Imported", str(workspace), refresh=True)
            _settled(host)
            assert len(requests) == 1 and not _call(host, "experience.pending.list", **scope)["items"]
        finally:
            host.close()
