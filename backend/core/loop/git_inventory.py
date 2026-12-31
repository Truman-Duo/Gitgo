"""Typed index reads. No raw command, revision or pathspec enters Git plumbing."""
import os
from pathlib import Path, PurePosixPath

from backend.core.sandbox import SandboxDenied
from backend.core.tools.file_operations import protected_metadata_part


def git_names(root, *, cached=True, others=False, timeout=12):
    """Use the protected checkout, never search upwards from a disposable view."""
    from .worktree import AgentWorktreeManager, WorktreeError

    if not (cached or others):
        raise ValueError("Select an index or working tree inventory")
    args = ["ls-files", "-z"]
    if cached:
        args.append("--cached")
    if others:
        args.extend(("--others", "--exclude-standard"))
    try:
        raw = AgentWorktreeManager._git_bytes(root, *args, timeout_seconds=min(12, timeout))
    except WorktreeError as exc:
        raise ValueError("Protected Git inventory is unavailable: " + str(exc)) from exc
    if len(raw) > 2_000_000:
        raise ValueError("Git inventory exceeds the scan budget")
    return [os.fsdecode(name) for name in raw.split(b"\0") if name]


def _literal(value):
    # Only relative literal selectors. In particular no Git magic, glob,
    # option reinterpretation, volume, device or protected metadata aliases.
    if not isinstance(value, str) or not value:
        raise SandboxDenied("COMMAND_DENIED", "Expected a nonempty workspace path")
    path = PurePosixPath(value)
    if (path.is_absolute() or ".." in path.parts
            or any(c in value for c in "\\:*?[\0")
            or any(protected_metadata_part(p, portable=True) for p in path.parts)):
        raise SandboxDenied("COMMAND_DENIED", "Use a literal relative workspace path for git ls-files")
    return path


def command_inventory(root, image, args, timeout):
    """Bind a name-only input for the approved built-in exec_command.

    The child still runs in its native view. The only information crossing
    into that view is the selection of names already in the admitted image.
    """
    argv = args.get("argv")
    if not isinstance(argv, list) or len(argv) < 2 or argv[1] != "ls-files":
        return None
    if not all(isinstance(arg, str) for arg in argv):
        return None
    if argv[0] != "git" and not (os.name == "nt" and argv[0].casefold() in {"git", "git.exe"}):
        return None
    raw_cwd = args.get("cwd", ".")
    if not isinstance(raw_cwd, str) or not raw_cwd or "\0" in raw_cwd:
        raise SandboxDenied("COMMAND_DENIED", "Git inventory requires a workspace directory")
    base = Path(raw_cwd)
    if base.is_absolute():
        try:
            base = base.resolve().relative_to(root)
        except (OSError, ValueError) as exc:
            raise SandboxDenied("COMMAND_DENIED", "Git inventory requires a workspace directory") from exc
    cwd = _literal(base.as_posix())
    if cwd.parts and str(cwd) not in image.directories:
        raise SandboxDenied("COMMAND_DENIED", "Git inventory requires an existing workspace directory")
    flags, paths, exact = set(), set(), set()
    positional = False
    for arg in argv[2:]:
        if not positional and arg == "--":
            positional = True
        elif not positional and arg.startswith("-"):
            flags.add(arg)
        else:
            selector = cwd / _literal(arg)
            paths.add(selector)
            # PurePosixPath removes a trailing slash or '/.'. Git uses both
            # to restrict the selector to descendants, even for an index hit.
            if not arg.endswith(("/", "/.")):
                exact.add(selector)
    others = bool(flags.intersection({"-o", "--others"}))
    if (flags.difference({"-z", "-c", "--cached", "-o", "--others", "--exclude-standard"})
            or others != ("--exclude-standard" in flags)):
        raise SandboxDenied("COMMAND_DENIED", "Use --cached or --others --exclude-standard and literal paths")
    cached = not others or bool(flags.intersection({"-c", "--cached"}))
    try:
        names = git_names(root, cached=cached, others=others, timeout=timeout)
    except ValueError as exc:
        raise SandboxDenied("GIT_BOUNDARY_UNAVAILABLE", "A protected Git file inventory could not be obtained") from exc
    visible = {name for name, _, _ in image.files} | set(image.directories)
    selected = []
    for name in names:
        path = PurePosixPath(name)
        if (path == cwd or not path.is_relative_to(cwd)
                or (paths and path not in exact and paths.isdisjoint(path.parents))):
            continue
        if any(protected_metadata_part(part, portable=True) for part in path.parts):
            continue
        if (name not in visible or str(path) != name or "\\" in name or ".." in path.parts
                or any(0xd800 <= ord(ch) <= 0xdfff for ch in name)):
            raise SandboxDenied("COMMAND_DENIED", "Git inventory includes paths outside the current workspace image")
        selected.append(path.relative_to(cwd).as_posix())
    return {"names": selected, "nul": "-z" in flags}
