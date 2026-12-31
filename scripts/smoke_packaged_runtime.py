"""Exercise the frozen Host, Daemon and isolated tool runner as one product."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import queue
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.core.child_process import INTERNAL_ROLE_FLAG, TOOL_RUNNER_ROLE
from backend.core.config import Config, ConfigManager, ProjectConfig
from backend.version import __version__


def _read_lines(stream, output: queue.Queue) -> None:
    for line in stream:
        if line.strip():
            output.put(line)


class ProtocolClient:
    def __init__(self, executable: Path, env: dict[str, str], *, arguments: list[str] | None = None):
        self.process = subprocess.Popen(
            [str(executable), *(arguments or [])],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        self.lines: queue.Queue[str] = queue.Queue()
        self.reader = threading.Thread(
            target=_read_lines, args=(self.process.stdout, self.lines), daemon=True,
        )
        self.reader.start()
        try:
            started = self._next_message(30)
            if started.get("type") != "host_started":
                raise RuntimeError(f"packaged Host handshake failed: {started}")
            self.host_version = started.get('host_version')
        except BaseException:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait(timeout=5)
            raise

    def _next_message(self, timeout: float) -> dict:
        try:
            return json.loads(self.lines.get(timeout=timeout))
        except queue.Empty as exc:
            stderr = self.process.stderr.read(2000) if self.process.poll() is not None else ""
            raise TimeoutError(f"packaged Host response timed out; stderr={stderr}") from exc

    def call(self, operation: str, arguments: dict | None = None, timeout: float = 30) -> dict:
        # Windows clocks can return the same value for consecutive calls.
        # Request identity must remain unique independently of clock precision.
        request_id = f"smoke-{uuid.uuid4().hex}"
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps({
            "protocol_version": 1,
            "type": "request",
            "request_id": request_id,
            "operation": operation,
            "arguments": arguments or {},
        }) + "\n")
        self.process.stdin.flush()
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"packaged operation timed out: {operation}")
            message = self._next_message(remaining)
            if message.get("type") == "response" and message.get("request_id") == request_id:
                return message

    def close(self) -> None:
        if self.process.stdin is not None:
            self.process.stdin.close()
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
            raise RuntimeError("packaged Host did not terminate its Daemon tree")


def validate_search_bundle(executable: Path) -> None:
    """A developer PATH must never mask a missing or mismatched release asset."""
    directory = executable.resolve().parent
    name = "rg.exe" if os.name == "nt" else "rg"
    manifest = json.loads((directory / "ripgrep-manifest.json").read_text(encoding="utf-8"))
    if manifest.get("binary") != name:
        raise ValueError("Packaged search manifest names an unexpected binary")
    for filename, field in ((name, "sha256"), ("ripgrep-notices.txt", "notices_sha256")):
        with (directory / filename).open("rb") as handle:
            digest = hashlib.file_digest(handle, "sha256").hexdigest()
        if digest != manifest.get(field):
            raise ValueError(f"Packaged search asset integrity mismatch: {filename}")


def state_inventory(root: Path, workspace: Path, executable: Path) -> dict:
    """Read-only failure evidence; never open a writer to identify a store."""
    from backend.core.storage.paths import _existing_project_identity, _read_project_id
    identities = {}
    for role, path in (("workspace", workspace), ("maintenance_catalog", root / "maintenance-catalog"),
                       ("host_cwd", Path.cwd()),
                       ("daemon_cwd", executable.parent)):
        try:
            identity = _existing_project_identity(path)
            identities[role] = {"workspace": str(path),
                "identity_file": str(identity) if identity else "",
                "project_id": _read_project_id(identity) if identity else ""}
        except (OSError, ValueError, RuntimeError) as exc:
            identities[role] = {"workspace": str(path), "error": str(exc)}
    return {"state_databases": sorted(str(path.relative_to(root)) for path in
            (root / "state" / "projects").glob("*/state.sqlite3")),
            "identity_candidates": identities}


def continuity_stores(root: Path, workspace: Path) -> tuple[list[Path], list[Path]]:
    """Accept the fixture's project and its optional ten-second maintenance catalog."""
    def identity(path):
        return str(uuid.UUID((path / ".gitgo" / "project-id").read_text(encoding="ascii").strip()))

    projects = root / "state" / "projects"
    conversation = projects / identity(workspace)
    maintenance = root / "maintenance-catalog"
    catalogs = [projects / identity(maintenance)] if (maintenance / ".gitgo" / "project-id").is_file() else []
    if conversation in catalogs:
        raise AssertionError("The workspace and maintenance catalog share a project identity")
    expected = {conversation, *catalogs}
    actual = set(projects.iterdir())
    if actual != expected or not all(path.is_dir() for path in actual):
        raise AssertionError(f"Unexpected project stores: {sorted(str(path) for path in actual)}")
    return [conversation], catalogs


