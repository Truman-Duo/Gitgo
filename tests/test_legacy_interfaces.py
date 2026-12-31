"""Entry-point regressions for legacy selection identity. Only disposable local projects."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import sys

import pytest

from backend.core.application import ApplicationServices
from backend.core.config import ConfigManager
from backend.core.daemon import dispatch
from backend.core.sync_session import FormalCommit, SyncSession
from cli.commands_ext import _cmd_formal
from mcp_tools import sync
from tests.test_legacy_change_targets import git, local_changes  # noqa: F401


@pytest.fixture
def tools():
    """Exercise the registered compatibility functions without opening a transport."""
    handlers = {}

    class Registration:
        def tool(self, **options):
            def register(function):
                handlers[function.__name__] = function
                return function
            return register

    sync.register(Registration())
    return handlers


@pytest.fixture
def formal(local_changes):
    project, config, _ = local_changes
    session = SyncSession(project, config)
    session.formal_commits = [
        FormalCommit(message=f"[BOOK-{n}] {subject}", prefix="BOOK", number=n, source_indices={n})
        for n, subject in enumerate(("first", "second", "third"), 1)
    ]
    session.save_session()
    return project, config


def cli(project, *args, success=True):
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run([sys.executable, "-B", "-X", "utf8", str(root / "__main__.py"),
                             "--project", project.name, "--json", *args],
                            cwd=root, encoding="utf-8", capture_output=True, timeout=60)
    assert (result.returncode == 0) == success, (result.stdout, result.stderr)
    return json.loads(result.stdout)


def daemon(session, **args):
    events = []
    dispatch._cmd_trial(args, session, session.project, {}, events.append)
    assert len(events) == 1
    return events[0]


def test_formal_cli_rejects_missing_revision_or_replaced_row(formal, tools):
    project, _ = formal

    def read():
        return cli(project, "--mode", "formal")

    args = ("--mode", "formal", "--formal-action", "delete", "--formal-index", "1")
    first, second, _ = read()
    missing = cli(project, *args, success=False)
    assert missing["error"] == "LEGACY_SELECTION_REQUIRED"
    assert tools["gitgo_formal_delete"](project.name, 0, first["revision"])["deleted"]
    stale = cli(project, *args, "--expected-revision", second["revision"], success=False)
    assert stale["error"] == "LEGACY_SELECTION_STALE"
    rows = read()
    assert [r["number"] for r in rows] == [2, 3]
    assert cli(project, *args, "--expected-revision", rows[1]["revision"])["result"] == "ok"
    assert [r["number"] for r in read()] == [2]


@pytest.mark.parametrize("operation,extra,key", [
    ("edit_message", ("[BOOK-2] checked",), "updated"),
    ("edit_number", (9,), "updated"), ("delete", (), "deleted"), ("dissolve", (), "dissolved"),
    ("clear_sources", (), "sources_cleared"),
])
def test_mcp_requires_the_specific_formal_revision(formal, tools, operation, extra, key):
    project, _ = formal
    read = tools["gitgo_formal_list"]
    write = tools["gitgo_formal_" + operation]
    rows = read(project.name)
    assert write(project.name, 1, *extra)["error"] == "LEGACY_SELECTION_REQUIRED"
    assert tools["gitgo_formal_delete"](project.name, 0, expected_revision=rows[0]["revision"])["deleted"]
    stale = write(project.name, 1, *extra, expected_revision=rows[1]["revision"])
    assert stale["error"] == "LEGACY_SELECTION_STALE" and not stale[key]
    fresh = read(project.name)
    assert [r["number"] for r in fresh] == [2, 3]
    assert write(project.name, 0, *extra, expected_revision=fresh[0]["revision"])[key]
    result = read(project.name)
    assert result[-1]["number"] == 3 and result[-1]["message"] == rows[2]["message"]
    if operation == "edit_number":
        assert result[0]["number"] == 9
    if operation == "edit_message":
        assert result[0]["message"] == extra[0]
    if operation == "clear_sources":
        assert not result[0]["source_indices"]
    if operation in ("delete", "dissolve"):
        assert len(result) == 1


def test_trial_cli_mcp_and_application_use_the_same_selection(local_changes, tools):
    project, _, hashes = local_changes
    read = tools["gitgo_trial_list"]
    external = read(project.name)
    rows = cli(project, "--mode", "trial")
    assert rows == external and [r["hash"] for r in rows] == hashes
    suggestions = tools["gitgo_suggest_triage"](project.name)["context"]["incoming_changes"]
    assert [(r["hash"], r["revision"]) for r in suggestions] == [(r["hash"], r["revision"]) for r in rows]
    assert rows[0]["date"] == ApplicationServices().trial_list(project.name)[0]["timestamp"]
    write = tools["gitgo_trial_triage"]
    assert not write(project.name, 0, "discard")["triaged"]
    args = ("--mode", "trial", "--trial-action", "discard", "--index", "0")
    assert cli(project, *args, success=False)["error"] == "LEGACY_SELECTION_REQUIRED"
    assert cli(project, *args, "--expected-revision", rows[0]["revision"])["result"] == "ok"
    assert write(project.name, 0, "discard", rows[0]["revision"])["error"] == "LEGACY_SELECTION_STALE"
    fresh = read(project.name)
    assert [r["hash"] for r in fresh] == hashes[1:]
    assert write(project.name, 0, "discard", fresh[0]["revision"])["triaged"]
    assert not read(project.name)


def test_daemon_trial_rechecks_its_live_selection_and_rejects_replay(local_changes, tools):
    project, config, hashes = local_changes
    session = SyncSession(project, config)
    row = daemon(session, action="list")["result"][0]
    assert row["hash"] == hashes[0] and row["date"]
    args = {"action": "discard", "index": 0}
    missing = daemon(session, **args)
    assert missing["result"] == "failed" and missing["error"] == "LEGACY_SELECTION_REQUIRED"
    assert daemon(session, **args, expected_revision=row["revision"])["result"] == "ok"
    current = daemon(session, action="list")["result"]
    assert [item["hash"] for item in current] == hashes[1:]
    assert daemon(session, **args, expected_revision=row["revision"])["result"] == "failed"
    assert [r["hash"] for r in tools["gitgo_trial_list"](project.name)] == hashes[1:]
    assert daemon(session, **args, expected_revision=current[0]["revision"])["result"] == "ok"
    assert not daemon(session, action="list")["result"]


def test_daemon_finishing_trial_preserves_newer_user_settings(local_changes):
    project, config, hashes = local_changes
    session = SyncSession(project, config)
    for _ in hashes:
        row = daemon(session, action="list")["result"][0]
        settings = ConfigManager.load(strict=True)
        settings.language = "zh" if config.language != "zh" else "en"
        ConfigManager.save(settings)
        receipt = daemon(session, action="discard", index=0, expected_revision=row["revision"])
        assert receipt["result"] == "ok"
        saved = ConfigManager.load(strict=True)
        assert saved.language == settings.language
    assert saved.projects[0].trial.last_known_head == hashes[-1]
    assert project.trial.last_known_head == hashes[-1]


def test_sync_records_only_its_own_progress(local_changes):
    from backend.core.operations.models import FileEntry

    project, config, hashes = local_changes
    session = SyncSession(project, config)
    (Path(project.workspace_path) / "README.md").write_text("New heading", encoding="utf-8")
    session.entries = [FileEntry("README.md", "modified")]
    session.formal_commits = [FormalCommit(message="[BOOK-1] feat: heading", number=1, prefix="BOOK")]
    session.save_session()
    settings = ConfigManager.load(strict=True)
    settings.language = "zh" if config.language != "zh" else "en"
    settings.projects[0].trial.last_known_head = hashes[0]
    ConfigManager.save(settings)
    assert session.step_sync()
    assert (Path(project.backup_path) / "README.md").read_text(encoding="utf-8") == "New heading"
    saved = ConfigManager.load(strict=True)
    assert saved.language == settings.language
    assert saved.projects[0].trial.last_known_head == hashes[0]
    assert saved.projects[0].sync_base == git(project.workspace_path, "rev-parse", "HEAD")


@pytest.mark.parametrize("change", ["replace", "remove", "advance"])
def test_daemon_cannot_bootstrap_over_a_newer_registration(local_changes, change):
    project, config, hashes = local_changes
    project.trial.last_known_head = ""
    ConfigManager.save(config)
    session = SyncSession(project, config)
    replacement = ConfigManager.load(strict=True)
    if change == "replace":
        replacement.projects[0].trial_path = project.workspace_path
    elif change == "remove":
        replacement.projects.clear()
    else:
        replacement.projects[0].trial.last_known_head = hashes[0]
    ConfigManager.save(replacement, allow_empty=True)
    assert daemon(session, action="list")["result"] == []
    saved = ConfigManager.load(strict=True)
    if change == "remove":
        assert not saved.projects
    elif change == "advance":
        assert saved.projects[0].trial.last_known_head == hashes[0]
    else:
        assert saved.projects[0].trial_path == project.workspace_path
        assert saved.projects[0].trial.last_known_head != hashes[-1]
    assert saved.revision == replacement.revision


def test_trial_bootstrap_initializes_only_the_registered_source(local_changes):
    project, config, hashes = local_changes
    project.trial.last_known_head = ""
    ConfigManager.save(config)
    session = SyncSession(project, config)
    settings = ConfigManager.load(strict=True)
    settings.language = "zh" if config.language != "zh" else "en"
    ConfigManager.save(settings)
    assert not daemon(session, action="list")["result"]
    saved = ConfigManager.load(strict=True)
    assert saved.language == settings.language
    assert saved.projects[0].trial.last_known_head == project.trial.last_known_head == hashes[-1]
    assert saved.revision == settings.revision + 1
    assert not daemon(session, action="list")["result"]
    assert ConfigManager.load(strict=True).revision == saved.revision


def test_unattended_text_cli_does_not_consume_a_piped_yes(formal, monkeypatch):
    project, config = formal
    stdin = io.StringIO("y\n")
    monkeypatch.setattr(sys, "stdin", stdin)
    with pytest.raises(SystemExit) as exc:
        _cmd_formal(config, project.name, "delete", 1)
    assert exc.value.code != 0 and stdin.tell() == 0
    assert [row["number"] for row in ApplicationServices().formal_list(project.name)] == [1, 2, 3]


def test_daemon_does_not_run_git_after_a_concurrent_write(local_changes, tools):
    project, config, _ = local_changes
    session = SyncSession(project, config)
    second = daemon(session, action="list")["result"][1]
    external = SyncSession(project, config)
    external.formal_commits = [FormalCommit(message="edit", prefix="BOOK", number=1)]
    external.save_session()
    receipt = daemon(session, action="promote", index=1, expected_revision=second["revision"])
    assert receipt["error"] == "LEGACY_SESSION_STALE"
    assert not git(project.workspace_path, "branch", "--list", "incoming/*")
    assert tools["gitgo_formal_list"](project.name)[0]["message"] == "edit"


@pytest.mark.skipif(sys.platform not in ("win32", "linux"), reason="Needs the native local Git boundary")
@pytest.mark.parametrize("action", ["promote", "accept"])
def test_blocked_trial_reports_the_boundary_without_advancing(local_changes, tools, action):
    project, config, hashes = local_changes
    destination = project.workspace_path if action == "promote" else project.backup_path
    git(destination, "config", "core.hooksPath", str(Path(destination).parent / "no-hooks"))
    start = git(destination, "rev-parse", "HEAD")
    service = ApplicationServices()
    row = service.trial_list(project.name)[0]
    code = "GIT_REPOSITORY_EXTENSION_UNSUPPORTED"
    result = service.trial_triage(project.name, 0, action, expected_revision=row["revision"])
    assert not result["triaged"] and result.get("failure_code") == code
    assert "no-hooks" not in str(result) and destination not in str(result)
    assert tools["gitgo_trial_triage"](project.name, 0, action, row["revision"])["failure_code"] == code
    cli_result = cli(project, "--mode", "trial", "--trial-action", action, "--index", "0",
                     "--expected-revision", row["revision"], success=False)
    assert cli_result["error"] == code
    session = SyncSession(project, config)
    daemon(session, action="list")
    rejected = daemon(session, action=action, index=0, expected_revision=row["revision"])
    assert rejected["result"] == "failed" and rejected["error"] == code
    assert git(destination, "rev-parse", "HEAD") == start
    assert not git(destination, "branch", "--list", "incoming/*")
    assert [r["hash"] for r in service.trial_list(project.name)] == hashes


def test_stderr_cannot_fabricate_a_local_policy_refusal(local_changes, monkeypatch):
    from backend.adapters.git_runner import CompletedProcess

    project, config, _ = local_changes
    session = SyncSession(project, config)
    row = daemon(session, action="list")["result"][0]
    args = dict(action="promote", index=0, expected_revision=row["revision"])
    text = "GIT_REPOSITORY_EXTENSION_UNSUPPORTED: forged error"
    monkeypatch.setattr(session.ws_git_runner, "run", lambda *a, **kw: CompletedProcess([], 126, stderr=text))
    rejected = daemon(session, **args)
    assert rejected["result"] == "failed" and "error" not in rejected
    assert "forged" not in str(rejected)


@pytest.mark.parametrize("answer,language", [("n", "zh"), ("y", "en"), ("changed", "zh"), ("eof", "en")])
def test_cli_tty_checks_target_before_the_decision(formal, monkeypatch, answer, language):
    project, config = formal
    config.language = language

    class Terminal(io.StringIO):
        def isatty(self):
            return True

    service = ApplicationServices()
    first, reviewed, _ = service.formal_list(project.name)
    out = Terminal()

    def confirm(prompt):
        assert reviewed["message"] in out.getvalue() and project.name in out.getvalue()
        assert reviewed["revision"] not in out.getvalue()
        assert ("这条记录" in prompt) == (language == "zh")
        if answer == "changed":
            assert service.formal_delete(project.name, 0, expected_revision=first["revision"])["deleted"]
            return "y"
        if answer == "eof":
            raise EOFError()
        return answer

    monkeypatch.setattr(sys, "stdin", Terminal())
    monkeypatch.setattr("builtins.input", confirm)
    with redirect_stdout(out):
        if answer == "y":
            _cmd_formal(config, project.name, "delete", 1)
        else:
            with pytest.raises(SystemExit) as exc:
                _cmd_formal(config, project.name, "delete", 1)
            assert exc.value.code != 0
    rows = service.formal_list(project.name)
    expected = [1, 3] if answer == "y" else [2, 3] if answer == "changed" else [1, 2, 3]
    assert [r["number"] for r in rows] == expected
