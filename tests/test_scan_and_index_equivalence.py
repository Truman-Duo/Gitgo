"""Observable results of the local scan and the two read-only indexes."""
from __future__ import annotations

import hashlib
from contextlib import nullcontext
from types import SimpleNamespace

import pytest

from backend.adapters.file_adapter import _hash_file
from backend.adapters.local_file_adapter import LocalFileAdapter
from backend.core.operations.scan import scan_workspace
from backend.core.operations.utils import _compile_excludes
from backend.core.storage import StorageRuntime
from backend.core.storage.experience_index import SearchTerms, lexical_score
from backend.core.storage.repositories.trace_index import _page_spans


def test_local_scan_preserves_paths_pruning_order_and_adapter_overrides(tmp_path_factory):
    base = tmp_path_factory
    for name in ("文档.txt", "dir/keep.tmp", "dir/drop.tmp", "dir/sub/yes.txt",
                 "dir/.git/internal", ".git/internal", "deny.txt"):
        path = base / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(name, encoding="utf-8")
    patterns = ["*.tmp", "!keep.tmp"]
    expected = sorted(["./文档.txt", "./deny.txt", "dir/keep.tmp", "dir/sub/yes.txt"])
    assert scan_workspace(base, patterns) == expected

    class Restricted(LocalFileAdapter):
        def walk(self, top=""):
            for current, dirs, files in super().walk(top):
                if "sub" in dirs:
                    dirs.remove("sub")
                yield current, dirs, files

        def is_symlink(self, path):
            return path.endswith("deny.txt") or super().is_symlink(path)

    assert scan_workspace(file_adapter=Restricted(base), exclude_patterns=patterns) == [
        "./文档.txt", "dir/keep.tmp",
    ]


@pytest.mark.parametrize(("rules", "name", "excluded"), [
    (["folder/", "!*.tmp"], "folder/item.tmp", False),
    (["folder/", "!*.tmp", "item.tmp"], "folder/item.tmp", True),
    (["!folder/", "*.tmp"], "folder/item.tmp", True),
    (["folder/", "!item.tmp", "folder/"], "folder/item.tmp", True),
    (["folder/", "!/folder/item.tmp"], "outer/folder/item.tmp", True),
    (["folder/", "!/folder/item.tmp"], "folder/item.tmp", False),
    (["folder/**", "!**/keep.txt"], "folder/nested/keep.txt", False),
    ([".gitgo/", ".env", ".env.*"], "nested/.env.local", True),
    ([".gitgo/", ".env", ".env.*"], "nested/.gitgo/file", True),
    ([".gitgo/", ".env", ".env.*"], "nested/.gitgo-other/file", False),
])
def test_prepared_scan_preserves_last_matching_rule(rules, name, excluded):
    assert _compile_excludes(rules)(name) is excluded


def test_local_walk_allows_directory_pruning_before_descent(tmp_path_factory):
    (tmp_path_factory / "private").mkdir()
    (tmp_path_factory / "private" / "ignored").touch()
    tree = LocalFileAdapter(tmp_path_factory).walk_unlinked()
    _, dirs, _ = next(tree)
    dirs.clear()
    assert list(tree) == []


def test_local_scan_skips_link_entries_without_querying_their_targets(tmp_path_factory, monkeypatch):
    adapter = LocalFileAdapter(tmp_path_factory)
    link = SimpleNamespace(name="outside", is_symlink=lambda: True,
                           is_dir=lambda: pytest.fail("link target must not be queried"))
    file = SimpleNamespace(name="inside", is_symlink=lambda: False, is_dir=lambda: False)
    with monkeypatch.context() as patch:
        patch.setattr("os.scandir", lambda path: nullcontext([link, file]))
        assert scan_workspace(file_adapter=adapter) == ["./inside"]


@pytest.mark.parametrize("size", [0, 4096, 262143, 262144, 262145, 8 * 1024 * 1024 + 1])
def test_raw_digest_matches_all_input_bytes(tmp_path_factory, size):
    data = (b"\r\n\x00\xff" * ((size + 3) // 4))[:size]
    path = tmp_path_factory / "data.bin"
    path.write_bytes(data)
    assert _hash_file(path) == hashlib.sha256(data).hexdigest()


@pytest.mark.parametrize(("text", "query", "count"), [
    ("abcregion regional", "region", 0),
    ("regional region REGION", "region", 1),
    ("x_key_id", "key", 1),
    ("ＡＢＣ中文abc", "abc 中文", 2),
    ("Straße check", "strasse", 1),
    ("检查任务 任务", "任务 任务", 1),
    ("ab the where", "ab the where", 0),
    ("word219 word2 中文", "word0 word1 word2 word3 word4 word5 word6 word7 word8 中文", 2),
])
def test_word_boundaries_are_the_same_for_prepared_and_single_searches(text, query, count):
    assert lexical_score(text, query) == SearchTerms(query).lexical_score(text) == count


def test_label_score_depends_on_depth_and_current_question():
    terms = SearchTerms("release check")
    hint = {"path": ["release check", "unrelated"], "aliases": [], "relation": ""}
    assert terms.index_score([hint]) == 1
    hint["aliases"] = ["release check"]
    assert terms.index_score([hint]) == 5
    assert SearchTerms("other material").index_score([hint]) == 0
    assert SearchTerms("", "release check").index_score([hint]) == 5


def test_sparse_trace_cursor_on_either_side_of_a_block(tmp_path_factory):
    workspace = tmp_path_factory / "workspace"
    workspace.mkdir()
    with StorageRuntime(workspace, state_home=tmp_path_factory / "state") as storage:
        for seq, event in [(1, "tool_result"), (5, "text_delta"), (9, "text_delta"), (15, "agent_complete")]:
            assert storage.append_trace_record("trace", {"seq": seq, "event": event, "process_id": "A",
                                                          "delta": "x"}) is not None
        page = storage.read_trace_index("trace", after_seq=3, limit=1)
        assert page["next_seq"] == 9 and page["has_more"]
        for split in (5, 7, 8):
            with pytest.raises(ValueError, match="CURSOR_SPLIT_BLOCK"):
                storage.read_trace_index("trace", after_seq=split, limit=1, snapshot=page["snapshot"])
        tail = storage.read_trace_index("trace", after_seq=9, limit=1, snapshot=page["snapshot"])
        assert tail["next_seq"] == 15 and not tail["has_more"]
        assert storage.read_trace_index("trace", after_seq=15)["events"] == []


def test_page_keeps_the_last_block_whole_and_stops_at_one_row_of_lookahead():
    def source():
        yield 2, "previous", 0
        yield 5, "reply", 1
        yield 8, "reply", 6
        yield 9, "next", 2
        pytest.fail("read past the next block")

    assert _page_spans(source(), 3, 1) == ([(5, 8, 2, 7)], True)


def test_filtered_page_checks_the_preceding_event_in_the_same_scope(tmp_path_factory):
    workspace = tmp_path_factory / "workspace"
    workspace.mkdir()
    with StorageRuntime(workspace, state_home=tmp_path_factory / "state") as storage:
        for seq, actor in [(1, "A"), (3, "B"), (5, "A")]:
            assert storage.append_trace_record("trace", {"seq": seq, "event": "text_delta",
                                                          "process_id": actor, "delta": "x"}) is not None
        with pytest.raises(ValueError, match="CURSOR_SPLIT_BLOCK"):
            storage.read_trace_index("trace", process_id="A", after_seq=3)
        assert storage.read_trace_index("trace", after_seq=3)["next_seq"] == 5
