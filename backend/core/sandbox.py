"""Host-owned native sandbox policy. Approval never disables OS isolation."""
from __future__ import annotations

import hashlib
import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

class SandboxDenied(RuntimeError):
    def __init__(self, code: str, detail: str, *, details: dict | None = None):
        super().__init__(detail)
        self.code = code
        self.details = dict(details or {})

    def result(self) -> dict:
        from backend.core.errors import error_payload
        if self.code == "NATIVE_OUTCOME_UNCONFIRMED":
            return {**error_payload(self.code, message=str(self), next_actions=[
                {"action": "inspect_effects_before_replanning", "effect": "Process cleanup is confirmed; verify the interrupted command outcome without automatic replay."}]),
                "effect_state": "ambiguous"}
        if self.code == "INVOCATION_JOURNAL_UNAVAILABLE":
            return {**error_payload(self.code, message=str(self), next_actions=[
                {"action": "inspect_project_storage", "effect": "Restore reliable invocation evidence before native execution; do not replay unknown calls."}]),
                "effect_state": "not_committed"}
        if self.code == "SANDBOX_CLEANUP_PENDING":
            return {**error_payload(self.code, message=str(self), details=self.details, next_actions=[
                {"action": "inspect_native_ownership", "effect": "Inspect retained launch and cleanup facts. New approval, elapsed time and deleting records do not prove native retirement."}]),
                "effect_state": getattr(self, "effect_state", "not_committed")}
        return {
            **error_payload(self.code, message=str(self), details=self.details, next_actions=[
                {"action": "inspect_native_execution",
                 "effect": "Use the recorded preparation, launch and cleanup facts. Internal runtime failures are Gitgo bugs, not user goal choices. Request permission only when the actual resource scope requires it; never retry unsandboxed."},
            ]),
            "effect_state": getattr(self, "effect_state", "not_committed"),
        }



def trusted_runtime_roots() -> tuple[Path, ...]:
    """Host-selected code and Python roots, never a model-supplied allowlist."""
    roots = [Path(__file__).resolve().parents[2], Path(sys.base_prefix), Path(sys.prefix)]
    if getattr(sys, "frozen", False):
        roots += [Path(sys.executable).parent, Path(getattr(sys, "_MEIPASS", sys.prefix))]
    try:
        return tuple(dict.fromkeys(root.resolve(strict=True) for root in roots))
    except (OSError, RuntimeError) as exc:
        raise SandboxDenied("SANDBOX_POLICY_INVALID", "Trusted runtime paths are unavailable.") from exc


def validate_runtime_separation(workspace: Path, roots) -> None:
    """A writable workspace cannot contain or sit inside trusted runtime roots."""
    try:
        workspace = workspace.resolve(strict=True)
        for raw in roots:
            root = Path(raw).resolve(strict=True)
            if workspace.is_relative_to(root) or root.is_relative_to(workspace):
                raise SandboxDenied("SANDBOX_POLICY_INVALID",
                    "The writable workspace overlaps trusted runtime code. "
                    "Use a separate runtime installation outside the execution workspace.")
    except (OSError, RuntimeError) as exc:
        if isinstance(exc, SandboxDenied):
            raise
        raise SandboxDenied("SANDBOX_POLICY_INVALID", "Trusted runtime paths are unavailable.") from exc


@dataclass(frozen=True)
class SandboxPolicy:
    workspace: Path
    memory_bytes: int = 512 * 1024 * 1024
    process_limit: int = 32
    cpu_seconds: int = 120
    # Optional Host-owned identity for a durable producer's recovery boundary.
    recovery_id: str = ""
    # Trusted per-invocation native read view, never inferred from tool JSON.
    read_roots: tuple[Path, ...] = ()
    metadata_roots: tuple[Path, ...] = ()

    def __post_init__(self):
        try:
            root = self.workspace.resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            raise SandboxDenied("SANDBOX_POLICY_INVALID", "The execution workspace is unavailable.") from exc
        if not root.is_dir() or root == Path(root.anchor):
            raise SandboxDenied("SANDBOX_POLICY_INVALID", "A concrete workspace directory is required.")
        validate_runtime_separation(root, trusted_runtime_roots())
        object.__setattr__(self, "workspace", root)
        readonly = []
        for raw in self.read_roots:
            path = Path(raw).absolute()
            if path == Path(path.anchor) or '..' in path.parts or path == root or path.is_relative_to(root):
                raise SandboxDenied("SANDBOX_POLICY_INVALID", "Invalid native read scope")
            path.stat()
            readonly.append(path)
        object.__setattr__(self, 'read_roots', tuple(dict.fromkeys(readonly)))
        object.__setattr__(self, 'metadata_roots', tuple(dict.fromkeys(Path(p).absolute() for p in self.metadata_roots)))
        if any(not p.is_dir() or p == Path(p.anchor) for p in self.metadata_roots):
            raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Invalid native metadata scope')
        import re
        if self.recovery_id and not re.fullmatch(r"[0-9a-f]{32}", self.recovery_id):
            raise SandboxDenied("SANDBOX_POLICY_INVALID", "Invalid native recovery identity")
        if min(self.memory_bytes, self.process_limit, self.cpu_seconds) <= 0:
            raise SandboxDenied("SANDBOX_POLICY_INVALID", "Sandbox resource limits must be positive.")

    @property
    def profile_name(self) -> str:
        digest = hashlib.sha256(os.path.normcase(str(self.workspace)).encode()).hexdigest()[:32]
        return "Gitgo.Workspace." + digest


