"""Native-only tool process entry.

Every child handler comes from the trusted typed registry and is launched via
sandbox_popen. Unsupported platforms/capabilities and unknown handlers fail
closed; there is no ordinary-user subprocess retry. JSON transport remains a
legacy tool protocol, not a trusted Host execution envelope.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.core.child_process import owned_child_cwd, tool_runner_command
from backend.core.protocol_io import dump_protocol_json
from backend.core.sandbox import SandboxDenied


@dataclass
class SubprocessResult:
    """子进程执行结果。"""
    success: bool
    data: dict | None = None
    error: str = ""
    exit_code: int = -1
    duration_ms: float = 0.0
    timed_out: bool = False
    stderr: str = ""
    stderr_partial: bool = False
    effect_state: str = ""
    cleanup: dict | None = None
    started: bool = False
    launch_state: str = "unknown"
    evidence_state: str = "not_required"
    invocation_id: str = ""
    host_denial: bool = False


class ProcessToolRunner:
    """通过子进程执行工具，提供进程隔离 + 超时强杀。

    协议：
    - stdin → JSON: {"tool_name": "...", "args": {...}}
    - stdout → JSON: {"success": true, "data": {...}} 或 {"success": false, "error": "..."}
    - stderr → 诊断日志（不解析，超时等场景下返回）
    """

    def __init__(self, timeout: float = 60.0):
        self._timeout = timeout

    def run(self, tool_name: str, args: dict,
            timeout: float | None = None,
            cancellation_event: threading.Event | None = None,
            *, read_binding=None, native_invocation=None) -> SubprocessResult:
        observation = {}
        try:
            result = self._run(tool_name, args, timeout, cancellation_event,
                               read_binding=read_binding, observation=observation, native_invocation=native_invocation)
        except BaseException:
            # _run's finally already attempted native retirement. Even a
            # thread-level interruption must not leave a stale live-owner skip.
            if observation.get("native_record") is not None:
                observation["native_record"].finish(observation)
            raise
        result.started = observation.get("started", False)
        result.launch_state = "started" if result.started else observation.get("launch_state", "not_started")
        result.cleanup = observation.get("cleanup", result.cleanup)
        if result.cleanup is None and result.launch_state in {"unknown", "started"}:
            result.cleanup = {"complete": False, "mode": "unknown", "issues": ["native_cleanup_not_observed"]}
        record = observation.get("native_record")
        if record is not None:
            observation.update(launch_state=result.launch_state, cleanup=result.cleanup)
            record.finish(observation)
            result.evidence_state = "failed" if record.failed else "committed"
            result.invocation_id = record.record["invocation_id"]
        return result

    def _run(self, tool_name, args, timeout, cancellation_event, *, read_binding, observation, native_invocation):
        """在子进程中执行工具。

        Args:
            tool_name: 工具名（对应 runner.py 中的注册表）
            args: 工具参数
            timeout: 超时秒数，None 则使用实例默认值
        """
        effective_timeout = timeout if timeout is not None else self._timeout
        input_data = {"tool_name": tool_name, "args": args}
        debug = None
        start = time.monotonic()

        # A cancellation already observed by the Host must not launch any
        # code. Checking only after Popen permits avoidable side effects.
        if cancellation_event is not None and cancellation_event.is_set():
            return SubprocessResult(
                success=False, error=f"tool '{tool_name}' cancelled before execution",
                duration_ms=(time.monotonic() - start) * 1000,
                effect_state="not_committed",
            )

        try:
            from backend.core.process_control import attach_kill_job, close_job, creation_flags
            from backend.core.tools.runner import handler_bindings
            binding = handler_bindings().get(tool_name)
            if binding is None:
                raise SandboxDenied("SANDBOX_POLICY_INVALID", "Unknown Host-registered process handler.")
            # Every registered child handler is native; missing names or future
            # registrations can never fall through to ordinary subprocess.Popen.
            if read_binding is not None:
                from .read_approval import ActiveRead, NativeReadBinding
                if (type(read_binding) not in {ActiveRead, NativeReadBinding}
                        or binding.execution_contract.file_action not in {'read_existing_file', 'read_resource'}
                        or type(read_binding) is ActiveRead and binding.execution_contract.file_action != 'read_existing_file'):
                    raise SandboxDenied("SANDBOX_POLICY_INVALID", "Invalid approved read handoff")
                payload = read_binding.payload(args)
                if payload is not None:
                    input_data["_approved_read"] = payload
                effective_timeout = min(effective_timeout, read_binding.remaining())
            child_env = os.environ.copy()
            source_root = Path(__file__).resolve().parents[3]
            from backend.core.sandbox import SandboxPolicy, sandbox_environment, sandbox_popen
            workspace = args.get("_workspace") or args.get("workspace_path")
            if not workspace:
                raise SandboxDenied("SANDBOX_POLICY_INVALID", "Host execution workspace is required.")
            from .execution_contract import NativeInvocation
            if native_invocation is None:
                native_invocation = NativeInvocation.compile(tool_name, args, effective_timeout)
            if type(native_invocation) is not NativeInvocation:
                raise SandboxDenied("SANDBOX_POLICY_INVALID", "Host invocation snapshot required")
            native_invocation.check(tool_name, args, effective_timeout)
            policy = native_invocation.policy
            if policy.read_roots:
                from .read_approval import NativeReadBinding
                if type(read_binding) is not NativeReadBinding:
                    raise SandboxDenied('SANDBOX_POLICY_INVALID', 'Read scope requires a live canonical admission')
                if sys.platform == 'linux' and input_data.get('_approved_read'):
                    input_data['_approved_read'] = {**input_data['_approved_read'], 'version': 2, 'private_mount': True}
            if tool_name == "workbench_debug_python":
                from backend.core.workbench.debug_runtime import active_run
                debug = active_run(native_invocation)
            child_env = sandbox_environment(child_env)
            if debug is not None and sys.platform == "linux":
                # Several debugpy threads can each reserve a 64 MiB glibc
                # arena before the first stop. Keep the existing address,
                # resident memory and process limits for this launch.
                child_env["MALLOC_ARENA_MAX"] = "2"
            input_data["_native_sandbox_workspace"] = str(policy.workspace)
            # Read views have a private writable execution home and a distinct
            # logical, read-only project. The admitted arguments remain sealed.
            input_data["args"] = {**args, "_workspace": str(args.get('_workspace') or policy.workspace)}
            launch_options = {}
            if sys.platform == 'win32':
                from backend.core.windows_sandbox_native import require_retired_jobs
                launch_deadline = start + effective_timeout

                def check_launch():
                    if cancellation_event is not None and cancellation_event.is_set():
                        raise SandboxDenied("TOOL_CANCELLED", f"Tool '{tool_name}' cancelled before launch.")
                    if time.monotonic() >= launch_deadline or (
                        read_binding is not None and read_binding.remaining() <= 0
                    ):
                        raise SandboxDenied("TOOL_TIMEOUT", f"Tool '{tool_name}' reached its deadline before launch.")

                require_retired_jobs(deadline=min(launch_deadline, time.monotonic() + 3))
                check_launch()
                launch_options = {"launch_deadline": launch_deadline, "launch_check": check_launch}
            from .native_invocation_scope import prepare_native_record
            # Commit intent before entering the OS launch window. A kill after
            # this point leaves unknown evidence, never permission to replay.
            observation["native_record"] = prepare_native_record(native_invocation)
            if sys.platform == "darwin":
                from backend.core.macos_broker_client import active, run as run_broker
                if active():
                    return run_broker(native_invocation, input_data, observation,
                                      cancellation_event, effective_timeout)
            try:
                command = tool_runner_command()
                if debug is not None:
                    command = [*command, "--workbench-debug-stdio", str(policy.workspace)]
                proc = sandbox_popen(
                    command, policy,
                    **({"invocation_id": observation["native_record"].record["invocation_id"]}
                       if sys.platform == "darwin" else {}),
                    # The daemon may start outside the package root.
                    cwd=str(owned_child_cwd(source_root)),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="strict",
                    env=child_env,
                    creationflags=creation_flags(),
                    start_new_session=sys.platform != "win32",
                    **launch_options,
                )
            except BaseException as exc:
                observation["cleanup"] = getattr(exc, "cleanup", None)
                pid = getattr(exc, "started_pid", None)
                if pid is not None:
                    observation.update(started=True, pid=pid, exit_code=getattr(exc, "exit_code", None))
                raise
            observation["started"] = True
            observation["native_record"].started(proc.pid)
            if not getattr(proc, "_gitgo_job_handle", None):
                proc._gitgo_job_handle = attach_kill_job(proc)
            from backend.core.sandbox_io import BoundedCommunication
            communication = BoundedCommunication(proc)
            if debug is not None:
                drain = communication.drain_stderr()
                try:
                    data = debug.drive(proc, native_invocation, self._kill_tree)
                finally:
                    drain.join(timeout=.25)
                return SubprocessResult(success=True, data=data, exit_code=proc.returncode,
                                        stderr=communication.stderr_snapshot(), stderr_partial=drain.is_alive(),
                                        duration_ms=(time.monotonic() - start) * 1000)

            try:
                payload = dump_protocol_json(input_data)
                stdout_str = ""
                stderr_str = ""
                first = True
                while True:
                    if read_binding is not None:
                        # Revocation during launch/read also terminates the
                        # native tree before the pipeline releases its pins.
                        read_binding.remaining()
                    if cancellation_event is not None and cancellation_event.is_set():
                        self._kill_tree(proc)
                        return SubprocessResult(
                            success=False,
                            error=f"tool '{tool_name}' cancelled",
                            effect_state="ambiguous",
                            stderr=communication.stderr_snapshot(), stderr_partial=True,
                            exit_code=-1,
                            duration_ms=(time.monotonic() - start) * 1000,
                        )
                    elapsed = time.monotonic() - start
                    if elapsed >= effective_timeout:
                        raise subprocess.TimeoutExpired(proc.args, effective_timeout)
                    try:
                        stdout_str, stderr_str = communication.communicate(
                            input=payload if first else None,
                            timeout=min(0.2, effective_timeout - elapsed),
                        )
                        break
                    except subprocess.TimeoutExpired:
                        first = False
                        continue
                if read_binding is not None:
                    read_binding.remaining()
                duration_ms = (time.monotonic() - start) * 1000
                close_job(getattr(proc, "_gitgo_job_handle", None))
                proc._gitgo_job_handle = None

                if proc.returncode != 0:
                    denial = SandboxDenied("SANDBOX_EXECUTION_FAILED",
                        "Sandboxed runtime exited without a tool result. Inspect captured diagnostics.")
                    denial.effect_state = "ambiguous"
                    return SubprocessResult(success=True, data=denial.result(),
                        exit_code=proc.returncode, duration_ms=duration_ms,
                        stderr=stderr_str)

                result = json.loads(stdout_str)
                return SubprocessResult(
                    success=result.get("success", False),
                    data=result.get("data"),
                    error=result.get("error", ""),
                    exit_code=0,
                    duration_ms=duration_ms,
                    stderr=stderr_str,
                    cleanup=getattr(proc, "_gitgo_cleanup", None),
                )

            except subprocess.TimeoutExpired:
                duration_ms = (time.monotonic() - start) * 1000
                self._kill_tree(proc)
                return SubprocessResult(
                    success=False,
                    error=f"tool '{tool_name}' timed out after {effective_timeout}s" +
                          ("; detached descendant cleanup not confirmed" if not getattr(proc, "_gitgo_cleanup", {}).get("complete", True) else ""),
                    exit_code=-1,
                    duration_ms=duration_ms,
                    timed_out=True,
                    effect_state="ambiguous",
                    stderr=communication.stderr_snapshot(), stderr_partial=True,
                    cleanup=getattr(proc, "_gitgo_cleanup", None),
                )

        except SandboxDenied as exc:
            observation["cleanup"] = getattr(exc, "cleanup", None)
            observation["launch_state"] = "unknown" if getattr(exc, "effect_state", "") == "ambiguous" else "not_started"
            spawned = locals().get("proc")
            if spawned is not None:
                self._kill_tree(spawned)
            return SubprocessResult(
                success=True, data=exc.result(), host_denial=True,
                stderr=communication.stderr_snapshot() if "communication" in locals() else "",
                stderr_partial=True,
                duration_ms=(time.monotonic() - start) * 1000,
            )
        except FileNotFoundError as exc:
            observation["cleanup"] = getattr(exc, "cleanup", None)
            ambiguous = getattr(exc, 'effect_state', '') == 'ambiguous'
            observation['launch_state'] = 'unknown' if ambiguous else 'not_started'
            duration_ms = (time.monotonic() - start) * 1000
            from backend.core.errors import error_payload
            return SubprocessResult(
                success=True, host_denial=True, data={**error_payload('SANDBOX_LAUNCH_DENIED',
                    message='The native launcher could not open a required path. The OS error does not identify a missing Python module.',
                    details={'error_type': type(exc).__name__, 'errno': exc.errno,
                             'winerror': getattr(exc, 'winerror', None), 'detail': str(exc)[:1500]},
                    next_actions=[{'action': 'inspect_native_launch',
                                   'effect': 'Inspect runtime, executable and sandbox preparation facts before retrying. Do not change the task goal or retry unsandboxed.'}]),
                    'effect_state': 'ambiguous' if ambiguous else 'not_committed',
                    'execution_state': 'unknown' if ambiguous else 'not_started'},
                exit_code=-1,
                duration_ms=duration_ms,
            )
        except Exception as exc:
            observation["cleanup"] = getattr(exc, "cleanup", None)
            spawned = locals().get("proc")
            observation['launch_state'] = ('started' if spawned is not None else
                'unknown' if getattr(exc, 'effect_state', '') == 'ambiguous' else 'not_started')
            if spawned is not None and spawned.poll() is None:
                self._kill_tree(spawned)
            duration_ms = (time.monotonic() - start) * 1000
            return SubprocessResult(
                success=False,
                error=(f"Debug adapter stopped: {exc}" if debug is not None
                       else f"subprocess spawn failed: {exc}"),
                timed_out=debug is not None and isinstance(exc, TimeoutError),
                stderr=communication.stderr_snapshot() if "communication" in locals() else "",
                stderr_partial=True,
                effect_state=getattr(exc, "effect_state", "ambiguous" if observation.get("started") else ""),
                exit_code=-1,
                duration_ms=duration_ms,
                cleanup=getattr(spawned, "_gitgo_cleanup", None),
            )

        finally:
            spawned = locals().get("proc")
            if spawned is not None:
                from backend.core.process_control import close_job
                try:
                    close_job(getattr(spawned, "_gitgo_job_handle", None))
                    spawned._gitgo_job_handle = None
                    if hasattr(spawned, "close_sandbox"):
                        spawned.close_sandbox()
                    observation["cleanup"] = getattr(spawned, "_gitgo_cleanup", None) or {
                        "complete": False, "mode": "unknown", "issues": ["native_cleanup_not_observed"]}
                except Exception:
                    # Preserve the tool result; retirement failure is a separate
                    # Host fact and keeps admission owners in the Pipeline.
                    observation["cleanup"] = {"complete": False, "mode": "unknown",
                        "issues": ["native_cleanup_failed"]}
                # A transport's sentinel -1 is not an observed OS exit code.
                observation["exit_code"] = spawned.poll()
                for stream in (spawned.stdin, spawned.stdout, spawned.stderr):
                    if stream is not None:
                        try:
                            stream.close()
                        except OSError:
                            pass

    @staticmethod
    def _kill_tree(proc: subprocess.Popen) -> None:
        """强制杀死进程树。

        Windows: taskkill /F /T /PID
        Unix: os.killpg (需要进程组)
        """
        from backend.core.process_control import terminate_tree
        terminate_tree(proc, getattr(proc, "_gitgo_job_handle", None))
        proc._gitgo_job_handle = None
