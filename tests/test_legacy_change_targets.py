"""Actual legacy list, confirmation and writer paths in disposable local repositories."""
from pathlib import Path
import subprocess

import pytest

from backend.core.application import ApplicationServices
from backend.core.config import Config, ConfigManager, ProjectConfig
from backend.core.sync_session import FormalCommit, SyncSession


def git(path, *args):
    return subprocess.run(
        ["git", "-C", str(path), *args], text=True, encoding="utf-8", check=True, capture_output=True,
    ).stdout.strip()


@pytest.fixture
def local_changes(git_repo):
    trial = git_repo.parent / "trial"
    release = git_repo.parent / "release"
    for other in (trial, release):
        git(git_repo, "clone", "--no-local", "--", str(git_repo), str(other))
        git(other, "config", "user.email", "local@example.invalid")
        git(other, "config", "user.name", "Offline")
    project = ProjectConfig(name="sample")
    project.workspace_path = str(git_repo)
    project.trial_path = str(trial)
    project.release.file_access.path = str(release)
    project.trial.last_known_head = git(trial, "rev-parse", "HEAD")
    hashes = []
    for key in ("first", "second"):
        (trial / key).write_text(key, encoding="utf-8")
        git(trial, "add", key)
        git(trial, "commit", "-m", "feat: " + key)
        hashes.append(git(trial, "rev-parse", "HEAD"))
    config = Config(projects=[project])
    ConfigManager.save(config)
    return project, config, hashes


def test_trial_application_lists_real_commits(local_changes):
    project, _, hashes = local_changes
    rows = ApplicationServices().trial_list(project.name)
    assert [item["hash"] for item in rows] == hashes
    assert all(item["timestamp"] for item in rows)


def test_relative_trial_uses_the_same_local_repository_for_review_and_fetch(local_changes, monkeypatch):
    project, config, hashes = local_changes
    source = Path(project.trial_path)
    monkeypatch.chdir(source.parent)
    project.trial_path = source.name
    ConfigManager.save(config)
    service = ApplicationServices()
    selected = service.trial_list(project.name)[0]
    assert selected["hash"] == hashes[0]
    assert service.trial_triage(project.name, 0, "promote", expected_revision=selected["revision"])["triaged"]
    assert git(project.workspace_path, "rev-parse", f"incoming/trial-{hashes[0][:8]}") == hashes[0]
    assert [item["hash"] for item in service.trial_list(project.name)] == hashes[1:]


def test_relative_trial_revision_cannot_follow_a_different_working_directory(local_changes, monkeypatch):
    project, config, hashes = local_changes
    source = Path(project.trial_path)
    moved = source.parent / "other"
    moved.mkdir()
    git(source, "clone", "--no-local", "--", str(source), str(moved / source.name))
    monkeypatch.chdir(source.parent)
    project.trial_path = source.name
    ConfigManager.save(config)
    service = ApplicationServices()
    original = service.trial_list(project.name)[0]
    monkeypatch.chdir(moved)
    assert service.trial_list(project.name)[0]["hash"] == original["hash"] == hashes[0]
    reply = service.trial_triage(project.name, 0, "discard", expected_revision=original["revision"])
    assert reply.get("stale") and not reply["triaged"]
    assert [item["hash"] for item in service.trial_list(project.name)] == hashes


def test_partial_trial_review_survives_a_fresh_command(local_changes):
    project, _, hashes = local_changes
    service = ApplicationServices()
    first = service.trial_list(project.name)[0]
    result = service.trial_triage(project.name, 0, "discard", expected_revision=first["revision"])
    assert result["triaged"]
    assert [item["hash"] for item in service.trial_list(project.name)] == hashes[1:]
    stale = service.trial_triage(project.name, 0, "promote", expected_revision=first["revision"])
    assert not stale["triaged"] and stale["stale"]
    assert [item["hash"] for item in service.trial_list(project.name)] == hashes[1:]
    assert not git(project.workspace_path, "branch", "--list", "incoming/*")


def test_promote_uses_selected_commit_without_touching_existing_remote(local_changes):
    project, _, hashes = local_changes
    git(project.workspace_path, "remote", "add", "trial", project.trial_path)
    head = git(project.workspace_path, "rev-parse", "HEAD")
    service = ApplicationServices()
    selected = service.trial_list(project.name)[0]
    result = service.trial_triage(project.name, 0, "promote", expected_revision=selected["revision"])
    assert result["triaged"]
    branch = "refs/heads/incoming/trial-" + hashes[0][:8]
    assert git(project.workspace_path, "rev-parse", branch) == hashes[0]
    assert git(project.workspace_path, "remote", "get-url", "trial") == project.trial_path
    assert git(project.workspace_path, "rev-parse", "HEAD") == head


def test_old_formal_selection_never_applies_to_the_row_that_slid_up(local_changes):
    project, config, _ = local_changes
    session = SyncSession(project, config)
    session.formal_commits = [FormalCommit(message=label, number=n, prefix="BOOK")
                              for n, label in enumerate(("first", "second", "third"), 1)]
    session.save_session()
    service = ApplicationServices()
    rows = service.formal_list(project.name)
    selected = rows[1]
    assert selected["message"] == "second"
    assert service.formal_delete(project.name, 0, expected_revision=rows[0]["revision"])["deleted"]
    previous = {"expected_revision": selected["revision"]}
    reply = service.formal_edit_message(project.name, selected["index"], "[BOOK-2] feat: edit second", **previous)
    current = service.formal_list(project.name)
    assert [r["message"] for r in current] == ["second", "third"]
    assert not reply["updated"] and reply["stale"]
    assert service.formal_delete(project.name, 1, **previous)["stale"]
    assert service.formal_dissolve(project.name, 1, **previous)["stale"]
    assert service.formal_delete(project.name, 0)["stale"]
    assert service.formal_delete(project.name, True, **previous)["deleted"] is False
    assert service.formal_edit_message(project.name, 0, "[BOOK-2] feat: reviewed",
                                       expected_revision=current[0]["revision"])["updated"]
    assert service.formal_delete(project.name, 0, expected_revision=current[0]["revision"])["stale"]
    assert [r["message"] for r in service.formal_list(project.name)] == ["[BOOK-2] feat: reviewed", "third"]


def test_trial_accept_picks_only_the_reviewed_change(local_changes):
    project, _, hashes = local_changes
    release = project.release.file_access.path
    git(release, "remote", "add", "trial", project.workspace_path)
    service = ApplicationServices()
    first = service.trial_list(project.name)[0]
    assert service.trial_triage(project.name, 0, "accept", expected_revision=first["revision"])["triaged"]
    assert git(release, "log", "-1", "--format=%s") == "feat: first"
    assert git(release, "remote", "get-url", "trial") == project.workspace_path
    assert git(release, "ls-files", "first", "second") == "first"
    assert [row["hash"] for row in service.trial_list(project.name)] == hashes[1:]
    assert service.formal_list(project.name)[0]["is_incoming"]


def test_trial_head_moving_after_review_does_not_acknowledge_unseen_change(local_changes):
    project, config, _ = local_changes
    session = SyncSession(project, config)
    assert len(session.step_check_trial()) == 2
    assert session.step_triage_incoming(0, "discard")
    trial = project.trial_path
    git(trial, "commit", "--allow-empty", "-m", "feat: third")
    assert session.step_triage_incoming(1, "discard")
    rows = ApplicationServices().trial_list(project.name)
    assert [row["message"] for row in rows] == ["feat: third"]