def sandbox_environment(source: dict[str, str]) -> dict[str, str]:
    # Allowlist instead of guessing every possible credential variable name.
    allowed = {
        "SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT",
        "LANG", "LC_ALL", "TZ", "PYTHONIOENCODING", "PYTHONUTF8", "LOCALAPPDATA",
        # Host-selected search engine path; native filesystem policy still applies.
        "GITGO_RIPGREP_PATH",
    }
    env = {k: v for k, v in source.items() if k.upper() in allowed}
    env.update(PYTHONIOENCODING="utf-8", PYTHONUTF8="1",
               PYTHONDONTWRITEBYTECODE="1", GITGO_AGENT_TOOL="1")
    return env


def sandbox_popen(argv: list[str], policy: SandboxPolicy, *, launch_deadline=None, launch_check=None, **kwargs):
    validate_runtime_separation(policy.workspace, trusted_runtime_roots())
    if sys.platform == "darwin":
        from backend.core.sandbox_macos import popen
        return popen(argv, policy, **kwargs)
    if sys.platform == "win32":
        from backend.core.sandbox_windows import WindowsSandboxProcess
        return WindowsSandboxProcess(argv, policy=policy, launch_deadline=launch_deadline, launch_check=launch_check, **kwargs)
    if sys.platform == "linux":
        from backend.core.sandbox_linux import LinuxCgroup, LinuxSandboxProcess, trusted_bwrap
        if kwargs.get('pass_fds') or kwargs.get('close_fds') is False:
            raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Sandbox children cannot inherit Host descriptors.')
        if any(kwargs.get(stream) != subprocess.PIPE for stream in ('stdin', 'stdout', 'stderr')):
            raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Sandbox requires private stdio pipes.')
        bwrap = trusted_bwrap(policy.workspace)
        from backend.core.child_process import python_command
        # Empty root, private PID/network/user namespaces and private tmpfs.
        # Mount runtime trees read-only, never the host home, /etc or /run.
        command = [bwrap, "--die-with-parent", "--new-session",
                   "--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
                   "--cap-drop", "ALL", "--proc", "/proc", "--dev", "/dev",
                   "--tmpfs", "/tmp"]
        for name in ("/usr", "/bin", "/lib", "/lib64"):
            if Path(name).exists():
                command += ["--ro-bind", name, name]
        command += ["--dir", "/etc"]
        for name in ("/etc/ld.so.cache", "/etc/localtime"):
            if Path(name).is_file():
                command += ["--ro-bind", name, name]
        for root in trusted_runtime_roots():
            if not any(root.is_relative_to(Path(tree)) for tree in ("/usr", "/bin", "/lib", "/lib64")):
                command += ["--ro-bind", str(root), str(root)]
        for root in sorted(policy.metadata_roots, key=lambda p: (len(p.parts), str(p))):
            if not any(root == r or root.is_relative_to(r) for r in (*trusted_runtime_roots(), *policy.read_roots)):
                command += ['--dir', str(root)]
        for root in policy.read_roots:
            command += ["--ro-bind", str(root), str(root)]
        cgroup = LinuxCgroup(policy)
        process = None
        try:
            procs_fd = cgroup.procs_fd
            command += ["--dir", "/run",
                        "--bind-fd", str(procs_fd), "/run/gitgo-cgroup.procs",
                        "--bind", str(policy.workspace), str(policy.workspace),
                        "--chdir", str(kwargs.pop("cwd")), "--"]
            # Set limits inside the new PID namespace before loading tool code.
            bootstrap = (
                "import os,resource,sys;"
                # This is the only cgroup file exposed: it can move a visible
                # process INTO this invocation, never change limits or move out.
                "f=os.open('/run/gitgo-cgroup.procs',os.O_WRONLY);os.write(f,b'0');os.close(f);"
                f"resource.setrlimit(resource.RLIMIT_AS,({policy.memory_bytes},{policy.memory_bytes}));"
                f"resource.setrlimit(resource.RLIMIT_CPU,({policy.cpu_seconds},{policy.cpu_seconds}));"
                "resource.setrlimit(resource.RLIMIT_CORE,(0,0));"
                "os.execv(sys.argv[1],sys.argv[1:])"
            )
            # The packaged Host exposes a private Python role; do not treat its
            # executable as a general system interpreter.
            command += python_command(["-I", "-c", bootstrap, *argv])
            from backend.core.sandbox_seccomp import socket_filter
            with socket_filter(policy.workspace) as program:
                # bubblewrap consumes/closes this descriptor before tool exec.
                # No Host descriptor other than the three stdio pipes survives.
                command[1:1] = ['--seccomp', str(program.fileno())]
                kwargs.update(pass_fds=(program.fileno(), procs_fd), close_fds=True)
                process = LinuxSandboxProcess(command, cgroup=cgroup, **kwargs)
                try:
                    cgroup.watch(process.pid, policy.cpu_seconds)
                except (OSError, RuntimeError) as exc:
                    raise SandboxDenied('SANDBOX_LAUNCH_DENIED',
                        f'Native resource accounting monitor could not start: {exc}') from exc
            return process
        except BaseException as exc:
            if process is None:
                exc.cleanup = cgroup.close()
            else:
                exc.effect_state = "ambiguous"
                exc.started_pid = process.pid
                try:
                    exc.cleanup = process.abort_sandbox()
                    exc.exit_code = process.returncode
                except Exception:
                    exc.cleanup = {"complete": False, "mode": "linux-cgroup",
                                   "issues": ["native_cleanup_failed"]}
                finally:
                    for stream in (process.stdin, process.stdout, process.stderr):
                        if stream is not None:
                            try:
                                stream.close()
                            except OSError:
                                pass
            raise
    raise SandboxDenied("SANDBOX_UNAVAILABLE", "No native sandbox backend is available on this platform.")

