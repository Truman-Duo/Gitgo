"""Read-only identity lookup must agree with creation without launching Git."""
from pathlib import Path
from backend.core.storage import get_storage,resolve_existing_storage_paths


def test_nested_directory_resolves_existing_git_owner_without_process_or_writes(git_repo,monkeypatch):
    from backend.core.storage import paths
    store=get_storage(git_repo);nested=git_repo/"nested/deeper";nested.mkdir(parents=True)
    def forbidden(*a,**k):raise AssertionError("read-only identity lookup spawned Git")
    monkeypatch.setattr(paths.subprocess,"run",forbidden)
    found=resolve_existing_storage_paths(nested)
    assert found is not None and found.project_id==store.paths.project_id
    assert not (nested/".gitgo").exists()


def test_nearest_nested_git_boundary_does_not_adopt_outer_identity(git_repo):
    from backend.adapters.local_git_runner import LocalGitRunner
    outer=get_storage(git_repo);inner=git_repo/"inner";inner.mkdir()
    assert LocalGitRunner(inner).run(["init"]).returncode==0
    deep=inner/"deep";deep.mkdir()
    assert resolve_existing_storage_paths(deep) is None
    own=get_storage(inner)
    assert own.paths.project_id!=outer.paths.project_id
    assert resolve_existing_storage_paths(deep).project_id==own.paths.project_id


def test_explicit_local_identity_keeps_precedence_over_git_ancestor(git_repo):
    import uuid
    outer=get_storage(git_repo);nested=git_repo/"local";nested.mkdir();meta=nested/".gitgo";meta.mkdir()
    identity=str(uuid.uuid4());(meta/"project-id").write_text(identity,encoding="ascii")
    assert resolve_existing_storage_paths(nested).project_id==identity
    assert identity!=outer.paths.project_id


def test_new_project_identity_and_scope_ignore_foreign_git_environment(git_repo, tmp_path_factory, monkeypatch):
    import subprocess
    from backend.core.storage.paths import resolve_storage_paths
    from backend.core.storage.scope import assess_repository_scope
    foreign = get_storage(git_repo)
    target = tmp_path_factory / "unrelated-project"
    target.mkdir()
    subprocess.run(["git", "init", str(target)], check=True, capture_output=True, timeout=15)
    monkeypatch.setenv("GIT_DIR", str(git_repo / ".git"))
    monkeypatch.setenv("GIT_WORK_TREE", str(git_repo))
    own = resolve_storage_paths(target, state_home=tmp_path_factory / "isolated-state")
    assert own.project_id != foreign.paths.project_id
    assert (target / ".git/gitgo/project-id").read_text().strip() == own.project_id
    scope = assess_repository_scope(target)
    assert scope.allowed and scope.git_root == target.resolve()


def test_project_id_is_complete_before_the_name_is_visible(tmp_path_factory, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import contextmanager
    from threading import Event, current_thread
    from backend.core.storage import paths

    workspace = tmp_path_factory / "cold-project"
    workspace.mkdir()
    opened, release = Event(), Event()
    original = paths.os.fdopen

    @contextmanager
    def paused_writer(*args, **kwargs):
        with original(*args, **kwargs) as handle:
            if current_thread().name.startswith("first-project") and kwargs.get("encoding") == "ascii":
                opened.set()
                assert release.wait(10)
            yield handle

    monkeypatch.setattr(paths.os, "fdopen", paused_writer)
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="first-project") as pool:
        first = pool.submit(paths._ensure_project_id, workspace)
        try:
            assert opened.wait(10)
            second = paths._ensure_project_id(workspace)
        finally:
            release.set()
        assert first.result(timeout=10) == second
    assert paths._ensure_project_id(workspace) == second
    assert [p.name for p in (workspace / ".gitgo").iterdir()] == ["project-id"]


def test_invalid_existing_identity_is_never_replaced(tmp_path_factory):
    import pytest
    from backend.core.storage import paths

    root = tmp_path_factory / "incomplete"
    identity = root / ".gitgo" / "project-id"
    identity.parent.mkdir(parents=True)
    identity.write_bytes(b"")
    with pytest.raises(RuntimeError, match="Invalid Gitgo project identity"):
        paths._ensure_project_id(root)
    assert identity.read_bytes() == b""


def test_identity_read_during_windows_rename_waits_for_the_same_winner(tmp_path_factory, monkeypatch):
    from backend.core.storage import paths

    workspace = tmp_path_factory / "busy-identity"
    workspace.mkdir()
    winner = paths._ensure_project_id(workspace)
    identity = workspace / ".gitgo" / "project-id"
    original = Path.read_text
    reads = []

    def busy(path, *args, **kwargs):
        if path == identity:
            reads.append(path)
            if len(reads) == 1:
                error = PermissionError("rename in progress")
                error.winerror = 32
                raise error
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", busy)
    assert paths._ensure_project_id(workspace) == winner
    assert reads == [identity, identity]


def test_disappearing_journal_is_distinct_from_a_redirect(tmp_path_factory, monkeypatch):
    import pytest
    from backend.core.storage import paths

    root = tmp_path_factory / "state"
    root.mkdir()
    journal = root / "state.sqlite3-journal"
    journal.touch()
    original = Path.resolve

    def disappearing(path, *args, **kwargs):
        if path == journal:
            if kwargs.get("strict"):
                journal.unlink()
                raise FileNotFoundError()
            return root / "partial" / journal.name
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", disappearing)
    paths.validate_storage_location(root)
    assert not journal.exists()
    symlink = Path.is_symlink
    journal.touch()
    monkeypatch.setattr(Path, "is_symlink", lambda p: p == journal or symlink(p))
    with pytest.raises(paths.StorageLocationConflict, match="dangling link"):
        paths.validate_storage_location(root)


def test_disappearing_journal_can_leave_an_extended_windows_path(tmp_path_factory, monkeypatch):
    import os
    import pytest
    from backend.core.storage import paths

    if os.name != "nt":
        pytest.skip("Windows extended path resolution")
    root = tmp_path_factory.resolve()
    journal = root / "state.sqlite3-journal"
    journal.touch()
    original = Path.resolve
    extended = Path("\\\\?\\" + str(root))
    assert root.samefile(extended)

    def disappearing(path, *args, **kwargs):
        result = original(path, *args, **kwargs)
        if path == journal:
            assert kwargs["strict"]
            # Windows resolved the entry, then SQLite retired it before
            # Python could confirm that the short spelling was equivalent.
            journal.unlink()
            return extended / result.name
        return result

    monkeypatch.setattr(Path, "resolve", disappearing)
    paths.validate_storage_location(root)
    assert not journal.exists()


def test_extended_windows_family_requires_the_same_directory_identity(tmp_path_factory, monkeypatch):
    import os
    import pytest
    from backend.core.storage import paths

    if os.name != "nt":
        pytest.skip("Windows extended path resolution")
    root = tmp_path_factory.resolve()
    other = root / "different"
    other.mkdir()
    db = root / "observability.sqlite3"
    db.touch()
    extended = Path("\\\\?\\" + str(root))
    original_resolve, original_stat = Path.resolve, Path.stat

    def different_view(path, *args, **kwargs):
        if path == db:
            return extended / db.name
        return original_resolve(path, *args, **kwargs)

    def different_id(path, *args, **kwargs):
        return original_stat(other if path == extended else path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", different_view)
    monkeypatch.setattr(Path, "stat", different_id)
    with pytest.raises(paths.StorageLocationConflict, match="redirected or split"):
        paths.validate_storage_location(root)
