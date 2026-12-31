"""Unified diffs for file edits, comparison and context paging."""
from __future__ import annotations

import difflib
from typing import Iterator

_MIN_LINES = 1024


def _sample(lines: list[str]) -> list[str]:
    # Sample both inputs in bounded windows. A missed overlap costs time only.
    mid = len(lines) // 2
    return lines[:32] + lines[mid - 16:mid + 16] + lines[-32:]


class _BlockMatcher(difflib.SequenceMatcher):
    """Reuse the standard opcode and context grouping over verified matches."""

    def __init__(self, blocks):
        super().__init__()
        self._blocks = blocks

    def get_matching_blocks(self):
        return self._blocks


def _span(start: int, stop: int) -> str:
    size = stop - start
    if size == 1:
        return str(start + 1)
    return f"{start + int(size != 0)},{size}"


def _native_blocks(a, b):
    if min(len(a), len(b)) >= _MIN_LINES:
        from .native_diff import MAX_LINES, matching_blocks
        if max(len(a), len(b)) <= MAX_LINES and len(set(_sample(a)).intersection(_sample(b))) >= 3:
            return matching_blocks(a, b)
    return None


class LineDiff:
    """One comparison for a patch and its optional post-write excerpts."""

    def __init__(self, left: list[str], right: list[str]):
        self.left, self.right = left, right
        self._source = None
        self._same = left == right
        self._blocks = None if self._same else _native_blocks(left, right)

    @classmethod
    def from_text(cls, before: str, after: str) -> LineDiff:
        diff = cls(before.splitlines(keepends=True), after.splitlines(keepends=True))
        diff._source = (before, after)
        return diff

    def covers(self, before: str, after: str) -> bool:
        # Arbitrary lists of strings need not preserve physical line boundaries.
        return self._source == (before, after)

    def records(self, fromfile, tofile, lineterm="\n") -> Iterator[str]:
        if self._same:
            return iter(())
        if self._blocks is None:
            return difflib.unified_diff(self.left, self.right, fromfile=fromfile,
                                        tofile=tofile, lineterm=lineterm)
        return _render(self.left, self.right, self._blocks, fromfile, tofile, lineterm)

    def opcodes(self):
        # Grouping trims context in place. Never share a grouped opcode list.
        if self._blocks is not None:
            return _BlockMatcher(self._blocks).get_opcodes()
        return difflib.SequenceMatcher(None, self.left, self.right).get_opcodes()


def unified_diff(a: list[str], b: list[str], *, fromfile: str, tofile: str,
                 lineterm: str = "\n") -> Iterator[str]:
    """Same three-line context, headers and records as difflib.unified_diff."""
    return LineDiff(a, b).records(fromfile, tofile, lineterm)


def _render(a, b, blocks, fromfile, tofile, lineterm) -> Iterator[str]:
    for index, group in enumerate(_BlockMatcher(blocks).get_grouped_opcodes(3)):
        if index == 0:
            yield f"--- {fromfile}{lineterm}"
            yield f"+++ {tofile}{lineterm}"
        old = _span(group[0][1], group[-1][2])
        new = _span(group[0][3], group[-1][4])
        yield f"@@ -{old} +{new} @@{lineterm}"
        for tag, i, j, k, end in group:
            if tag == "equal":
                yield from (" " + line for line in a[i:j])
            else:
                if tag in ("replace", "delete"):
                    yield from ("-" + line for line in a[i:j])
                if tag in ("replace", "insert"):
                    yield from ("+" + line for line in b[k:end])
