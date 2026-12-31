"""The optional acceleration boundary must preserve every visible diff record."""
import difflib
import random
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend.core import native_diff, text_diff


def _lines(n=1200):
    return [f"section {i} 事项 😀\r\n" for i in range(n)]


@pytest.fixture
def native(monkeypatch):
    path = native_diff.installed_path()
    if not path.is_file():
        pytest.skip("Build scripts/build_sandbox_native.py for native equivalence")
    lib = native_diff.DiffLibrary(path)
    monkeypatch.setattr(native_diff, "_loaded", lib)
    monkeypatch.setattr(native_diff, "_disabled", False)
    return lib


def _compare(left, right, term="\n"):
    args = dict(fromfile="a/资料", tofile="b/资料", lineterm=term)
    expected = list(difflib.unified_diff(left, right, **args))
    assert list(text_diff.unified_diff(left, right, **args)) == expected


def test_no_native_call_for_small_disjoint_oversize_or_whole_eol_changes(monkeypatch):
    def unexpected(*args):
        pytest.fail("non-local edit crossed the native boundary")
    monkeypatch.setattr(native_diff, "matching_blocks", unexpected)
    a = _lines()
    _compare(a, a.copy())
    _compare(a, [])
    _compare(a[:200], a[1:201])
    _compare(a, ["changed\n"] * len(a))
    _compare(a, [line.replace("\r\n", "\n") for line in a])
    n = native_diff.MAX_LINES + 1
    _compare(["popular"] * n, ["popular"] * (n - 1) + ["!"])


def test_large_insertions_and_deletions_still_use_the_common_end(native, monkeypatch):
    left = _lines(3000)
    right = ["inserted\n"] * 413 + left
    calls = []
    match = native.matches

    def record(a, b):
        calls.append((len(a), len(b)))
        return match(a, b)

    monkeypatch.setattr(native, "matches", record)
    _compare(left, right)
    _compare(right, left)
    assert calls == [(3000, 3413), (3413, 3000)]


def test_missing_and_incompatible_modules_keep_python_output(monkeypatch, tmp_path_factory):
    from backend.core import native_sandbox
    prior = list(native_sandbox._failed_loads)
    left = _lines()
    right = left[5:]
    for path in (tmp_path_factory / "missing", native_sandbox.installed_path()):
        monkeypatch.setattr(native_diff, "installed_path", lambda: path)
        monkeypatch.setattr(native_diff, "_loaded", None)
        monkeypatch.setattr(native_diff, "_disabled", False)
        _compare(left, right)
        assert native_diff._disabled and native_diff._loaded is None
        assert native_diff.implementation_identity() is None
    assert native_sandbox._failed_loads == prior


def test_diff_artifact_is_bound_to_the_host_implementation(native, monkeypatch):
    from backend.core import implementation_identity
    import hashlib
    assert native_diff.implementation_identity()["sha256"] == hashlib.sha256(
        native_diff.installed_path().read_bytes()).hexdigest()
    first = implementation_identity.runtime_implementation_digest()
    monkeypatch.setattr(native_diff, "implementation_identity", lambda: None)
    assert first != implementation_identity.runtime_implementation_digest()


@pytest.mark.parametrize("bad", [
    [], [(0, 0, 5)], [(7, 7, 4000), (1200, 1200, 0)],
    [(6, 2, 7), (1200, 1200, 0)], [(0, 0, 0), (1200, 1200, 0)],
    [(1, 1, 5), (3, 3, 4), (1200, 1200, 0)],
])
def test_malformed_matches_fall_back_before_any_header(bad, monkeypatch):
    def broken(a, m, b, n, destination, capacity):
        for i, block in enumerate(bad):
            destination[3*i:3*i+3] = block
        return len(bad)
    wrapper = native_diff.DiffLibrary.__new__(native_diff.DiffLibrary)
    wrapper._blocks = broken
    monkeypatch.setattr(native_diff, "_loaded", wrapper)
    monkeypatch.setattr(native_diff, "_disabled", False)
    a = _lines()
    b = a.copy()
    b[85] = "replacement"
    _compare(a, b)
    assert native_diff._disabled


def test_blocks_match_python_on_repetition_popularity_ties_and_unicode(native):
    rng = random.Random(1821)
    for n in [1, 2, 17, 199, 200, 201, 300, 1024, 2048]:
        for cardinality in [1, 2, 8, 71, 289]:
            a = [str(rng.randrange(cardinality)) for _ in range(n)]
            b = a.copy()
            for _ in range(7):
                start = rng.randrange(len(b) + 1)
                b[start:start + rng.randrange(4)] = ["多行💡"] * rng.randrange(3)
            if b:
                assert native.matches(a, b) == difflib.SequenceMatcher(None, a, b).get_matching_blocks()


