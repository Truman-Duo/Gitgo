"""Scoped, versioned reads of project conventions and selected materials."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
from pathlib import Path, PurePosixPath
import re
from urllib.parse import unquote

from backend.core.sandbox_read import ReadRoot, relative_parts
from backend.core.storage.models import ExperienceError


MAX_DOCUMENT_BYTES = 32_768
_CONVENTIONS = (
    ("AGENTS.md", "guidance", "agents"),
    ("CLAUDE.md", "guidance", "claude"),
    (".claude/CLAUDE.md", "guidance", "claude"),
    ("MEMORY.md", "memory_index", "memory"),
    (".claude/memory/MEMORY.md", "memory_index", "memory"),
)
_DOCUMENT_TARGET = re.compile(
    r"\[[^\]\r\n]*\]\([ \t]*(?:<(?P<angle>[^<>\r\n]+)>|(?P<bare>[^()<>\s]+(?:\([^()<>\s]*\)[^()<>\s]*)*))"
    r"(?:[ \t]+[^)\r\n]*)?\)|\x60(?P<literal>[^\x60\r\n]+\.md)\x60", re.IGNORECASE,
)


def markdown_document_targets(text: str, *, include_literals: bool = False):
    """Yield destinations in source order. Intake also accepts filenames in backticks."""
    for match in _DOCUMENT_TARGET.finditer(text):
        target = match["angle"] or match["bare"]
        if target:
            yield target
        elif include_literals:
            yield match["literal"]


def relative_name(value: str, *, directory: bool = False) -> str:
    if not isinstance(value, str) or len(value) > 800:
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select a workspace-relative path.")
    normalized = value.replace("\\", "/")
    if directory and normalized == ".":
        return normalized
    if len(PurePosixPath(normalized).parts) > 24 or ":" in normalized:
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select a bounded workspace-relative path.")
    try:
        parts = relative_parts(normalized)
    except OSError as exc:
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select a workspace-relative path.") from exc
    if any(part.casefold() in {".git", ".gitgo"} for part in parts):
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select a project material outside managed metadata.")
    return "/".join(parts)


@dataclass(frozen=True)
class ProjectDocument:
    path: str
    scope: str
    kind: str
    convention: str
    version: str
    size: int
    text: str

    def metadata(self) -> dict:
        return {"path": self.path, "scope": self.scope, "kind": self.kind, "convention": self.convention,
                "version": self.version, "bytes": self.size, "origin": "current_workspace"}


def _read(root, path: str, scope: str, kind: str, convention: str, *, optional=False,
          max_bytes=MAX_DOCUMENT_BYTES) -> ProjectDocument | None:
    try:
        with root.open(path) as file:
            raw = file.read_bytes(max_bytes=max_bytes + 1)
    except FileNotFoundError as exc:
        if optional:
            return None
        raise ExperienceError("EXPERIENCE_FILE_NOT_FOUND", "The selected project file is absent.") from exc
    except OSError as exc:
        raise ExperienceError("EXPERIENCE_FILE_UNAVAILABLE", "The selected project file could not be read safely.") from exc
    if len(raw) > max_bytes:
        raise ExperienceError("EXPERIENCE_FILE_TOO_LARGE", f"Select a file of at most {max_bytes // 1024} KiB.")
    try:
        text = raw.decode("utf-8")
    except UnicodeError as exc:
        raise ExperienceError("EXPERIENCE_FILE_ENCODING", "Select a UTF-8 project file.") from exc
    return ProjectDocument(path, scope, kind, convention, "sha256:" + hashlib.sha256(raw).hexdigest(), len(raw), text)


def topic_paths(index: ProjectDocument) -> list[str]:
    parent = PurePosixPath(index.path).parent
    paths = {}
    for target in markdown_document_targets(index.text):
        path_part = target.partition("#")[0]
        if "?" in path_part:
            continue
        try:
            relative = relative_name(unquote(path_part))
        except ExperienceError:
            continue
        if PurePosixPath(relative).suffix.casefold() != ".md":
            continue
        path = (parent / relative).as_posix()
        if path != index.path:
            paths[path] = None
        if len(paths) >= 32:
            break
    return list(paths)


def _catalog(root, directory: str) -> list[ProjectDocument]:
    target = PurePosixPath(directory)
    records = []
    for scope in [target, *target.parents]:
        for suffix, kind, convention in _CONVENTIONS:
            item = _read(root, (scope / suffix).as_posix(), scope.as_posix(), kind, convention, optional=True)
            if item is not None:
                records.append(item)
    return records


def list_documents(workspace, directory: str = ".") -> dict:
    directory = relative_name(directory, directory=True)
    with ReadRoot(Path(workspace)) as root:
        documents = _catalog(root, directory)
    return {"directory": directory, "files": [
        {**document.metadata(), **({"topics": topic_paths(document)} if document.kind == "memory_index" else {})}
        for document in documents
    ]}


def check_version(document: ProjectDocument, version: str | None) -> ProjectDocument:
    if version is not None and version != document.version:
        raise ExperienceError("EXPERIENCE_FILE_VERSION_CHANGED", "Select the current version of this project file.")
    return document


def open_document(workspace, directory: str, path: str, version: str | None = None) -> ProjectDocument:
    path = relative_name(path)
    directory = relative_name(directory, directory=True)
    with ReadRoot(Path(workspace)) as root:
        documents = _catalog(root, directory)
        for item in documents:
            if item.path == path:
                return check_version(item, version)
            if item.kind == "memory_index" and path in topic_paths(item):
                topic = _read(root, path, item.scope, "memory_topic", item.convention)
                return check_version(topic, version)
    raise ExperienceError("EXPERIENCE_FILE_NOT_FOUND", "This file is outside the selected convention or topic index.")


def selected_document(workspace, path: str, kind: str, version: str | None = None) -> ProjectDocument:
    path = relative_name(path)
    with ReadRoot(Path(workspace)) as root:
        item = _read(root, path, PurePosixPath(path).parent.as_posix(), kind, "explicit_selection")
    return check_version(item, version)


def intake_document(root, path: str, scope: str, kind: str, version: str | None = None) -> ProjectDocument:
    """Read one catalogued Markdown document. Only excerpts enter a capture."""
    item = _read(root, relative_name(path), scope, kind, "project_intake", max_bytes=256 * 1024)
    return check_version(item, version)
