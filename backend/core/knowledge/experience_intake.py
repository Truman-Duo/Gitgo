"""Local inventory of project documents that predate Gitgo's work."""
from __future__ import annotations

from collections import deque
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import stat
import time
from urllib.parse import unquote, urlsplit
import zlib

from backend.core.sandbox_read import ReadRoot
from backend.core.storage.models import ExperienceError
from backend.core.storage.redaction import redact_for_persistence
from backend.core.storage.repositories.experience_pending import encode
from backend.core.tools.workspace_search import resolve_ripgrep, search, stream_process
from .experience_files import intake_document, markdown_document_targets, relative_name


_NAMESPACE = "experience_project_documents"
_HEAD = "inventory"
_GUIDES = "guidance"
_ENTRY_FILES = (
    "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", ".claude/CLAUDE.md", "MEMORY.md",
    ".claude/memory/MEMORY.md", "README.md", "CHANGELOG.md", "HISTORY.md",
    "RELEASE_NOTES.md", "HANDOFF.md", "SYNC_LOG.md",
)
_DEFAULT_DIRS = ("docs", "doc", "documentation")
_EXCLUDED = {
    ".git", ".gitgo", ".codebuddy", ".codex", "node_modules", ".venv",
    "venv", "__pycache__", "dev-artifacts", "dist", "build", "target",
}
_GUIDANCE = {"agents.md", "agents.override.md", "claude.md"}
_LINK_FORMAT = 2
_REQUIREMENT = re.compile(r"\b(?:must|required|read|follow|standard|guidelines?)\b|必读|须|应读|规范|准则|标准", re.I)
_HISTORICAL = re.compile(
    r"\b(?:postmortem|incident|failed|failure|regression|trade.off|root cause|workaround)\b"
    r"|复盘|故障|踩.{0,4}坑|根因|失败|回归|取舍|耗时", re.I,
)
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.+)")
_FENCE = re.compile(r"^\s{0,3}(\x60{3,}|~{3,})")
MAX_FILES = 240
MAX_FILES_PER_PASS = 24
MAX_SECTIONS = 160
MAX_SECTION_BYTES = 5200
MAX_SECTION_LINES = 42


def _path(value: str) -> str:
    path = relative_name(value)
    if (any(part.casefold() in _EXCLUDED for part in PurePosixPath(path).parts)
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in path)):
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select an existing project document location.")
    return path


def _lstat(workspace: Path, relative: str):
    """Do not traverse reparse points for discovery or change detection."""
    target = workspace
    if relative == ".":
        return target.lstat()
    for segment in PurePosixPath(relative).parts:
        target = target / segment
        info = target.lstat()
        if stat.S_ISLNK(info.st_mode) or (getattr(info, "st_file_attributes", 0) & 0x400):
            raise PermissionError("Project document path is redirected")
    return info


def load_inventory(storage) -> tuple[str | None, dict]:
    ref = inventory_ref(storage)
    if ref is None:
        return None, {"directories": [], "discovery": [], "files": {}}
    return ref, json.loads(zlib.decompress(storage.read_blob(ref, repair=False)))


def inventory_ref(storage) -> str | None:
    return storage.get_state_ref(_NAMESPACE, _HEAD)


def save_inventory(storage, expected_ref, inventory) -> str:
    data = zlib.compress(encode(inventory).encode(), level=1)
    if "sha256:" + sha256(data).hexdigest() == expected_ref:
        return expected_ref
    guide_data = encode(_guidance_projection(inventory)).encode()
    guide_ref = storage.get_state_ref(_NAMESPACE, _GUIDES)
    ref = storage.put_blob(data, media_type="application/zlib")
    updates = [{"key": _HEAD, "value_ref": ref, "expected_ref": expected_ref}]
    if guide_ref != "sha256:" + sha256(guide_data).hexdigest():
        updates.append({"key": _GUIDES, "value_ref": storage.put_blob(guide_data, media_type="application/json"),
                        "expected_ref": guide_ref})
    if not storage.commit_state_batch(_NAMESPACE, updates):
        raise ExperienceError("EXPERIENCE_INTAKE_CHANGED", "The project document inventory changed. Refresh and retry.")
    return ref


def configure_directories(storage, directories) -> list[str]:
    if not isinstance(directories, list) or len(directories) > 8:
        raise ExperienceError("EXPERIENCE_INTAKE_SCOPE_INVALID", "Select at most eight project document directories.")
    selected = list(dict.fromkeys(_path(path) for path in directories))
    for path in selected:
        try:
            valid = stat.S_ISDIR(_lstat(storage.paths.workspace, path).st_mode)
        except OSError:
            valid = False
        if not valid:
            raise ExperienceError("EXPERIENCE_INTAKE_SCOPE_INVALID", "Select a readable, workspace-relative directory.")
    ref, inventory = load_inventory(storage)
    if selected != inventory["directories"]:
        # The next scan confirms each source against the replacement scope.
        save_inventory(storage, ref, {**inventory, "directories": selected, "discovery": [], "rescan": True})
    return selected


