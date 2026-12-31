"""Use real repositories and the checked Formal entry for uncommitted content."""
import subprocess

from backend.core.config import Config, ConfigManager
from tests.test_publish_commands import setup, call, git
from tests.test_publish_formal import command, protocol
from backend.core.storage import close_owned_storage


def selected(setup, *, request="snapshot", paths=None, source=None):
    services, project, repo = setup
    source = source or services.invoke("publish.workspace", {"project": project.name, "include_changes": True})
    return call(setup, "prepare", request, source_role="workspace", source_ref=source["source_ref"],
                target_role="workspace", destination="formal", base_oid=source["base_oid"],
                target_branch="publish/formal", owner="maintainer", title="feat: selected files",
                test_target="test_selected.py", paths=paths or ["test_selected.py"])


def seed(repo):
    (repo / "test_selected.py").write_bytes(b"def test_ok():\n    assert True\n")
    (repo / "not-selected.txt").write_bytes(b"leave this alone\n")


def test_unborn_selected_root_empty_diff_and_restart(setup, monkeypatch):
    services, project, active = setup
    repo = active.parent / "empty"
    repo.mkdir()
    git(repo, "init", "-b", "unborn")
    git(repo, "config", "user.name", "Local Tester")
    git(repo, "config", "user.email", "local@example.invalid")
    project.workspace_path = str(repo)
    ConfigManager.save(Config(projects=[project]))
    setup = services, project, repo
    seed(repo)
    git(repo, "add", "not-selected.txt")
    before = git(repo, "ls-files", "--stage")
    assert services.invoke("publish.workspace", {"project": project.name})["commits"] == []
    item = selected(setup)
    assert "item" in item, item
    item = item["item"]
    assert item["plan"]["parents"] == [] and item["plan"]["expected_target_oid"] is None
    assert "publish/formal" not in git(repo, "branch", "--list")
    preview = services.invoke("publish.preview_diff", {"project": project.name, "item_id":item["id"],"binding":item["binding"]})
    assert "+def test_ok()" in preview["text"] and "not-selected" not in preview["text"]
    assert command(setup, "execute", item)["error"] == "PUBLISH_CHECKS_REQUIRED"
    protocol(monkeypatch)
    checked = command(setup, "verify", item)
    assert "item" in checked, checked
    result = command(setup, "execute", checked["item"], "after-check")
    assert result["item"]["status"] == "integrated"
    assert git(repo, "show", "-s", "--format=%P", "publish/formal") == ""
    assert git(repo, "ls-tree", "--name-only", "publish/formal") == "test_selected.py"
    assert git(repo, "ls-files", "--stage") == before
    assert (repo / "not-selected.txt").read_bytes() == b"leave this alone\n"
    assert git(repo, "symbolic-ref","HEAD") == "refs/heads/unborn"
    close_owned_storage()
    formal = services.invoke("publish.workspace", {"project":project.name})["formal_commits"][0]
    assert formal["parents"] == [] and formal["oid"] == git(repo,"rev-parse","publish/formal")


def test_selected_snapshot_stale_and_unselected_change(setup, monkeypatch):
    services, project, repo = setup
    seed(repo)
    original = services.invoke("publish.workspace", {"project":project.name,"include_changes":True})
    assert set(r["path"] for r in original["files"]) == {"not-selected.txt","test_selected.py"}
    (repo / "test_selected.py").write_bytes(b"changed\n")
    assert selected(setup,source=original)["error"] == "PUBLISH_SNAPSHOT_CHANGED"
    seed(repo)
    item = selected(setup, request="new")["item"]
    (repo / "not-selected.txt").write_bytes(b"later\n")
    protocol(monkeypatch)
    verified = command(setup,"verify",item)["item"]
    (repo / "test_selected.py").write_bytes(b"changed again\n")
    assert command(setup,"execute",verified)["error"] == "PUBLISH_SNAPSHOT_CHANGED"
    assert "publish/formal" not in git(repo,"branch","--list")


def test_selected_deletion_excludes_ignored_and_protected_content(setup):
    services, project, repo = setup
    seed(repo)
    (repo / "README.md").unlink()
    (repo / ".gitignore").write_text("ignored.txt\n")
    (repo / "ignored.txt").write_text("ignored")
    found = services.invoke("publish.workspace", {"project":project.name,"include_changes":True})
    assert all(r["path"]!="ignored.txt" and not r["path"].startswith(".gitgo/") for r in found["files"])
    item = selected(setup,paths=["README.md","test_selected.py"])["item"]
    assert git(repo,"ls-tree","--name-only",item["plan"]["tree_oid"]) == "test_selected.py"
    assert selected(setup,request="outside",paths=["../other"])["error"] == "PUBLISH_INVALID_SELECTION"


def test_working_secret_does_not_create_an_unreachable_blob(setup):
    _, _, repo = setup
    seed(repo)
    token = "ghp_" + "x" * 36
    (repo / "test_selected.py").write_bytes(f'token = "{token}"\n'.encode())
    oid = git(repo, "hash-object", "test_selected.py")
    result = selected(setup)
    assert result["error"] in {"PUBLISH_SELECTION_FILTERED", "PUBLISH_PRIVACY_BLOCKED"}, result
    assert token not in str(result)
    assert subprocess.run(["git", "-C", str(repo), "cat-file", "-e", oid], capture_output=True).returncode != 0


def test_recreated_after_staged_delete_uses_disk_and_preserves_index(setup):
    _, _, repo = setup
    seed(repo)
    git(repo, "rm", "README.md")
    (repo / "README.md").write_bytes(b"worktree version\n")
    item = selected(setup, paths=["README.md", "test_selected.py"])["item"]
    assert git(repo, "show", item["plan"]["tree_oid"] + ":README.md") == "worktree version"
    assert git(repo, "ls-files", "README.md") == ""