def smoke(executable: Path) -> None:
    executable = executable.resolve()
    if not executable.is_file():
        raise FileNotFoundError(executable)
    validate_search_bundle(executable)
    from scripts.check_native_reads import check
    check(executable)
    # Protocol startup alone does not load every registered tool. Exercise the
    # same implementation identity used by actual admissions/approvals, rather
    # than relaxing a missing-module failure inside the authority boundary.
    probe = subprocess.run([str(executable), INTERNAL_ROLE_FLAG, "python", "-I", "-c",
        "from backend.core.loop.permission_broker import _runtime_implementation_digest;"
        "from backend.core.workbench.sheets import _validate;"
        "from backend.core.native_sandbox import get_native;"
        "from backend.core.native_diff import DiffLibrary,installed_path;"
        "from backend.core.text_diff import unified_diff;"
        "assert DiffLibrary(installed_path()).matches(['a','b'],['x','a','b'])==[(0,1,2),(2,3,0)];"
        "a=[str(i) for i in range(1200)];b=a.copy();b[123]='changed';"
        "assert '+changed' in list(unified_diff(a,b,fromfile='a',tofile='b'));"
        "import sys;caps=get_native().call(op='capabilities');assert caps['abi']==1;"
        "assert sys.platform!='linux' or (caps.get('linux_cgroup_version')==3 and caps.get('linux_filter_version')==1 and caps.get('linux_directory_version')==1);"
        "_validate({'nbformat':4,'nbformat_minor':5,'metadata':{},'cells':[]});"
        "print(_runtime_implementation_digest())"],
        capture_output=True, text=True, encoding="utf8", errors="replace", timeout=30)
    digest = probe.stdout.strip()
    if probe.returncode or len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
        raise RuntimeError("Packaged tool identity or workbench validation is unavailable: " + probe.stderr[-2000:])

    with tempfile.TemporaryDirectory(prefix="gitgo-packaged-smoke-") as raw:
        root = Path(raw)
        workspace = root / "workspace"
        workspace.mkdir()
        (workspace / "smoke.txt").write_text("packaged runtime\n", encoding="utf-8")
        config_path = root / "config.json"
        project = ProjectConfig(name="Packaged Smoke")
        project.workspace_path = str(workspace)
        ConfigManager.save(Config(projects=[project]), config_path, allow_empty=True)
        llm_path = root / "llm_config.json"
        llm_path.write_text('{"providers":[],"active_provider":""}', encoding="utf-8")

        env = os.environ.copy()
        env.update({
            "GITGO_CONFIG_PATH": str(config_path),
            "GITGO_STATE_HOME": str(root / "state"),
            "GITGO_LLM_CONFIG_PATH": str(llm_path),
            "GITGO_LLM_SECRET_PATH": str(root / "provider_secrets.json"),
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        })
        # Development overrides must not hide a missing bundled release asset.
        env.pop("GITGO_RIPGREP_PATH", None)
        observations = []
        def observe(stage):
            observations.append({"stage": stage, **state_inventory(root, workspace, executable)})

        tool = subprocess.run(
            [str(executable), INTERNAL_ROLE_FLAG, TOOL_RUNNER_ROLE],
            input=json.dumps({"tool_name": "file_list", "args": {"path": "."}}),
            cwd=workspace,
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=30,
            check=False,
        )
        if tool.returncode != 0:
            raise RuntimeError(f"packaged tool runner exited {tool.returncode}: {tool.stderr}")
        tool_result = json.loads(tool.stdout)
        names = {item["name"] for item in tool_result.get("data", {}).get("files", [])}
        if not tool_result.get("success") or "smoke.txt" not in names:
            raise RuntimeError(f"packaged tool runner returned invalid result: {tool_result}")
        observe("file_list")

        search = subprocess.run(
            [str(executable), INTERNAL_ROLE_FLAG, TOOL_RUNNER_ROLE],
            input=json.dumps({"tool_name": "search_text", "args": {
                "_workspace": str(workspace), "pattern": "packaged runtime", "literal": True}}),
            cwd=workspace, env=env, text=True, encoding="utf-8", errors="replace",
            capture_output=True, timeout=30, check=False,
        )
        search_result = json.loads(search.stdout)
        data = search_result.get("data", {})
        if (search.returncode or not search_result.get("success") or data.get("engine") != "ripgrep"
                or data.get("complete") is not True or data.get("count") != 1):
            raise RuntimeError(f"packaged ripgrep search failed: {search_result}")
        observe("search_text")

        nested_python = subprocess.run(
            [str(executable), INTERNAL_ROLE_FLAG, TOOL_RUNNER_ROLE],
            input=json.dumps({
                "tool_name": "exec_command",
                "args": {
                    "_workspace": str(workspace),
                    "cwd": ".",
                    "argv": ["python", "-B", "-c", "print('packaged-python-ok')"],
                },
            }),
            cwd=workspace,
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=30,
            check=False,
        )
        nested_result = json.loads(nested_python.stdout)
        nested_data = nested_result.get("data", {})
        if (
            nested_python.returncode != 0
            or not nested_result.get("success")
            or not nested_data.get("success")
            or nested_data.get("stdout") != "packaged-python-ok\n"
        ):
            raise RuntimeError(
                "packaged nested Python execution failed: "
                f"returncode={nested_python.returncode} result={nested_result} "
                f"stderr={nested_python.stderr}"
            )
        observe("nested_python")

        client = ProtocolClient(executable, env)
        try:
            observe("host_started")
            if client.host_version != __version__:
                raise RuntimeError('Packaged Host product version differs from source')
            if os.name == "nt":
                terminals = client.call("config.terminals", timeout=30)
                if (not terminals.get("ok") or
                        terminals.get("result", {}).get("verification", {}).get("reference_packages", 0) < 1):
                    raise RuntimeError("Frozen Host cannot read bundled terminal provenance references")
            overview = client.call("project.overview", timeout=10)
            projects = overview.get("result", {}).get("projects", [])
            if not overview.get("ok") or not any(p.get("name") == project.name for p in projects):
                raise RuntimeError(f"packaged project overview failed: {overview}")
            observe("project_overview")

            # These requests must fail before a Provider or Daemon is touched.
            # They prove that the frozen Host contains the same Unicode and
            # byte-integrity boundary as the source runtime.
            corrupt = client.call(
                "runtime.chat",
                {"project": project.name, "message": "bad\udcaf"},
            )
            corrupt_code = str((corrupt.get("error") or {}).get("code") or "")
            if corrupt.get("ok") or corrupt_code != "INPUT_ENCODING_CORRUPTED":
                raise RuntimeError(f"packaged Host accepted corrupt Unicode: {corrupt}")

            canary = "请解释罕见字符𠮷"
            digest_mismatch = client.call(
                "runtime.chat",
                {
                    "project": project.name,
                    "message": canary,
                    "message_utf8_sha256": hashlib.sha256(b"different").hexdigest(),
                },
            )
            mismatch_code = str((digest_mismatch.get("error") or {}).get("code") or "")
            if digest_mismatch.get("ok") or mismatch_code != "INPUT_INTEGRITY_MISMATCH":
                raise RuntimeError(f"packaged Host accepted a mismatched prompt digest: {digest_mismatch}")
            observe("rejected_inputs")

            # Manual compaction starts an offline project's Daemon before it
            # checks the process id. PROCESS_NOT_FOUND is expected; a Host or
            # Daemon startup failure is not.
            compact = client.call(
                "runtime.compact",
                {"project": project.name, "process_id": "smoke-missing"},
                timeout=60,
            )
            error_code = str((compact.get("error") or {}).get("code") or "")
            if error_code == "DAEMON_START_FAILED":
                raise RuntimeError(f"packaged Daemon failed to start: {compact}")
            observe("runtime_compact")

            status = client.call("runtime.status", {"project": project.name}, timeout=15)
            if not status.get("ok") or not status.get("result", {}).get("daemon_online"):
                raise RuntimeError(f"packaged runtime status is not online: {status}")
            observe("runtime_status")
        finally:
            client.close()

        observe("host_closed")
        try:
            stores, _ = continuity_stores(root, workspace)
            if not (stores[0] / "state.sqlite3").is_file():
                raise FileNotFoundError("Missing packaged workspace state database")
        except (AssertionError, OSError, ValueError) as exc:
            raise RuntimeError(f"Unexpected packaged project storage: {exc}; "
                f"stage evidence={json.dumps(observations, ensure_ascii=True)}") from exc

    print("Packaged Host/Daemon/tool-runner smoke passed")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", type=Path, required=True)
    args = parser.parse_args()
    smoke(args.host)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
