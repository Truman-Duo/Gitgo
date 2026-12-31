"""工具函数 — 哈希 / 二进制检测 / glob 匹配 / 序列化"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Callable, Optional

from backend.adapters import FileAdapter, LocalFileAdapter
from backend.adapters.file_adapter import _hash_file as _hash_file

from .models import CommitInfo, FileEntry


def _is_binary(filepath: str | Path) -> bool:
    try:
        with open(filepath, "rb") as f:
            chunk = f.read(1024)
            return b"\0" in chunk
    except OSError:
        return True


def _normalize_path(path: str) -> str:
    return path.replace(os.sep, "/")


def _read_gitignore(
    workspace: Path = Path(),
    *,
    file_adapter: FileAdapter | None = None,
) -> list[str]:
    if file_adapter is None:
        file_adapter = LocalFileAdapter(workspace)
    if file_adapter.exists(".gitignore"):
        return [
            line.strip()
            for line in file_adapter.read_text(".gitignore").splitlines()
            if line.strip() and not line.startswith("#")
        ]
    return []


def _match_glob(pattern: str, path: str) -> bool:
    import fnmatch

    if pattern.endswith("/"):
        pattern = pattern.rstrip("/")

    if pattern.startswith("/"):
        pattern = pattern[1:]
        return fnmatch.fnmatch(path, pattern)

    if pattern.startswith("**/"):
        inner = pattern[3:]
        parts = path.split("/")
        return any(fnmatch.fnmatch(p, inner) for p in parts)

    if pattern.endswith("/**"):
        prefix = pattern[:-3]
        return path.startswith(prefix) or fnmatch.fnmatch(path, pattern)

    # 如果模式含 /，表示是一个目录前缀 → 匹配路径开头
    if "/" in pattern:
        if fnmatch.fnmatch(path, pattern):
            return True
        # 也匹配以该目录开头的所有子路径
        normalized = path.replace("\\", "/")
        return normalized.startswith(pattern + "/") or normalized.startswith(pattern)

    parts = path.split("/")
    return any(fnmatch.fnmatch(p, pattern) for p in parts) or fnmatch.fnmatch(path, pattern)


def _compile_excludes(patterns: list[str]) -> Callable[[str], bool]:
    """Prepare one ordered rule set per walk. Last matching rule wins."""
    literals: dict[str, tuple[int, bool]] = {}
    globs = []
    for position, raw in enumerate(patterns):
        pattern = str(raw or "").strip()
        if not pattern:
            continue
        negated = pattern.startswith("!")
        candidate = pattern[1:] if negated else pattern
        # Only plain component names can skip fnmatch. Keep anchored paths,
        # directory prefixes, wildcards and platform separators in _match_glob.
        name = candidate.rstrip("/")
        if name and not any(c in name for c in "*/?[\\"):
            literals[os.path.normcase(name)] = (position, not negated)
        else:
            globs.append((position, candidate, not negated))
    globs.reverse()

    def excluded(path: str) -> bool:
        last, decision = -1, False
        if literals:
            for part in path.split("/"):
                match = literals.get(os.path.normcase(part))
                if match and match[0] > last:
                    last, decision = match
        for position, candidate, value in globs:
            if position <= last:
                break
            if _match_glob(candidate, path):
                return value
        return decision

    return excluded


def _is_excluded(rel_path: str, patterns: list[str]) -> bool:
    return _compile_excludes(patterns)(rel_path)


def _entry_to_dict(e: FileEntry) -> dict:
    return {
        "rel_path": e.rel_path,
        "status": e.status,
        "old_path": e.old_path,
        "workspace_hash": e.workspace_hash,
        "backup_hash": e.backup_hash,
        "selected": e.selected,
    }


def _commit_to_dict(c: CommitInfo) -> dict:
    return {
        "hash": c.hash,
        "subject": c.subject,
        "type": c.type,
        "scope": c.scope,
        "body": c.body,
    }
