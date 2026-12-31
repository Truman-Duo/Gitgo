"""Project read roots and independently approved model views of Markdown memory files."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import asdict
from functools import cached_property
import json
from pathlib import Path, PurePosixPath
import re
from uuid import uuid4

from backend.core.llm_config import LLMConfigManager
from backend.core.sandbox_read import ReadRoot
from backend.core.storage.models import ExperienceError
from backend.core.storage.paths import memory_file_roots
from backend.core.storage.repositories.experience_pending import encode, identity
from .experience_files import intake_document, relative_name, topic_paths
from .experience_intake import discover_markdown

_NAMESPACE = "experience.file_domains"
_HEAD = "current"
_BUILTINS = {"instance", "abstract"}
_PAGE_CHARS = 4000


def registry(storage):
    revision = storage.get_state_ref(_NAMESPACE, _HEAD)
    if revision is None:
        return None, {"serial": 0, "roots": {}, "grants": []}
    return revision, json.loads(storage.read_blob(revision, repair=False))


def _changed():
    return ExperienceError("EXPERIENCE_DOMAIN_CHANGED", "Review the current memory domain, file and permissions.")


def _save(storage, previous, state):
    state["serial"] += 1
    ref = storage.put_blob(encode(state).encode("utf-8"), media_type="application/json")
    if not storage.commit_state_revision(_NAMESPACE, _HEAD, ref, expected_ref=previous,
                                         revision_key=f"revision/{state['serial']}"):
        raise _changed()
    return {"revision": ref}


def _domain(storage, state, name):
    if isinstance(name, str) and name in _BUILTINS:
        root = memory_file_roots(storage.paths.workspace, storage.paths.state_home)[name]
    elif isinstance(name, str) and name in state["roots"]:
        return state["roots"][name]
    else:
        raise ExperienceError("EXPERIENCE_DOMAIN_NOT_FOUND", "Select a memory directory registered for this project.")
    return {"domain_id": name, "root": str(root), "scope": name, "registration": name}


def _order(domain):
    name = domain["domain_id"]
    return (0 if name == "instance" else 2 if name == "abstract" else 1, domain.get("order", 0), name)


def list_domains(storage):
    revision, state = registry(storage)
    domains = sorted((_domain(storage, state, name) for name in (*_BUILTINS, *state["roots"])), key=_order)
    return {"project_id": storage.paths.project_id, "revision": revision,
            "items": [{k: v for k, v in domain.items() if k in {"domain_id", "root", "scope", "order"}}
                      for domain in domains], "model_grants": state["grants"]}


@contextmanager
def _open_root(domain):
    path = Path(domain["root"])
    try:
        opened = ReadRoot(path)
    except FileNotFoundError as exc:
        # The native reader or one of its dependencies may be missing even
        # though the selected directory exists. Only the latter is a file scope.
        try:
            path.lstat()
        except FileNotFoundError:
            raise ExperienceError("EXPERIENCE_DOMAIN_ABSENT", "The memory directory is absent.") from exc
        except OSError:
            pass
        raise ExperienceError("EXPERIENCE_DOMAIN_UNAVAILABLE", "The memory directory cannot be opened safely.") from exc
    except OSError as exc:
        raise ExperienceError("EXPERIENCE_DOMAIN_UNAVAILABLE", "The memory directory cannot be opened safely.") from exc
    with opened:
        if "identity" in domain and asdict(opened.identity) != domain["identity"]:
            raise _changed()
        yield opened


def register(storage, name, root, order, expected_revision):
    if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", name) or name in _BUILTINS:
        raise ExperienceError("EXPERIENCE_DOMAIN_INVALID", "Choose a short lowercase name for the external memory directory.")
    if (not isinstance(root, str) or not root or "\x00" in root or not Path(root).is_absolute()
            or ".." in Path(root).parts or Path(root) == Path(Path(root).anchor)
            or type(order) is not int or not 0 <= order <= 1000):
        raise ExperienceError("EXPERIENCE_DOMAIN_INVALID", "Choose a concrete absolute directory and an order from 0 to 1000.")
    selected = Path(root)
    if (selected.is_relative_to(storage.paths.workspace) or storage.paths.workspace.is_relative_to(selected)
            or selected.is_relative_to(storage.paths.state_home) or storage.paths.state_home.is_relative_to(selected)
            or any(part.casefold() in {".git", ".gitgo"} for part in selected.parts)):
        raise ExperienceError("EXPERIENCE_DOMAIN_INVALID", "Select an external memory directory outside managed project and state storage.")
    revision, state = registry(storage)
    if revision != expected_revision:
        raise _changed()
    domain = {"domain_id": name, "root": str(Path(root)), "scope": "instance", "order": order}
    with _open_root(domain) as opened:
        domain["identity"] = asdict(opened.identity)
    previous = state["roots"].get(name)
    if previous and previous["root"] == domain["root"] and previous["identity"] == domain["identity"]:
        domain["registration"] = previous["registration"]
        if domain == previous:
            return {"revision": revision, "domain_id": name}
    else:
        domain["registration"] = uuid4().hex
        state["grants"] = [g for g in state["grants"] if g["domain_id"] != name]
    state["roots"][name] = domain
    return {**_save(storage, revision, state), "domain_id": name}


def revoke(storage, name, expected_revision):
    revision, state = registry(storage)
    if revision != expected_revision:
        raise _changed()
    if not isinstance(name, str) or name not in state["roots"]:
        raise ExperienceError("EXPERIENCE_DOMAIN_NOT_FOUND", "Select a registered external directory to revoke.")
    del state["roots"][name]
    state["grants"] = [g for g in state["grants"] if g["domain_id"] != name]
    return {**_save(storage, revision, state), "domain_id": name}


def _file_path(path):
    path = relative_name(path)
    if PurePosixPath(path).suffix.casefold() != ".md" or any(ord(ch) < 32 for ch in path):
        raise ExperienceError("EXPERIENCE_FILE_PATH_INVALID", "Select a Markdown file inside this memory directory.")
    return path


def _read(storage, domain, opened, path, version=None):
    path = _file_path(path)
    kind = {"memory.md": "memory_index", "agents.md": "guidance", "claude.md": "guidance"}.get(
        PurePosixPath(path).name.casefold(), "memory_document")
    document = intake_document(opened, path, ".", kind, version)
    file_id = identity("file", storage.paths.project_id, domain["registration"], encode(asdict(opened.identity)), path)
    row = {**document.metadata(), "domain_id": domain["domain_id"], "domain_scope": domain["scope"],
           "file_id": file_id, "origin": "memory_domain", "convention": "memory_domain", "text": document.text}
    if kind == "memory_index":
        row["topics"] = topic_paths(document)
    return row


def read_file(storage, name, path, version=None):
    revision, state = registry(storage)
    domain = _domain(storage, state, name)
    with _open_root(domain) as opened:
        row = _read(storage, domain, opened, path, version)
    if storage.get_state_ref(_NAMESPACE, _HEAD) != revision:
        raise _changed()
    return row


def _ordered(rows):
    by_path = {row["path"]: row for row in rows}
    result = {}
    for path in sorted(by_path, key=lambda name: (len(PurePosixPath(name).parts), name.casefold(), name)):
        row = by_path[path]
        if row["kind"] == "memory_index":
            result[path] = row
            for topic in row["topics"]:
                if topic in by_path:
                    result[topic] = by_path[topic]
    for path in sorted(by_path, key=lambda name: (name.casefold(), name)):
        result[path] = by_path[path]
    return result.values()


def list_files(storage, name, directory="."):
    directory = relative_name(directory, directory=True)
    revision, state = registry(storage)
    domain = _domain(storage, state, name)
    rows, unavailable = [], []
    try:
        with _open_root(domain) as opened:
            paths, coverage = discover_markdown(Path(domain["root"]), directory, True)
            index_path = (PurePosixPath(directory) / "MEMORY.md").as_posix()
            # Keep the index and its named files reachable even when discovery
            # of other files exhausted its bounded scan.
            try:
                index = _read(storage, domain, opened, index_path)
            except ExperienceError as exc:
                index = None
                if exc.code != "EXPERIENCE_FILE_NOT_FOUND":
                    paths = [index_path, *paths]
            if index is not None:
                paths = [*index.get("topics", ()), *paths]
                index.pop("text")
                rows.append(index)
            for path in dict.fromkeys(paths):
                if index is not None and path == index_path:
                    continue
                try:
                    row = _read(storage, domain, opened, path)
                except ExperienceError as exc:
                    # Only report a name after the pinned directory confirms it exists.
                    try:
                        with opened.pin(_file_path(path)):
                            unavailable.append({"path": path, "code": exc.code})
                    except (OSError, ExperienceError):
                        pass
                    continue
                row.pop("text")
                rows.append(row)
    except ExperienceError as exc:
        if name not in _BUILTINS or exc.code != "EXPERIENCE_DOMAIN_ABSENT":
            raise
        coverage = {"directory": directory, "state": "absent"}
    if storage.get_state_ref(_NAMESPACE, _HEAD) != revision:
        raise _changed()
    return {"domain_id": name, "directory": directory, "revision": revision, "files": list(_ordered(rows)),
            "coverage": coverage, "unavailable": unavailable}


def configure_egress(storage, *, domain_id, path, file_id, version, provider_id, provider_revision,
                     allow, expected_revision):
    from backend.core.application.experience_egress import selected_provider
    if type(allow) is not bool or not all(isinstance(s, str) and s for s in (
            domain_id, file_id, version, provider_id, provider_revision)):
        raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "Select the reviewed file version and model route.")
    revision, state = registry(storage)
    if revision != expected_revision:
        raise _changed()
    path = _file_path(path)
    grant = {"domain_id": domain_id, "file_id": file_id, "path": path, "version": version,
             "provider_id": provider_id, "provider_revision": provider_revision, "purpose": "model_read"}
    if allow:
        selected_provider(provider_id, provider_revision)
        domain = _domain(storage, state, domain_id)
        with _open_root(domain) as opened:
            if _read(storage, domain, opened, path, version)["file_id"] != file_id:
                raise _changed()
        if grant in state["grants"]:
            return {"revision": revision, "allowed": True}
        state["grants"] = [g for g in state["grants"] if (g["domain_id"], g["path"], g["provider_id"]) !=
                           (domain_id, path, provider_id)]
        state["grants"].append(grant)
    elif grant in state["grants"]:
        state["grants"].remove(grant)
    else:
        raise _changed()
    return {**_save(storage, revision, state), "allowed": allow}


class ModelDomainFiles:
    """The live model's file audience, scoped to one receiving project and exact route."""
    def __init__(self, storage, provider, *, on_device):
        self.storage = storage
        self.revision, self.state = registry(storage)
        self.on_device = on_device
        route = (provider["id"], LLMConfigManager.revision(provider)) if provider else None
        self.grants = {g["file_id"]: g for g in self.state["grants"]
                       if route == (g["provider_id"], g["provider_revision"])}

    @cached_property
    def readable(self):
        if not self.on_device:
            return self.grants
        files = {}
        for name in (*_BUILTINS, *self.state["roots"]):
            try:
                catalog = list_files(self.storage, name)
            except ExperienceError as exc:
                if exc.code in {"EXPERIENCE_DOMAIN_CHANGED", "EXPERIENCE_DOMAIN_ABSENT", "EXPERIENCE_DOMAIN_UNAVAILABLE"}:
                    continue
                raise
            files.update((row["file_id"], row) for row in catalog["files"])
        return files

    def _current(self, grant):
        domain = _domain(self.storage, self.state, grant["domain_id"])
        with _open_root(domain) as opened:
            row = _read(self.storage, domain, opened, grant["path"], grant["version"])
        if (row["file_id"] != grant["file_id"]
                or self.storage.get_state_ref(_NAMESPACE, _HEAD) != self.revision):
            raise _changed()
        return row

    @staticmethod
    def _arguments(row):
        return {"operation": "open", "file_id": row["file_id"], "version": row["version"]}

    def search(self, query, scope, limit, *, offset=0):
        terms = query.casefold().split()
        groups = {}
        for grant in self.readable.values():
            domain = _domain(self.storage, self.state, grant["domain_id"])
            if scope not in {"all", "files", domain["scope"]}:
                continue
            try:
                row = self._current(grant)
            except ExperienceError:
                continue
            body = row.pop("text")
            searchable = (row["path"] + "\n" + body).casefold() if terms else ""
            row["matches"] = not terms or any(term in searchable for term in terms)
            row["preview"] = body[:160]
            groups.setdefault(_order(domain), []).append(row)
        items = []
        for key in sorted(groups):
            for row in _ordered(groups[key]):
                if not row["matches"]:
                    continue
                if offset:
                    offset -= 1
                    continue
                item = {"scope": row["domain_scope"], "domain_id": row["domain_id"], "path": row["path"],
                        "excerpt_preview": row["preview"], "open_arguments": self._arguments(row)}
                if terms:
                    item["match_basis"] = ["text"]
                items.append(item)
                if len(items) >= limit:
                    return items
        return items

    def open(self, ref):
        grant = self.readable.get(ref["file_id"])
        if grant is None or grant["version"] != ref["version"]:
            raise ExperienceError("EXPERIENCE_EGRESS_DENIED", "This memory file version is unavailable to the model.")
        row = self._current(grant)
        start, text = ref.get("offset", 0), row["text"]
        if start > len(text):
            raise ExperienceError("EXPERIENCE_PAGE_INVALID", "Choose a page within the approved memory document.")
        end = start + _PAGE_CHARS
        result = {k: row[k] for k in ("domain_id", "file_id", "path", "version", "kind")}
        result.update(text=text[start:end], offset=start, authority="reference")
        if end < len(text):
            result["next_page"] = {**self._arguments(row), "offset": end}
        if row["kind"] == "memory_index":
            allowed = {g["path"]: g for g in self.readable.values() if g["domain_id"] == row["domain_id"]}
            leads = []
            for target in row["topics"]:
                if target in allowed:
                    try:
                        topic = self._current(allowed[target])
                    except ExperienceError:
                        continue
                    leads.append({"path": target, "open_arguments": self._arguments(topic)})
            result["topic_leads"] = leads
            result["topic_leads_scope"] = "currently_readable_versions_in_this_memory_domain"
        return result
