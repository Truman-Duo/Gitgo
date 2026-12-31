"""ToolExecution —— 工具批次事务。

一次 LLM 回复里的多个工具调用构成一个 Execution 事务：
- begin: 拍 workspace snapshot（内容级 SHA256 备份），发射 ExecutionStarted
- execute_batch: 按资源冲突分组调度；CRASH → 整批回滚；BUSINESS → 不回滚
- commit: 发射 ExecutionCompleted
- rollback: 恢复文件快照 + 裁剪会话 + 注入回滚通知 + 发射 rollback_notification

Pipeline 负责"一次工具调用怎么做"，Execution 负责"这群工具调用作为一个事务怎么做"。
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import os
import shutil
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Callable

if TYPE_CHECKING:
    from backend.core.loop.agent_tool import AgentTool
    from backend.core.loop.event_bus import ExecutionEvent
    from backend.core.loop.execution_context import ExecutionContext
    from backend.core.loop.tool_pipeline import ToolResult

SNAPSHOT_DIR = ".gitgo/snapshots"
MAX_SNAPSHOTS = 20


@dataclass
class ToolExecution:
    """一次工具批次事务。"""

    execution_id: str
    ctx: "ExecutionContext"
    tool_calls: list[dict]
    results: list["ToolResult"] = field(default_factory=list)
    snapshot: dict | None = None
    status: str = "pending"   # pending | running | completed | failed | cancelled
    idempotency_key: str = field(default="", repr=False)
    _rolled_back: bool = field(default=False, repr=False)
    _rollback_reason: str = field(default="", repr=False)
    # Task Runtime schedules semantic work before an ordered call. Pipeline
    # remains the authority for effects, grants and final state validation.
    before_call: Callable | None = field(default=None, repr=False)
    # Read-only information preparation may pause an untouched parallel group.
    # Once prepared, the original group keeps its parallel execution behavior.
    before_group: Callable | None = field(default=None, repr=False)
    on_start: Callable | None = field(default=None, repr=False)

    def __post_init__(self):
        if not self.idempotency_key:
            tool_names = ",".join(sorted(tc.get("name", "") for tc in self.tool_calls))
            step = getattr(self.ctx, "process", None)
            step_num = step.steps_used if step and hasattr(step, "steps_used") else 0
            pid = step.process_id if step and hasattr(step, "process_id") else "unknown"
            raw = f"{pid}:{step_num}:{tool_names}"
            self.idempotency_key = hashlib.sha256(raw.encode()).hexdigest()[:16]

    def begin(self) -> None:
        """开始事务：拍 workspace 内容级快照，发射事件。"""
        self.snapshot = self._take_snapshot()
        self.status = "running"
        self.ctx.event_bus.emit(
            __import__("backend.core.loop.event_bus", fromlist=["ExecutionEvent"])
            .ExecutionEvent("ExecutionStarted", execution_id=self.execution_id),
        )

    def execute_batch(self, tools: dict[str, "AgentTool"],
                      max_parallel: int = 8) -> list["ToolResult"]:
        """按资源冲突分组调度执行。

        v0.40: 替代 read_only 二值分区。两个写工具操作不同资源时可并行。
        v0.45: CRASH → 立即整批回滚；BUSINESS → 不回滚，作为正常结果返回。

        分组规则：
        - 无资源声明的工具（读工具）：全进一个无冲突组，组内并行
        - 有资源声明的工具：资源交集非空→同组串行，不同组→可并行
        - 跨组之间：后一组等前一组全部完成

        Returns: 按调用顺序排列的 ToolResult 列表。
        """
        # ToolResult is instantiated on missing-tool and worker-crash paths, so
        # it must be a runtime import rather than TYPE_CHECKING-only metadata.
        from backend.core.loop.tool_pipeline import ToolPipeline, ToolResult
        from backend.core.loop.error_taxonomy import ErrorNature

        pipeline = ToolPipeline()

        def invoke(call, tool, index):
            if self.on_start:
                self.on_start(call)
            return pipeline.execute(call, tool, self.ctx, self.execution_id, index)

        # 解析每个工具调用的实际资源
        resolved: list[tuple[int, dict, "AgentTool | None", set[str]]] = []
        for i, tc in enumerate(self.tool_calls):
            tool_name = tc.get("name", "")
            tool = tools.get(tool_name)
            res = _resolve_tool_resources(tool, tc.get("args", {}))
            resolved.append((i, tc, tool, res))

        # 按资源冲突分组
        groups = _build_conflict_groups(resolved)
        # Approval suspension has an ordered continuation. Nothing after a
        # composite may start speculatively while one of its leaves waits.
        # Only contiguous observation calls may start together. This preserves
        # a resumable suffix when a mode revision fences a mutation mid-batch,
        # including a batch generated while the previous mode was effective.
        from .operation_policy import is_observation_effect
        def observation(tool):
            return (tool is not None and tool.read_only and not tool.composite_spec
                    and tool.alignment_contract is None and is_observation_effect(tool.effect))
        groups = []
        for item in resolved:
            tool = item[2]
            if observation(tool) and groups and all(observation(t[2]) for t in groups[-1]):
                groups[-1].append(item)
            else:
                groups.append([item])

        results: list[ToolResult] = []

        # 逐组执行：组间串行，组内并行
        for group in groups:
            if self._rolled_back:
                break

            if len(group) == 1:
                call_index, tc, tool, _res = group[0]
                if tool is None:
                    r = self._missing_tool_result(
                        pipeline, tc, call_index, tools,
                    )
                    results.append(r)
                    if r.suspended:
                        break
                else:
                    r = self.before_call(tc, tool, self.execution_id, call_index) if self.before_call else None
                    if r is None:
                        r = invoke(tc, tool, call_index)
                    results.append(r)
                    if r.suspended:
                        break
                    # v0.45: CRASH → rollback entire Execution
                    if r.is_error and self._is_crash_error(r):
                        self.rollback(reason=f"Tool '{r.tool_name}' crashed: {r.error}")
                        break
            else:
                prepared = self.before_group(group, self.execution_id) if self.before_group else None
                if prepared is not None:
                    results.append(prepared)
                    break
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=min(len(group), max_parallel)
                ) as executor:
                    futures = {}
                    for call_index, tc, tool, _res in group:
                        if tool is None:
                            results.append(self._missing_tool_result(
                                pipeline, tc, call_index, tools,
                            ))
                            continue
                        future = executor.submit(invoke, tc, tool, call_index)
                        futures[future] = call_index

                    for future in concurrent.futures.as_completed(futures):
                        call_index = futures[future]
                        try:
                            result = future.result()
                        except Exception as exc:
                            result = ToolResult(
                                id=f"{self.execution_id}_{call_index}",
                                is_error=True,
                                error=str(exc),
                                call_index=call_index,
                            )
                        results.append(result)
                        # v0.45: CRASH → rollback entire Execution
                        if result.is_error and self._is_crash_error(result):
                            self.rollback(
                                reason=f"Tool '{result.tool_name}' crashed: {result.error}"
                            )
                            # Cancel remaining futures
                            for f in futures:
                                f.cancel()
                            break

        # 按调用顺序排列
        results.sort(key=lambda r: r.call_index)
        self.results = results
        return results

    def _missing_tool_result(
        self, pipeline, tool_call: dict, call_index: int,
        tools: dict[str, "AgentTool"],
    ) -> "ToolResult":
        """Return a recoverable, model-readable missing-capability result."""
        from backend.core.errors import error_payload

        tool_name = str(tool_call.get("name") or "unknown")
        available = sorted(str(name) for name in tools)
        process = getattr(self.ctx, "process", None)
        lease_required = False
        if (
            process is not None
            and str(getattr(process, "actor_kind", "")) == "supervisor"
            and getattr(process, "capability_lease", None) is None
        ):
            try:
                from backend.core.loop.capabilities import CapabilityProfiles
                from backend.core.loop.task_contract import get_task_contract

                contract = get_task_contract(process)
                executable = set(CapabilityProfiles.resolve_tools(
                    "development.workspace",
                )) | set(CapabilityProfiles.resolve_tools(
                    "governance.operate",
                ))
                lease_required = (
                    str(contract.get("execution_mode") or "").strip().lower()
                    == "self_execute"
                    and tool_name in executable
                )
            except (ValueError, TypeError):
                lease_required = False
        error_name = (
            "SELF_EXECUTION_LEASE_REQUIRED"
            if lease_required else "TOOL_NOT_FOUND"
        )
        next_actions = ([{
            "action": "request_self_execute",
            "profile_id": "development.workspace",
            "effect": (
                "Obtain the task-scoped lease explicitly, then retry this "
                "same tool call. No workspace action has started."
            ),
        }] if lease_required else [{
            "action": "choose_available_tool",
            "available_tools": available,
        }, {
            "action": "refresh_capabilities",
            "effect": "Use the current Host capability list; do not rely on old session text.",
        }])
        if tool_name == "request_user_decision" and not lease_required:
            from .task_execution_policy import can_propose
            if can_propose(process) and "task_mechanism" in tools:
                next_actions = [{
                    "action": "distinguish_choice_from_rule",
                    "effect": "For missing facts ask inline. For 'ask before a tool call' submit "
                              "task_mechanism(operation=propose_execution_policy) alone and wait for acceptance. "
                              "No authority was granted. Do not retry the unavailable question tool.",
                }]
        payload = error_payload(
            error_name,
            details={
                "requested_tool": tool_name,
                "available_tools": available,
                "execution_state": "not_started",
                "capability_transition": (
                    "request_self_execute" if lease_required else ""
                ),
            },
            next_actions=next_actions,
        )
        return pipeline.error_result(
            tool_name, self.execution_id, call_index, payload["error"],
            diagnostics={
                "nature": "governance",
                "code": payload["error"],
                "source": "host",
                "execution_state": "not_started",
                "error_info": payload["error_info"],
            },
        )

    def _is_crash_error(self, result: "ToolResult") -> bool:
        """Check if a ToolResult represents a CRASH (not BUSINESS) error.

        CRASH errors: tool exception, timeout, system error → rollback.
        BUSINESS errors: test fail, lint error, build fail → do NOT rollback.
        """
        if not result.is_error:
            return False
        diag = result.diagnostics
        nature = diag.get("nature", "")
        if nature in {"business", "governance"}:
            return False
        return True

    def commit(self) -> None:
        """事务成功。清理快照备份。"""
        self.status = "completed"
        self._cleanup_snapshot()
        self.ctx.event_bus.emit(
            __import__("backend.core.loop.event_bus", fromlist=["ExecutionEvent"])
            .ExecutionEvent(
                "ExecutionCompleted",
                execution_id=self.execution_id,
                results=self.results,
            ),
        )

    def rollback(self, reason: str = "") -> None:
        """Fail the transaction and restore side effects.

        Conversation mutation is deliberately owned by ``agent_step``.  It
        must first append one result for every provider-issued tool call and
        only then append the rollback notice; writing a notice here would split
        the provider's required assistant/tool-result sequence.
        """
        if self.snapshot:
            self._restore_snapshot(self.snapshot)
        self._rolled_back = True
        self._rollback_reason = str(reason or "unknown tool execution error")
        self.status = "failed"
        # Emit rollback_notification for Dashboard to grey out this turn
        self.ctx.event_bus.emit(
            __import__("backend.core.loop.event_bus", fromlist=["ExecutionEvent"])
            .ExecutionEvent(
                "ExecutionFailed",
                execution_id=self.execution_id,
                reason=reason,
            ),
        )
        # Emit streaming event so Dashboard can mark rendered content
        try:
            if hasattr(self.ctx, 'event_bus'):
                self.ctx.event_bus.emit_raw("rollback_notification", {
                    "execution_id": self.execution_id,
                    "reason": reason,
                })
        except Exception:
            pass

    def cancel(self) -> None:
        """取消事务（外部触发，如用户 Ctrl+C）。"""
        self.ctx.cancel()
        self.status = "cancelled"

    # ── Snapshot (v0.45: content-level SHA256 backup) ──────────

    def _take_snapshot(self) -> dict:
        """拍 workspace 内容级快照。

        对本批次所有 write 工具的目标文件做 SHA256 内容备份。
        复用 executor._extract_referenced_files 的文件路径提取逻辑。
        """
        ws = Path(self.ctx.workspace_path)
        if not ws.exists():
            return {"files": {}}

        # Extract target file paths from write tool calls
        target_files = self._extract_write_targets()

        files = {}
        for file_path_str in target_files:
            file_path = Path(file_path_str)
            if not file_path.is_absolute():
                file_path = ws / file_path
            if not file_path.exists():
                files[file_path_str] = {"action": "will_be_created"}
                continue

            try:
                content = file_path.read_bytes()
                sha = hashlib.sha256(content).hexdigest()
                backup_dir = Path(ws) / SNAPSHOT_DIR
                backup_dir.mkdir(parents=True, exist_ok=True)
                # Execution-owned backup.  The previous pseudo-dedup selected a
                # new @vN path but skipped writing it when an older hash existed,
                # leaving rollback pointed at a nonexistent file.
                backup_path = backup_dir / f"{sha}@v{uuid.uuid4().hex[:10]}"
                backup_path.write_bytes(content)
                files[file_path_str] = {
                    "action": "modified",
                    "original_sha": sha,
                    "backup_path": str(backup_path),
                }
            except OSError:
                files[file_path_str] = {"action": "modified", "backup_failed": True}

        # Prune old snapshots
        self._prune_old_snapshots(ws)

        return {"files": files}

    def _extract_write_targets(self) -> list[str]:
        """Extract file paths from write tool calls' args."""
        targets = []
        catalog = self.ctx.tool_catalog or {}
        for tc in self.tool_calls:
            tool_name = tc.get("name", "")
            args = tc.get("args", {})
            tool = catalog.get(tool_name)
            effect = getattr(getattr(tool, "effect", "read"), "value", "read")
            if effect != "workspace_write":
                continue
            if getattr(tool, "composite_spec", None):
                targets.extend(self._extract_composite_targets(tool, args, catalog))
            else:
                targets.extend(self._extract_targets_from_args(tool_name, args))
                targets.extend(self._resource_file_targets(tool))
        return list(set(targets))  # dedup

    @staticmethod
    def _extract_targets_from_args(tool_name: str, args: dict) -> list[str]:
        targets: list[str] = []
        for key in ("file", "path", "files", "target", "source"):
            val = args.get(key)
            if isinstance(val, str) and val:
                targets.append(val)
            elif isinstance(val, list):
                targets.extend(v for v in val if isinstance(v, str))
        if tool_name == "apply_patch" and isinstance(args.get("patch"), str):
            import re
            for raw in re.findall(r"^(?:---|\+\+\+)\s+([^\t\r\n]+)", args["patch"], re.M):
                value = raw.strip()
                if value == "/dev/null":
                    continue
                if value.startswith(("a/", "b/")):
                    value = value[2:]
                targets.append(value)
        return targets

    @staticmethod
    def _resource_file_targets(tool) -> list[str]:
        targets = []
        for resource in getattr(tool, "resources", None) or []:
            if resource.startswith("filesystem:") and not resource.endswith("*"):
                targets.append(resource.split(":", 1)[1])
        return targets

    def _extract_composite_targets(self, tool, inputs: dict, catalog: dict) -> list[str]:
        """Resolve literal/input-addressable targets from a compiled plan."""
        targets: list[str] = []
        for step in (tool.composite_spec or {}).get("steps", []):
            base = catalog.get(str(step.get("tool", "")))
            effect = getattr(getattr(base, "effect", "read"), "value", "read")
            if effect != "workspace_write":
                continue
            resolved = self._resolve_input_only(step.get("arguments", {}), inputs)
            targets.extend(self._extract_targets_from_args(base.name, resolved))
            targets.extend(self._resource_file_targets(base))
        return targets

    @classmethod
    def _resolve_input_only(cls, value, inputs: dict):
        if isinstance(value, dict):
            return {key: cls._resolve_input_only(item, inputs) for key, item in value.items()}
        if isinstance(value, list):
            return [cls._resolve_input_only(item, inputs) for item in value]
        if not isinstance(value, str) or not value.startswith("${input.") or not value.endswith("}"):
            return value
        current = inputs
        for part in value[8:-1].split("."):
            if not isinstance(current, dict) or part not in current:
                return value
            current = current[part]
        return current

    def _restore_snapshot(self, snapshot: dict) -> None:
        """恢复 workspace 到快照状态。

        失败时记录 CRITICAL 日志，不二次回滚，追加系统告警到 session。
        """
        ws = Path(self.ctx.workspace_path)
        files = snapshot.get("files", {})

        for file_path_str, info in files.items():
            file_path = Path(file_path_str)
            if not file_path.is_absolute():
                file_path = ws / file_path

            action = info.get("action", "modified")

            try:
                if action == "will_be_created":
                    if file_path.exists():
                        file_path.unlink()
                elif action == "modified":
                    backup_path = info.get("backup_path", "")
                    if backup_path and Path(backup_path).exists():
                        file_path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(backup_path, file_path)
                elif action == "deleted":
                    backup_path = info.get("backup_path", "")
                    if backup_path and Path(backup_path).exists():
                        file_path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(backup_path, file_path)
            except OSError as e:
                # Rollback itself failed — log, notify, but don't retry
                try:
                    self.ctx.log(f"CRITICAL: rollback restore failed for {file_path_str}: {e}")
                except Exception:
                    pass
                if self.ctx.session:
                    self.ctx.session.append_user(
                        f"[系统告警] 回滚失败：无法恢复 {file_path_str}（{e}）。"
                        "文件系统状态可能不一致，请人工检查。"
                    )

    def _trim_session(self) -> None:
        """裁剪 session.messages：移除本次 Execution 的 assistant 消息。

        跳过 _nudge_state == "pending" 的治理 nudge 消息
        （受 Context Management 设计保护）。

        当前流程中 tool_result 在 execute_batch 返回后才追加到 session，
        因此此处只需移除触发工具调用的那一条 assistant 消息。
        如果未来工具结果在批次内逐条追加，则需扩展此方法。
        """
        session = self.ctx.session
        if not session or not session.messages:
            return

        # Remove the most recent assistant message (the one that triggered
        # this Execution's tool calls). It's the last assistant message.
        for i in range(len(session.messages) - 1, -1, -1):
            if session.messages[i].get("role") == "assistant":
                session.messages.pop(i)
                break

    def _inject_rollback_notice(self, reason: str) -> None:
        """注入回滚通知消息到 session。"""
        if self.ctx.session:
            self.ctx.session.append_user(
                f"[系统] 上一批次操作已回滚：{reason or '未知错误'}。请重新尝试。"
            )

    def _cleanup_snapshot(self) -> None:
        """提交成功后清理本 Execution 的快照备份。

        只删除本 Execution 创建的备份文件。
        SHA256 去重：同一内容被多个 Execution 共享时，不删除共享文件。
        """
        if not self.snapshot:
            return
        files = self.snapshot.get("files", {})
        for info in files.values():
            backup_path = info.get("backup_path", "")
            if backup_path:
                try:
                    p = Path(backup_path)
                    if p.exists():
                        p.unlink()
                except OSError:
                    pass

    def _prune_old_snapshots(self, ws: Path) -> None:
        """Prune old snapshot backups exceeding MAX_SNAPSHOTS."""
        backup_dir = ws / SNAPSHOT_DIR
        if not backup_dir.exists():
            return
        backups = sorted(backup_dir.glob("*@v*"), key=lambda p: p.stat().st_mtime)
        if len(backups) > MAX_SNAPSHOTS:
            for old in backups[:len(backups) - MAX_SNAPSHOTS]:
                try:
                    old.unlink()
                except OSError:
                    pass


