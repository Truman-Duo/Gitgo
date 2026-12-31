"""An approved command can inspect the index without giving a shell its .git."""
import subprocess
import sys

import pytest

from tests.test_workspace_candidate_service import make
from tests.test_native_sandbox import isolated_python, linux_box  # noqa: F401
from tests.native_source_runtime import workspace_native_launcher  # noqa: F401


@pytest.mark.skipif(sys.platform not in {"win32", "linux"}, reason="Protected Git index backend required")
def test_real_isolated_index_and_followup(tmp_path_factory, request):
    if sys.platform == "win32":
        request.getfixturevalue("workspace_native_launcher")
        ws = tmp_path_factory
    else:
        ws, _ = request.getfixturevalue("linux_box")
    (ws / "src").mkdir()
    (ws / "src/例 子.py").write_bytes(b"x = 1\n")
    (ws / "src/draft.js").write_bytes(b"test\n")
    (ws / "outside.txt").write_bytes(b"other\n")
    subprocess.run(["git", "init", "-q"], check=True, cwd=ws)
    subprocess.run(["git", "add", "--", "src/例 子.py", "outside.txt"], check=True, cwd=ws)
    saved = (ws / ".git/index").read_bytes()
    _, call = make(ws)
    result = call({"argv": ["git", "ls-files", "src"], "cwd": "."})
    assert not result.is_error, result.formatted
    assert result.data["stdout"] == "src/例 子.py\n"
    assert result.data["stderr"] == "" and result.data["exit_code"] == 0
    assert result.data["command_result"]["host_shortcut"] == "protected_git_inventory"
    assert result.receipt["command_completed"] and result.receipt["output_publication"] == "not_required"
    assert result.receipt["runtime_cleanup"]["complete"]
    assert result.data["candidate_render"]["access_retired"]
    assert (ws / ".git/index").read_bytes() == saved
    subprocess.run(["git", "add", "--", "src/draft.js"], check=True, cwd=ws)
    again = call({"argv": ["git", "ls-files", "src"], "cwd": "."}, 1)
    assert not again.is_error, again.formatted
    assert again.data["stdout"].splitlines() == ["src/draft.js", "src/例 子.py"]
    assert again.data["candidate_source"] == "generated"
    private = call({"argv": ["python", "-c", "from pathlib import Path; print(Path('.git').exists())"]}, 2)
    assert not private.is_error, private.formatted
    assert private.data["stdout"].strip() == "False"


def _image():
    from backend.core.tools.workspace_projection import WorkspaceImage
    return WorkspaceImage(tuple((name, b"", 0o644) for name in ("src/a b", "src/例", "src/-q", "src2/c")), ("src", "src2"))


def test_paths_are_local_selectors_not_arguments_to_git(tmp_path_factory, monkeypatch):
    from backend.core.loop.git_inventory import command_inventory
    from backend.core.loop.worktree import AgentWorktreeManager
    calls = []

    def read(root, *args, **kw):
        calls.append((root, args, kw))
        return "src/a b\0src/-q\0src/例\0src/.GITGO/index\0src2/c\0".encode()

    monkeypatch.setattr(AgentWorktreeManager, "_git_bytes", read)
    args = {"argv": ["git", "ls-files", "-z", "--cached", "--", "a b", "-q"], "cwd": "src"}
    assert command_inventory(tmp_path_factory, _image(), args, 2) == {"names": ["a b", "-q"], "nul": True}
    assert calls == [(tmp_path_factory, ("ls-files", "-z", "--cached"), {"timeout_seconds": 2})]
    args = {"argv": ["git", "ls-files", "--others", "--exclude-standard", "./src/"]}
    assert command_inventory(tmp_path_factory, _image(), args, 120)["names"] == ["src/a b", "src/-q", "src/例"]
    assert calls[-1] == (tmp_path_factory, ("ls-files", "-z", "--others", "--exclude-standard"), {"timeout_seconds": 12})
    args = {"argv": ["git", "ls-files", "--", "src2"]}
    assert command_inventory(tmp_path_factory, _image(), args, 10)["names"] == ["src2/c"]
    for suffix in ("/", "/.", "/./"):
        args = {"argv": ["git", "ls-files", "src/a b" + suffix]}
        assert command_inventory(tmp_path_factory, _image(), args, 10)["names"] == []
        args["argv"].append("src/a b")
        assert command_inventory(tmp_path_factory, _image(), args, 10)["names"] == ["src/a b"]


