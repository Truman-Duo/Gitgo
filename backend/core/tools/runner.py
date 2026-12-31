"""gitgo Tool Runner —— 子进程工具执行入口点。

由 ProcessToolRunner 通过 subprocess 调用：
    python -m backend.core.tools.runner

协议：
- stdin:  {"tool_name": "...", "args": {...}}
- stdout: {"success": true, "data": {...}} 或 {"success": false, "error": "..."}
- stderr: 诊断日志（不解析）

工具注册表：
    只读取发行代码 backend.core.tools.registrations 的显式原生执行声明。
    完整注册失败则拒绝执行；环境变量不能选取注册模块。
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Callable
from dataclasses import dataclass
from backend.core.loop.execution_contract import ExecutionContract, ExecutionType
from backend.core.protocol_io import dump_protocol_json, write_utf8_line
from backend.core.tools.workspace_tools import WorkspaceScopeError


# ── Tool Registry ──────────────────────────────────────────

@dataclass(frozen=True)
class HandlerBinding:
    function: Callable
    execution_contract: ExecutionContract


_TOOL_REGISTRY: dict[str, HandlerBinding] = {}


def register(name: str, fn: Callable, execution_contract: ExecutionContract) -> None:
    """Child roles cannot register an ordinary Host process path."""
    if not callable(fn) or not isinstance(execution_contract, ExecutionContract):
        raise ValueError("Handler requires a Host execution contract")
    if execution_contract.kind != ExecutionType.NATIVE_PROCESS:
        raise ValueError("Child handlers require native process execution")
    if name in _TOOL_REGISTRY:
        raise ValueError("Duplicate child handler registration")
    _TOOL_REGISTRY[name] = HandlerBinding(fn, execution_contract)


def unregister(name: str) -> None:
    _TOOL_REGISTRY.pop(name, None)


def handler_bindings() -> dict[str, HandlerBinding]:
    """Build a closed trusted registry atomically; no environment-selected modules."""
    from backend.core.tools.registrations import register_all
    bindings = {}
    def collect(name, fn, contract):
        if name in bindings or not callable(fn) or not isinstance(contract, ExecutionContract):
            raise ValueError("Invalid or duplicate child handler registration")
        if contract.kind != ExecutionType.NATIVE_PROCESS:
            raise ValueError("Child handlers require native process execution")
        bindings[name] = HandlerBinding(fn, contract)
    register_all(collect)
    return bindings


def _auto_import_registrations() -> None:
    # Do not swallow a partial registration failure and continue with a subset.
    bindings = handler_bindings()
    _TOOL_REGISTRY.clear()
    _TOOL_REGISTRY.update(bindings)


# ── Main Entry Point ───────────────────────────────────────

def main(argv: list[str] | None = None) -> None:
    """从 stdin 读取 tool_name + args → 执行 → stdout 输出 result。

    由 ProcessToolRunner 通过 subprocess 调用。
    所有异常都被捕获并返回 error——不会让子进程崩溃传播到 daemon。
    """
    # Only the actual entry points own process argv. Library callers use the
    # normal stdin protocol even when their parent has unrelated CLI options.
    arguments = [] if argv is None else argv
    if len(arguments) == 2 and arguments[0] == "--workbench-debug-stdio":
        from backend.core.workbench.python_adapter import adapter_main
        adapter_main(arguments[1])
        return
    if arguments:
        _emit_error("Unexpected tool runner arguments")
        return
    try:
        buffer = getattr(sys.stdin, "buffer", None)
        raw = buffer.read().decode("utf-8") if buffer is not None else sys.stdin.read()
        request = json.loads(raw)
    except (json.JSONDecodeError, Exception) as exc:
        _emit_error(f"invalid stdin JSON: {exc}")
        return

    sandbox_workspace = request.get("_native_sandbox_workspace")
    if sandbox_workspace:
        from backend.core.sandbox import SandboxDenied, prepare_child_environment
        try:
            prepare_child_environment(str(sandbox_workspace))
        except SandboxDenied as exc:
            _emit_success(exc.result())
            return
        except OSError as exc:
            _emit_success(SandboxDenied(getattr(exc, 'code', 'SANDBOX_HOME_PREPARATION_FAILED'),
                f"Cannot prepare private sandbox home: {exc}", details={
                    'phase': getattr(exc, 'stage', 'create_private_home'),
                    'errno': exc.errno, 'winerror': getattr(exc, 'winerror', None),
                    'cause_type': type(exc).__name__}).result())
            return

    try:
        _auto_import_registrations()
    except Exception:
        _emit_error("trusted handler registration failed")
        return
    tool_name = request.get("tool_name", "")
    args = request.get("args", {})

    binding = _TOOL_REGISTRY.get(tool_name)
    if binding is None:
        _emit_error(f"unknown tool: {tool_name}")
        return

    try:
        from backend.core.sandbox_read_plan import approved_read_scope
        expected = request.get("_approved_read")
        if expected is not None and binding.execution_contract.file_action != "read_existing_file":
            raise ValueError("Handler does not declare the approved file action")
        with approved_read_scope(expected, args):
            result = binding.function(args)
        if not isinstance(result, dict):
            result = {"result": result}
        _emit_success(result)
    except WorkspaceScopeError as exc:
        from backend.core.errors import error_payload
        _emit_success({**error_payload('RESOURCE_SCOPE_APPROVAL_REQUIRED', message=str(exc), next_actions=[
            {'action': 'use_authorized_scope',
             'effect': 'Use the current workspace or explicitly granted roots. For review history use the supplied evidence locator; do not search parent directories.'},
            {'action': 'request_permission',
             'effect': 'If the task actually requires another resource, request an exact grant through the existing permission flow.'}]),
            'effect_state': 'not_committed', 'execution_state': 'not_started'})
    except Exception as exc:
        tb = traceback.format_exc()
        sys.stderr.write(tb)
        _emit_error(f"{type(exc).__name__}: {exc}")


def _emit_success(data: dict) -> None:
    write_utf8_line(
        sys.stdout,
        dump_protocol_json({"success": True, "data": data}, default=str),
    )


def _emit_error(message: str) -> None:
    write_utf8_line(
        sys.stdout,
        dump_protocol_json({"success": False, "error": message}),
    )


if __name__ == "__main__":
    main(sys.argv[1:])