def discover_markdown(workspace: Path, directory: str, explicit: bool) -> tuple[list[str], dict]:
    try:
        if not stat.S_ISDIR(_lstat(workspace, directory).st_mode):
            return [], {"directory": directory, "state": "blocked", "reason": "not_a_directory"}
    except FileNotFoundError:
        return [], {"directory": directory, "state": "absent"}
    except OSError:
        return [], {"directory": directory, "state": "blocked", "reason": "directory_unavailable"}

    paths = []
    reason = ""
    rg = resolve_ripgrep()
    if rg:
        # No positive globs: they can override a project's ignore rules.
        argv = [rg, "--files", "--null", "--no-config", "--no-require-git",
                "--no-ignore-global", "--sort=path", "--max-depth=8"]
        if explicit:
            argv += ["--no-ignore", "--hidden"]
        argv += [f"--glob=!**/{name}/" for name in sorted(_EXCLUDED)]
        argv += ["--", directory]

        def consume(raw):
            try:
                path = _path(os.fsdecode(raw))
                path.encode("utf-8")
            except (ExperienceError, UnicodeError):
                return True
            if path.lower().endswith(".md") and (directory == "." or path.startswith(directory + "/")):
                paths.append(path)
            return len(paths) < MAX_FILES

        try:
            outcome = stream_process(argv, workspace, b"\0", consume, time.monotonic() + 3)
            reason = outcome.stopped or ("search_error" if outcome.exit_code not in (0, 1)
                                         or outcome.stderr.strip() else "")
        except OSError:
            reason = "search_unavailable"
    elif explicit or not any((workspace / name).exists() for name in (".gitignore", ".ignore", ".rgignore", ".git")):
        result = search({"pattern": "**/*.md", "max_depth": 8, "respect_ignore": not explicit,
                         "include_hidden": explicit, "max_results": MAX_FILES, "timeout": 3},
                        workspace, workspace / directory, _EXCLUDED, listing=True)
        for row in result.get("files", []):
            try:
                paths.append(_path(row["path"]))
            except ExperienceError:
                pass
        if not result.get("complete"):
            reason = result.get("truncation_reason") or "search_incomplete"
    else:
        reason = "ignore_aware_search_unavailable"
    return paths, {"directory": directory, "state": "partial" if reason else "listed",
                   "include_ignored": explicit, **({"reason": reason} if reason else {})}


def _allowed(path: str, directories: list[str]) -> bool:
    parent = PurePosixPath(path).parent.as_posix()
    return (parent == "." or path in _ENTRY_FILES or parent == ".claude/memory"
            or any(path.startswith(directory + "/") for directory in [*_DEFAULT_DIRS, *directories]))


def _links(path: str, line: str, number: int) -> list[dict]:
    result = []
    for target in markdown_document_targets(line, include_literals=True):
        try:
            uri = urlsplit(target)
            value = unquote(uri.path)
            if uri.scheme or uri.netloc or value.startswith(("/", "\\")) or not value.lower().endswith(".md"):
                continue
            parent = PurePosixPath(path).parent.as_posix()
            target = _path(posixpath.normpath(posixpath.join(parent, value.replace("\\", "/"))))
        except (ValueError, ExperienceError):
            continue
        if target != path:
            result.append({"path": target, "source_line": number, "required": bool(_REQUIREMENT.search(line))})
    return result


def _index(document, previous: dict) -> tuple[list[dict], list[dict], bool]:
    """Use Markdown structure to order inspection. Every bounded section is eligible."""
    old = {section["digest"]: section for section in previous.get("sections", [])
           if section["state"] in {"nominated", "no_candidate"}}
    sections, links, current = [], [], []
    heading, start, size, fence = "", 1, 0, ""
    partial = False

    def finish(end):
        nonlocal partial
        if not any(line.strip() for line in current):
            return
        if len(sections) >= MAX_SECTIONS:
            partial = True
            return
        raw = "".join(current)
        digest = sha256(raw.encode()).hexdigest()
        state = old.get(digest, {}).get("state", "unexamined")
        sections.append({"first_line": start, "last_line": end, "digest": digest, "state": state,
                         "heading": redact_for_persistence(heading[:160]),
                         "priority": 2 if _HISTORICAL.search(heading) else int(bool(_HISTORICAL.search(raw)))})

    for number, line in enumerate(document.text.splitlines(keepends=True), 1):
        marker = _FENCE.match(line)
        heading_match = None if fence else _HEADING.match(line)
        if not fence and not marker and len(links) < 48:
            links.extend(_links(document.path, line, number)[:48 - len(links)])
        if marker:
            token = marker[1]
            if not fence:
                fence = token
            elif token.startswith(fence):
                fence = ""
        width = len(line.encode())
        if heading_match or width + size > MAX_SECTION_BYTES or len(current) >= MAX_SECTION_LINES:
            finish(number - 1)
            current, start, size = [], number, 0
        if heading_match:
            heading = heading_match[1].strip()
        if width > MAX_SECTION_BYTES:
            partial, start = True, number + 1
            continue
        current.append(line)
        size += width
    finish(start + len(current) - 1)
    return sections, links, partial