@pytest.mark.parametrize("cwd", [None, "", 1, "src/a b", "../", "x\0x", ".git"])
def test_invalid_working_directory_is_denied_before_index_access(cwd, tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    from backend.core.sandbox import SandboxDenied
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: pytest.fail("unexpected privileged lookup"))
    with pytest.raises(SandboxDenied):
        git_inventory.command_inventory(tmp_path_factory, _image(), {"argv": ["git", "ls-files"], "cwd": cwd}, 5)


@pytest.mark.parametrize("arg", ["--", "--format=%(objectname)", "--stage", "--recurse-submodules",
    "--others", ":/", ":(glob)**", "*.py", "../x", "src/../outside", "C:/outside", "/absolute",
    "src/.GiT", "src/.gitgo/index", "src/.git. ", "src\\..\\outside", "bad\0arg", ""])
def test_out_of_scope_arguments_never_reach_git(arg, tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    from backend.core.sandbox import SandboxDenied
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: pytest.fail("unsupported query reached Git"))
    argv = ["git", "ls-files", arg]
    if arg == "--":
        argv.append("../escape")
    with pytest.raises(SandboxDenied):
        git_inventory.command_inventory(tmp_path_factory, _image(), {"argv": argv}, 10)


def test_inventory_does_not_generalize_to_shell_or_governed_writes(tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: pytest.fail("unexpected privileged lookup"))
    for argv in (["git", "reset"], ["git", "-c", "status.x=1", "ls-files"],
                 ["./git", "ls-files"], ["python", "ls-files"]):
        assert git_inventory.command_inventory(tmp_path_factory, _image(), {"argv": argv}, 10) is None


def test_metadata_cannot_export_paths_from_another_checkout(tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    from backend.core.sandbox import SandboxDenied
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: ["src/a b", "src/not-in-this-project"])
    with pytest.raises(SandboxDenied) as failure:
        git_inventory.command_inventory(tmp_path_factory, _image(), {"argv": ["git", "ls-files", "src"]}, 10)
    assert "not-in-this-project" not in str(failure.value)


def test_index_only_change_before_publication_withholds_stale_output(tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    from tests.test_workspace_candidate_service import fake_producer
    ws = tmp_path_factory
    (ws / "seen").write_bytes(b"known")
    samples = iter([["seen"], [], [], []])
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: next(samples))
    output = {"stdout": "seen\n", "exit_code": 0, "success": True}
    calls = fake_producer(monkeypatch, ws, output=output)
    _, call = make(ws)
    result = call({"argv": ["git", "ls-files"]})
    assert result.is_error and result.data["error"] == "FILE_CHANGED"
    assert not result.receipt["command_completed"]
    assert "stdout" not in result.data and not result.data["command_result"]
    assert not result.data.get("candidate_ref")
    output["stdout"] = ""
    fresh = call({"argv": ["git", "ls-files"]}, 1)
    assert not fresh.is_error and len(calls) == 2 and fresh.data["stdout"] == ""


def test_index_names_withheld_if_confirmation_raises(tmp_path_factory, monkeypatch):
    from backend.core.loop import git_inventory
    from backend.core.loop.workspace_candidate_runtime import WorkspaceCandidateRuntime
    from tests.test_workspace_candidate_service import fake_producer
    ws = tmp_path_factory
    (ws / "seen").write_bytes(b"known")
    monkeypatch.setattr(git_inventory, "git_names", lambda *a, **kw: ["seen"])
    fake_producer(monkeypatch, ws, output={"stdout": "seen\n", "exit_code": 0, "success": True})
    _, call = make(ws)
    def fail(*args):
        raise OSError("Index confirmation unavailable")
    monkeypatch.setattr(WorkspaceCandidateRuntime, "_commit", fail)
    result = call({"argv": ["git", "ls-files"]})
    assert result.is_error and not result.data.get("candidate_ref")
    assert not result.receipt["command_completed"] and not result.data["command_result"]
    assert "stdout" not in result.data


def test_unavailable_git_has_no_private_cwd_or_unrestricted_fallback(tmp_path_factory, monkeypatch):
    from backend.core.loop.worktree import AgentWorktreeManager, WorktreeError
    from tests.test_workspace_candidate_service import fake_producer

    def fail(*args, **kwargs):
        raise WorktreeError("private path never sent to a provider")

    monkeypatch.setattr(AgentWorktreeManager, "_git_bytes", fail)
    calls = fake_producer(monkeypatch, tmp_path_factory)
    _, call = make(tmp_path_factory)
    result = call({"argv": ["git", "ls-files"]})
    assert not calls and result.is_error and result.data["error"] == "GIT_BOUNDARY_UNAVAILABLE"
    assert "private path" not in result.formatted