def _module_cache_path(local: Path) -> Path:
    # Private per-launch file. The Host preflight and the child must measure
    # and export the same path, including the Windows-specific short leaf.
    return local / ("PSCache.bin" if os.name == "nt" else "ModuleAnalysisCache")


def prepare_child_environment(workspace: str) -> None:
    """Put shell/profile/cache/temp writes inside the already isolated workspace.

    The outer Windows CreateProcess needs the real LOCALAPPDATA to locate its
    AppContainer profile. Rebind user folders only after entering the container.
    """
    # Host already canonicalized this path before launch. Strict resolution
    # here would probe ancestors that AppContainer intentionally cannot read.
    root = Path(workspace)
    home = (root / ".gitgo" / "sandbox" / "home").resolve(strict=False)
    if not home.is_relative_to(root):
        raise SandboxDenied("SANDBOX_POLICY_INVALID", "Sandbox home escapes the workspace.")
    folders = child_environment_paths(root)
    for folder in set(folders.values()):
        folder.mkdir(parents=True, exist_ok=True)
    os.environ.update({key: str(value) for key, value in folders.items()})
    os.environ["PSModuleAnalysisCachePath"] = str(_module_cache_path(folders["LOCALAPPDATA"]))
    from .windows_python_temp import install_private_mkdir
    install_private_mkdir()


def child_environment_paths(root: Path) -> dict[str, Path]:
    """Bound Windows process environment paths before any native launch.

    Python accepts long filesystem paths, but Windows nested process startup
    can hang when private user/temp paths exceed MAX_PATH. Do not rely on the
    interpreter's long-path awareness for these operating-system inputs.
    """
    home = root / ".gitgo" / "sandbox" / "home"
    folders = {"USERPROFILE": home, "HOME": home, "APPDATA": home / "Roaming",
               "LOCALAPPDATA": home / "Local", "TEMP": home / "Temp",
               "TMP": home / "Temp", "TMPDIR": home / "Temp"}
    if os.name == "nt":
        # MAX_PATH includes the trailing NUL and counts UTF-16 code units.
        paths = (*folders.values(), _module_cache_path(folders["LOCALAPPDATA"]))
        if any(len(str(path).encode("utf-16-le", "surrogatepass")) // 2 >= 260 for path in paths):
            raise SandboxDenied("SANDBOX_POLICY_INVALID",
                "Private sandbox user/temp paths exceed the supported Windows startup limit; use a shorter runtime-state location.")
    return folders