def scan(storage, inventory: dict, stop) -> dict:
    workspace = storage.paths.workspace
    directories = inventory["directories"]
    found = dict.fromkeys(_ENTRY_FILES, None)
    discovery = []
    for directory in dict.fromkeys([*_DEFAULT_DIRS, *directories]):
        if stop.is_set():
            return inventory
        paths, coverage = discover_markdown(workspace, directory, directory in directories)
        discovery.append(coverage)
        for path in paths:
            found.setdefault(path, None)

    queue = deque(sorted(found, key=lambda path: inventory["files"].get(path, {}).get("state") == "blocked"))
    files, attempted = {}, 0
    with ReadRoot(workspace) as root:
        while queue and len(files) < MAX_FILES and not stop.is_set():
            path = queue.popleft()
            if path in files:
                continue
            parent = PurePosixPath(path).parent.as_posix()
            previous = inventory["files"].get(path, {})
            origin = found[path]
            kind = "guidance" if PurePosixPath(path).name.lower() in _GUIDANCE or origin else "document"
            scope = origin["scope"] if origin else ("." if path == ".claude/CLAUDE.md" else parent)
            source = {"path": path, "kind": kind, "scope": scope}
            if origin:
                source["authority"] = origin
            try:
                info = _lstat(workspace, path)
                if not stat.S_ISREG(info.st_mode):
                    raise PermissionError("Project document is not a regular file")
                stamp = [info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino]
            except OSError as exc:
                if not isinstance(exc, FileNotFoundError) or path not in _ENTRY_FILES:
                    files[path] = {**source, "state": "blocked", "reason": "file_unavailable"}
                continue
            unchanged = previous.get("stamp") == stamp
            if unchanged and previous.get("state") == "indexed" and previous.get("link_format") == _LINK_FORMAT:
                record = {**previous, **source}
            elif attempted >= MAX_FILES_PER_PASS:
                # Keep decisions for unchanged text while this local projection
                # awaits its bounded refresh. Never follow obsolete links.
                retained = previous if unchanged else {}
                files[path] = {**retained, **source, "state": "unexamined", "links": []}
                if not origin:
                    files[path].pop("authority", None)
                continue
            else:
                attempted += 1
                try:
                    document = intake_document(root, path, scope, kind)
                except ExperienceError as exc:
                    files[path] = {**source, "state": "blocked", "reason": exc.code}
                    continue
                sections, links, partial = _index(document, previous)
                if previous.get("version") == document.version:
                    sections = previous["sections"]
                record = {**source, "stamp": stamp, "state": "indexed", "version": document.version,
                          "sections": sections, "links": links, "link_format": _LINK_FORMAT, "partial": partial}
            if not origin:
                record.pop("authority", None)
            files[path] = record
            for link in record["links"]:
                target = link["path"]
                if not _allowed(target, directories):
                    continue
                if kind == "guidance" and link["required"] and target not in _ENTRY_FILES and not found.get(target):
                    found[target] = {"path": path, "line": link["source_line"], "version": record["version"],
                                     "scope": scope}
                    if target in files:
                        files[target].update(kind="guidance", scope=scope, authority=found[target])
                elif target in found:
                    continue
                else:
                    found[target] = None
                queue.appendleft(target)

    if queue:
        discovery.append({"directory": ".", "state": "partial", "reason": "inventory_budget"})
    return {"directories": directories, "discovery": discovery, "files": files}


def _guidance_projection(inventory) -> list[dict]:
    if inventory.get("rescan"):
        return []
    sources = (record for record in inventory["files"].values()
               if record["kind"] == "guidance" and record["state"] == "indexed")
    return [{key: item[key] for key in ("path", "scope", "version")}
            for item in sorted(sources, key=lambda item: ("authority" in item, item["path"]))[:16]]


def guidance_references(storage) -> list[dict]:
    ref = storage.get_state_ref(_NAMESPACE, _GUIDES)
    return json.loads(storage.read_blob(ref, repair=False)) if ref else []