# ── v0.40: 资源冲突调度 ─────────────────────────────────

def _resolve_tool_resources(
    tool: "AgentTool | None",
    args: dict,
) -> set[str]:
    """解析工具调用的实际资源键。

    优先级：
    1. tool.resources 显式声明 → 直接使用
    2. tool.resources is None → fallback 到 read_only：
       - read_only=True → set()（无冲突，可任意并行）
       - read_only=False → {"*"}（全局互斥，与任何写工具冲突）

    "*" 是全局互斥通配符——与任何非空资源集冲突。
    """
    if tool is None:
        return {"*"}  # 未知工具：保守串行

    # Anonymous external reads are observations, not shared mutable resources.
    # Their resource labels describe authority/audit scope (for example
    # network:public-search), not an exclusive lock. Treating that label as a
    # mutex serialized every search/fetch in an LLM-issued parallel batch and
    # made ordinary research scale linearly with source count.
    effect = getattr(getattr(tool, "effect", "read"), "value", tool.effect)
    if tool.read_only and str(effect) == "external_read":
        return set()

    if tool.resources is not None:
        return set(tool.resources)

    # Fallback：read_only 二值 → 资源集
    if tool.read_only:
        return set()
    return {"*"}


def _build_conflict_groups(
    resolved: list[tuple[int, dict, "AgentTool | None", set[str]]],
) -> list[list[tuple[int, dict, "AgentTool | None", set[str]]]]:
    """将工具调用按资源冲突分组。

    分组算法：
    - 按顺序处理每个工具调用
    - 检查它能否放入最后一个已有组（与该组的合并资源无冲突）
    - 如果能：放入该组，更新该组的合并资源集
    - 如果不能：创建新组
    - 无资源声明（空集）的工具可以放入任意组
    - "XXX:*" 通配符与同命名空间内任何资源冲突 → 独占一组

    结果：组间串行，组内并行。
    """
    groups: list[list[tuple[int, dict, "AgentTool | None", set[str]]]] = []
    group_resources: list[set[str]] = []  # 每组的合并资源

    for entry in resolved:
        res = entry[3]
        placed = False

        # 从后往前找第一个不冲突的组（优先放入最近的组以减少碎片）
        for gi in range(len(groups) - 1, -1, -1):
            if not _resources_conflict(res, group_resources[gi]):
                groups[gi].append(entry)
                group_resources[gi] |= res
                placed = True
                break

        if not placed:
            groups.append([entry])
            group_resources.append(res)

    return groups


def _group_resources(
    group: list[tuple[int, dict, "AgentTool | None", set[str]]],
) -> set[str]:
    """计算一个组的合并资源集。"""
    merged: set[str] = set()
    for _, _, _, res in group:
        merged |= res
    return merged


def _resources_conflict(a: set[str], b: set[str]) -> bool:
    """判断两个资源集是否冲突。

    冲突条件（任一满足即冲突）：
    - 交集非空 → 冲突
    - 一方含全局通配符 "XXX:*" 且另一方在同一命名空间有资源 → 冲突
    - 双方都含 "XXX:*" 在同一命名空间 → 冲突
    """
    if not a or not b:
        return False  # 空集：无冲突，可任意并行

    # 精确交集
    if a & b:
        return True

    # 通配符检测：如 "filesystem:*" 匹配 "filesystem:fileA"
    a_wildcards = {r.split(":")[0] for r in a if r.endswith(":*")}
    b_wildcards = {r.split(":")[0] for r in b if r.endswith(":*")}

    for r in a:
        ns = r.split(":")[0] if ":" in r else ""
        if ns and f"{ns}:*" in b:
            return True

    for r in b:
        ns = r.split(":")[0] if ":" in r else ""
        if ns and f"{ns}:*" in a:
            return True

    return False
