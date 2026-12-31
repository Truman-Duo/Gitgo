"""Selected worktree snapshots for the existing Formal pipeline.

No staging, checkout, history rewrite or ref write. Only the verified Formal
transaction may publish the new tree. An unborn HEAD is a real empty base.
"""
from __future__ import annotations

import os

from backend.core.tools.workspace_projection import capture_files
from . import formal, preview
from .git import CandidateGit, OID, branch_ref
from .state import PublishError, digest


def head(git):
    result = git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
    if not result.returncode and OID.fullmatch(result.stdout.strip()):
        return result.stdout.strip()
    # A broken repository or an unreadable ref is never an empty repository.
    symbolic = git.run(["symbolic-ref", "--quiet", "HEAD"])
    name = symbolic.stdout.strip()
    if (result.returncode != 1 or symbolic.returncode or not name.startswith("refs/heads/")
            or branch_ref(name[11:]) != name or git.target(name) is not None):
        raise PublishError("PUBLISH_HISTORY_UNAVAILABLE")
    return ""


def _names(git, args):
    raw = git.binary(args)
    try:
        names = {row.decode("utf8") for row in raw.split(b"\0") if row}
    except UnicodeError as error:
        raise PublishError("PUBLISH_TREE_UNSUPPORTED") from error
    if any(any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in name) for name in names):
        raise PublishError("PUBLISH_TREE_UNSUPPORTED")
    return {path for path in names if not {part.casefold() for part in path.split("/")} & {".git", ".gitgo"}}


def changes(git):
    base = head(git)
    names = _names(git, ["ls-files", "--others", "--exclude-standard", "-z", "--"])
    names |= _names(git, ["diff", "--no-renames", "--name-only", "-z", base, "--"] if base
                    else ["ls-files", "--cached", "-z", "--"])
    if not names:
        return {"base_oid": base, "files": [], "source_ref": ""}, None
    paths = sorted(names)
    preview.selected_paths(paths)
    removed = names & _names(git, ["ls-files", "--deleted", "-z", "--"])
    if base:
        # Staged deletions no longer occur in ls-files. Restrict deletion to
        # a path also absent from the working directory, never to an I/O error.
        staged = names & _names(git, ["diff", "--cached", "--diff-filter=D",
                                      "--no-renames", "--name-only", "-z", base, "--"])
        for path in staged:
            if path not in _names(git, ["ls-files", "--others", "-z", "--", ":(literal)" + path]):
                removed.add(path)
    try:
        snapshot = capture_files(git.workspace, sorted(names - removed))
    except (OSError, ValueError) as error:
        raise PublishError("PUBLISH_WORKSPACE_READ_FAILED") from error
    versions = snapshot.versions
    rows = [{"path": name, "deleted": name in removed,
             "version": digest(versions.get(name))} for name in paths]
    if head(git) != base:
        raise PublishError("PUBLISH_SNAPSHOT_CHANGED")
    return {"base_oid": base, "files": rows, "source_ref": "worktree:" + digest([base, rows])}, snapshot


def discover(project):
    return changes(CandidateGit(project.workspace_path))[0]


def prepare(git, source_ref, base, paths, configuration):
    selected = sorted(preview.selected_paths(paths))
    current, snapshot = changes(git)
    rows = {row["path"]: row for row in current["files"]}
    if (not snapshot or current["base_oid"] != base or current["source_ref"] != source_ref
            or not set(selected) <= rows.keys()):
        raise PublishError("PUBLISH_SNAPSHOT_CHANGED")
    # Hash only selected bytes. The original checkout and its index, including
    # staged versions different from the selected bytes, remain untouched.
    original = {row[0]: row for row in formal.tree_files(git, base, allow_empty=True)} if base else {}
    before = {name: row[2] for name, row in original.items()}
    result = dict(original)
    contents = {name: (data, mode) for name, data, mode in snapshot.files}
    for path in selected:
        if rows[path]["deleted"]:
            if path not in result:
                raise PublishError("PUBLISH_INVALID_SELECTION")
            del result[path]
            continue
        raw, mode = contents[path]
        permission = "100755" if mode & 0o111 else "100644"
        if os.name == "nt" and path in original:
            permission = original[path][1]
        before[path] = git.binary(["hash-object", "--stdin"], raw).decode().strip()
        if not OID.fullmatch(before[path]):
            raise PublishError("PUBLISH_TREE_UNAVAILABLE")
        result[path] = (path, permission, "", raw)
    tree, _, _ = formal.filtered_tree(git, list(result.values()), configuration, "squash",
                                      working_paths=set(selected))
    # A recoverable immutable candidate distinct from the later numbered
    # Formal commit. Neither an empty sentinel parent nor an actual branch.
    parents = [base] if base else []
    oid = preview.commit(git, tree, parents, "chore: prepare selected workspace files")
    candidate = {"repository": git.workspace, "role": "workspace", "source_ref": source_ref,
                 "resolved_source_ref": oid, "oid": oid, "tree_oid": tree, "base_oid": base}
    return candidate, {"original_blobs": before, "tree_oid": tree, "steps": [], "series": [], "selected_commits": []}, {
        "worktree_selection": [rows[name] for name in selected], "parents": parents,
        "preview_base": base or formal.write_tree(git, [])}


def revalidate(git, plan):
    current, _ = changes(git)
    rows = {row["path"]: row for row in current["files"]}
    if (current["base_oid"] != (plan["parents"] or [""])[0]
            or any(rows.get(row["path"]) != row for row in plan["worktree_selection"])):
        raise PublishError("PUBLISH_SNAPSHOT_CHANGED")