def test_file_edit_reuses_one_match_and_preserves_raw_excerpts(native, monkeypatch, tmp_path_factory):
    import hashlib
    from backend.core.knowledge.excerpts import changed_excerpts
    from backend.core.tools.workspace_tools import edit_file
    workspace = tmp_path_factory
    path = workspace / "例子.ts"
    rows = _lines(2050)
    for i in range(89, 2049, 132):
        rows[i] = "target line\r\n"
    rows[-1] = "tail"
    before = "".join(rows)
    after = before.replace("target line", "replacement")
    path.write_bytes(before.encode())
    sha = hashlib.sha256(after.encode()).hexdigest()
    reference = changed_excerpts(path.name, before, after, sha)
    calls = []
    real = native.matches

    def observe(a, b):
        calls.append(len(a))
        return real(a, b)

    monkeypatch.setattr(native, "matches", observe)
    receipt = edit_file({"_workspace": str(workspace), "path": path.name,
                         "old_string": "target line", "new_string": "replacement", "replace_all": True})
    assert "error" not in receipt and receipt["after_sha256"] == sha
    assert path.read_bytes() == after.encode()
    assert len(reference) == 12 and receipt["knowledge_excerpts"] == reference
    assert calls == [2050]


def test_native_opcodes_remain_whole_after_grouping_and_obey_excerpt_limits(native):
    from backend.core.knowledge.excerpts import changed_excerpts
    a = _lines()
    b = a.copy()
    b[30] = "new\n"
    b[51:83] = []
    b[-1:] = ["changed", "tail"]
    view = text_diff.LineDiff(a, b)
    assert list(view.records("a", "b"))
    assert view.opcodes() == difflib.SequenceMatcher(None, a, b).get_opcodes()
    before, after = "".join(a), "".join(b)
    args = ("a", before, after, "digest")
    # "changed" and "tail" form one physical line. An unbound view with
    # those entries split apart must not supply source coordinates.
    assert not view.covers(before, after)
    assert changed_excerpts(*args, view) == changed_excerpts(*args)
    matching = text_diff.LineDiff.from_text(before, after)
    assert matching.covers(before, after)
    assert list(matching.records("a", "b"))
    assert changed_excerpts(*args, matching) == changed_excerpts(*args)
    stale = text_diff.LineDiff.from_text(before, before)
    assert changed_excerpts(*args, stale) == changed_excerpts(*args)
    large = _lines(6001)
    assert changed_excerpts("a", "".join(large), "".join(large), "digest",
                            text_diff.LineDiff.from_text("".join(large), "".join(large))) == []


def test_concurrent_native_calls_and_patch_layout(native, monkeypatch):
    calls = []
    real = native.matches

    def record(a, b):
        calls.append((len(a), len(b)))
        return real(a, b)
    monkeypatch.setattr(native, "matches", record)

    def edit(i):
        a = _lines(3000 + i)
        b = a.copy()
        b[:3] = ["start\n"]
        b[100:101] = ["first", "second\r\n"]
        b[110:115] = []
        b[-1] = "end"
        _compare(a, b, "\n" if i % 2 else "")
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(edit, range(10)))
    assert len(calls) == 10 and not native_diff._disabled


def test_edit_preview_comparison_and_context_share_matcher(native, monkeypatch, tmp_path_factory):
    from backend.core.tools.workspace_tools import _text_diff
    from backend.core.operations.scan import get_file_diff
    from backend.core.operations.models import FileEntry
    from backend.core.loop.context_store import ContextObjectStore
    from backend.core.loop.session import AgentSession

    seen = []
    real = native.matches

    def record(a, b):
        seen.append(len(a))
        return real(a, b)
    monkeypatch.setattr(native, "matches", record)
    a = _lines()
    b = a.copy()
    a[-1], b[-1] = "old", "new"
    before, after = "".join(a), "".join(b)
    expected = difflib.unified_diff(a, b, fromfile="a/test.txt", tofile="b/test.txt")
    assert _text_diff("test.txt", before, after) == "".join(
        line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in expected)
    large = list(b)
    large[40] = "界" * 101000 + "\n"
    assert _text_diff("test.txt", before, "".join(large)).endswith("\n[diff truncated by Host]\n")
    workspace, backup = tmp_path_factory / "ws", tmp_path_factory / "bk"
    workspace.mkdir()
    backup.mkdir()
    for directory, text in ((workspace, after), (backup, before)):
        (directory / "test.txt").write_bytes(text.encode())
    expected = difflib.unified_diff(before.replace("\r\n", "\n").splitlines(True),
                                   after.replace("\r\n", "\n").splitlines(True),
                                   fromfile="a/test.txt", tofile="b/test.txt")
    assert get_file_diff(workspace, backup, FileEntry("test.txt", "modified")) == "".join(expected)

    store = ContextObjectStore(tmp_path_factory)
    session = AgentSession()
    first = store.put("doc/notes", before, media_type="text/plain")
    store.materialize(session, first["latest"])
    second = store.put("doc/notes", after, media_type="text/plain")
    change = store.materialize(session, second["latest"])
    assert change["mode"] == "diff"
    assert change["content"] == "\n".join(difflib.unified_diff(
        before.splitlines(), after.splitlines(), fromfile=first["digest"],
        tofile=second["digest"], lineterm=""))
    assert seen == [1200] * 4 and not native_diff._disabled
