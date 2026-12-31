"""Formal commit 管理阶段 — 创建 + 7 个增删改方法。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Optional

from backend.core.operations import (
    _find_next_number,
    build_commit_template,
    validate_commit_message,
)
from backend.core.operations.git import parse_commit_type_and_scope

from backend.core.sync_session.models import SessionStage, FormalCommit
from backend.core.publish.legacy import legacy_mutation


class CommitMixin:
    def step_create_formal_commit(
        self,
        selected_indices: Optional[set[int]] = None,
        message: Optional[str] = None,
        template_name: str | None = None,
    ) -> Optional[FormalCommit]:
        """从选中的 workspace commit 创建正式 commit。

        selected_indices=None → 调用 on_commit_select 让 UI 做选择。
        message=None          → 调用 on_commit_message_edit 让 UI 编辑。
        """
        self.stage = SessionStage.COMMITTING
        self.on_stage_changed(self.stage)

        if not self.commits:
            self.step_load_commits()
        if not self.commits:
            self.on_log("没有可用的 commit")
            return None

        is_direct_submit = selected_indices is not None and len(selected_indices) == 0

        if selected_indices is None:
            selected_indices = self.on_commit_select(self.commits)
        if not is_direct_submit and (not selected_indices or len(selected_indices) < 1):
            self.on_log("未选择任何 commit")
            return None

        self.selected_workspace = selected_indices

        if is_direct_submit:
            template = message or ""
        else:
            selected_commits = [self.commits[i] for i in sorted(selected_indices)]
            template = build_commit_template(selected_commits, self.project,
                                             template_name=template_name)

        prefix = self.project.commit_format.get("prefix", "PROJ")
        number_start = self.project.commit_format.get("number_start", 0)

        if message is None:
            message = self.on_commit_message_edit(template, self.project)
            if message is None:
                self.on_log("用户取消编辑 commit message")
                return None
            err = validate_commit_message(message)
            if err:
                self.on_log(f"Commit message 格式错误: {err}")
                message = self.on_commit_message_edit(template, self.project)
                if message is None:
                    return None
                err2 = validate_commit_message(message)
                if err2:
                    self.on_log(f"仍错误: {err2}")
                    return None

        # 分配编号
        max_n = number_start
        for fc in self.formal_commits:
            if fc.number + 1 > max_n:
                max_n = fc.number + 1
        repo_max = _find_next_number(
            self.project.backup_path, prefix,
            git_runner=self.bk_git_runner if self.backup_path else None,
            workspace_path=self.workspace_path,
        )
        next_n = max(max_n, repo_max)

        from .state import reserve_formal_number
        next_n = reserve_formal_number(self.workspace_path, next_n)
        self._formal_number_reservation = next_n

        fc = FormalCommit(
            message=message,
            number=next_n,
            prefix=prefix,
            source_indices=selected_indices,
            created_at=datetime.now().strftime("%Y-%m-%d %H:%M"),
        )
        self.formal_commits.append(fc)
        self._last_op = {"op": "formalize", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        commit_type, commit_scope = parse_commit_type_and_scope(fc.message)
        self._publish_metadata(f"正式 Commit 已创建: [{prefix}-{fc.number}]", [
            ("formalize", {"commit": f"[{prefix}-{fc.number}]",
             "commit_type": commit_type, "commit_scope": commit_scope,
             "source_indices": sorted(selected_indices),
             "files_changed": [{"path": e.rel_path, "status": e.status}
                               for e in self.entries if e.selected]})])
        return fc

    def step_toggle_workspace_selection(self, index: int, mode: str = "single") -> set[int]:
        """切换 workspace commit 选择状态。

        mode: "single" (替换) | "toggle" (Ctrl) | "range" (Shift)
        返回新的 selected_workspace。
        """
        if mode == "toggle":
            if index in self.selected_workspace:
                self.selected_workspace.discard(index)
            else:
                self.selected_workspace.add(index)
        elif mode == "range" and self.selected_workspace:
            last = max(self.selected_workspace)
            start, end = (last, index) if last < index else (index, last)
            for i in range(start, end + 1):
                self.selected_workspace.add(i)
        else:
            self.selected_workspace = {index}
        return self.selected_workspace

    @legacy_mutation
    def step_delete_formal(self, index: int) -> bool:
        """删除 formal commit。"""
        if index < 0 or index >= len(self.formal_commits):
            self.on_log(f"无效的 formal commit 索引: {index}")
            return False
        fc = self.formal_commits.pop(index)
        self._last_op = {"op": "delete_formal", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"已删除 formal commit: [{fc.prefix}-{fc.number}]", [("delete_formal", {"commit": f"[{fc.prefix}-{fc.number}]"})])
        return True

    @legacy_mutation
    def step_edit_formal_message(self, index: int, message: str) -> bool:
        """编辑 formal commit message。"""
        if index < 0 or index >= len(self.formal_commits):
            return False
        err = validate_commit_message(message)
        if err:
            self.on_log(f"Commit message 格式错误: {err}")
            return False
        self.formal_commits[index].message = message
        self._last_op = {"op": "edit_message", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata("Formal commit message 已更新", [("governance_edited", {"index": index, "prefix": self.formal_commits[index].prefix, "number": self.formal_commits[index].number})])
        return True

    @legacy_mutation
    def step_edit_formal_number(self, index: int, new_number: int) -> bool:
        """编辑 formal commit 编号（同步更新 message 中的 tag）。"""
        if index < 0 or index >= len(self.formal_commits):
            return False
        fc = self.formal_commits[index]
        if new_number == fc.number:
            return True
        for other in self.formal_commits:
            if other.number == new_number and other is not fc:
                self.on_log(f"编号冲突: {new_number} 已被使用")
                return False
        old_tag = f"[{fc.prefix}-{fc.number}]"
        new_tag = f"[{fc.prefix}-{new_number}]"
        old_number = fc.number
        fc.message = fc.message.replace(old_tag, new_tag, 1)
        fc.number = new_number
        self._last_op = {"op": "edit_number", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"编号已更新: [{fc.prefix}-{fc.number}]", [("governance_renumbered", {"index": index, "prefix": fc.prefix, "old_number": old_number, "new_number": new_number})])
        return True

    @legacy_mutation
    def step_dissolve_formal(self, index: int) -> bool:
        """Dissolve formal commit — 清除来源引用并删除。"""
        if index < 0 or index >= len(self.formal_commits):
            return False
        fc = self.formal_commits[index]
        if not fc.source_indices:
            self.on_log("该 Formal Commit 没有关联的 Workspace commits，无法 Dissolve")
            return False
        self.selected_workspace = set()
        self.formal_commits.pop(index)
        self._last_op = {"op": "dissolve", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"已 Dissolve: [{fc.prefix}-{fc.number}]，Workspace commits 已恢复", [("dissolve_formal", {"commit": f"[{fc.prefix}-{fc.number}]"}), ("governance_dissolved", {"commit": f"[{fc.prefix}-{fc.number}]", "source_indices": sorted(fc.source_indices)})])
        return True

    @legacy_mutation
    def step_clear_formal_sources(self, index: int) -> bool:
        """清除 formal commit 的 workspace 来源引用。"""
        if index < 0 or index >= len(self.formal_commits):
            return False
        fc = self.formal_commits[index]
        if not fc.source_indices:
            self.on_log("该 Formal Commit 没有关联的 Workspace commits")
            return False
        fc.sources_cleared = True
        fc.source_indices = set()
        self._last_op = {"op": "clear_sources", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"已清除 [{fc.prefix}-{fc.number}] 的来源引用", [])
        return True

    def _append_incoming_formal(self, message: str, *, synced: bool) -> FormalCommit:
        fc = FormalCommit(
            message=message, number=0, prefix=self.project.commit_format.get("prefix", "PROJ"),
            is_incoming=True, synced=synced, created_at=datetime.now().strftime("%Y-%m-%d %H:%M"),
        )
        self.formal_commits.append(fc)
        return fc

    def step_add_incoming_formal(self, message: str) -> FormalCommit:
        """从 incoming accept 创建 formal commit（is_incoming=True）。"""
        fc = self._append_incoming_formal(message, synced=False)
        self._last_op = {"op": "add_incoming", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"Incoming formal commit 已创建: [{fc.prefix}-{fc.number}]", [])
        return fc

    def _publish_metadata(self, message: str, observations: list) -> None:
        """Authority first; failures in observers cannot replay the mutation."""
        self.save_session()
        self._metadata_audit_warning = None
        failures = []
        try:
            self.on_log(message)
        except Exception as exc:
            failures.append({"component": "notification", "error_type": type(exc).__name__})
        from backend.core.history import HistoryManager
        for operation, detail in observations:
            try:
                HistoryManager.add_operation(self.project.name, operation, "success", detail,
                                             correlation_id=self._correlation_id)
            except Exception as exc:
                failures.append({"component": "history", "error_type": type(exc).__name__})
        if failures:
            self._metadata_audit_warning = {
                "code": "GOVERNANCE_AUDIT_PENDING",
                "message": "Formal metadata committed; notification/history observation failed. Do not repeat the committed operation.",
                "failures": failures,
            }
            try:
                self.on_log(self._metadata_audit_warning["message"])
            except Exception:
                pass  # The structured warning remains on the committed result.
