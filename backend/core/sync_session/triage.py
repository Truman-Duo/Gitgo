"""Trial 三叉阶段 — step_check_trial / step_triage_incoming。"""

from __future__ import annotations

from datetime import datetime
import re
from pathlib import Path

from backend.adapters.factory import create_adapters_for_node
from backend.models import FileAccessKind, IncomingChange, TrialAction

from backend.core.sync_session.models import SessionStage


def _node_path(node) -> str:
    # The local adapter resolves a relative path at the caller, whereas Git
    # fetch would resolve it inside the receiving repository. Bind the same
    # location to the review and the transfer. Remote paths belong to the adapter.
    access = node.file_access
    if access.kind == FileAccessKind.LOCAL and access.path and not Path(access.path).is_absolute():
        return str(Path(access.path).resolve())
    return access.path


def node_identity(node) -> tuple:
    """Repository location only, excluding credentials and user-facing labels."""
    if not node:
        return ()
    file = node.file_access
    return (file.kind.value, file.host, file.port, file.username, file.share, _node_path(node))


def trial_source(node) -> str:
    from backend.core.publish.state import digest
    return digest([node_identity(node), node.last_known_head])


class TrialMixin:
    def step_check_trial(self) -> list[IncomingChange]:
        """检查 trial 仓库是否有新 commit。独立于主 scan 流程。"""
        self.stage = SessionStage.TRIAL_CHECKING
        self.on_stage_changed(self.stage)

        try:
            return self._check_trial_changes()
        except Exception:
            self.stage = SessionStage.FAILED
            self.on_stage_changed(self.stage)
            raise
        finally:
            if self.stage is SessionStage.TRIAL_CHECKING:
                self.stage = SessionStage.IDLE
                self.on_stage_changed(self.stage)

    def _check_trial_changes(self) -> list[IncomingChange]:
        self.incoming_changes = []
        self._trial_review_head = ""
        trial_node = self.project.trial
        if not trial_node or not trial_node.file_access.path:
            self.on_log("未配置 Trial 仓库，跳过")
            return []
        if self.protected_worktree_mode:
            self.on_log("Trial history is unavailable in macOS protected worktree mode")
            return []

        self.trial_adapter, self.trial_git_runner = create_adapters_for_node(trial_node)
        if not self.trial_git_runner.is_git_repo():
            self.on_log("Trial 路径不是 git 仓库")
            return []

        since_hash = trial_node.last_known_head or None
        current_head = self.trial_git_runner.rev_parse("HEAD")
        if not current_head:
            self.on_log("无法获取 Trial HEAD")
            return []

        if not since_hash:
            if self._advance_head(current_head, trial=True):
                self.on_log(f"首次记录 Trial HEAD: {current_head[:12]}")
            else:
                self.on_log("项目配置或试验仓库进度已变更，未写入初始进度")
            return []

        if since_hash == current_head:
            self.on_log("Trial 仓库无新 commit")
            return []

        from backend.core.operations import get_trial_log

        changes = get_trial_log(
            trial_node.file_access.path,
            since_hash=since_hash,
            git_runner=self.trial_git_runner,
        )
        # A fresh command creates a new SyncSession. Partial review belongs to
        # this source and base in the durable project state, not a dynamic
        # attribute on the transient Config object.
        self._trial_review_head = current_head
        processed = (set(self._trial_review["processed"])
                     if self._trial_review.get("source") == trial_source(trial_node) else set())
        changes = [c for c in changes if c.hash not in processed]
        self.incoming_changes = changes

        if changes:
            self.stage = SessionStage.TRIAL_REVIEWING
            self.on_stage_changed(self.stage)
            self.on_log(f"发现 {len(changes)} 个 Trial 新 commit")
        else:
            self.stage = SessionStage.IDLE
            self.on_stage_changed(self.stage)
            self.on_log("Trial 无新 commit")
        return changes

    def step_triage_incoming(self, index: int, action: str) -> bool:
        """对指定 IncomingChange 执行三叉决策。

        action: "accept" | "promote" | "discard"
        """
        self._trial_failure_code = ""
        if index < 0 or index >= len(self.incoming_changes):
            return False
        change = self.incoming_changes[index]
        trial_node = self.project.trial
        if not trial_node:
            return False

        trial_path = _node_path(trial_node)

        if action == "accept":
            if not self.project.release or not self.project.release.file_access.path:
                self.on_log("未配置 Release 仓库，无法 accept")
                return False
            self.on_log(f"Accept: cherry-pick {change.hash[:12]} 到 Release")
            if not self._fetch_trial_commit(self.bk_git_runner, trial_path, change.hash):
                return False
            # cherry-pick with auto-resolve for modify/delete conflicts
            ok2, e2 = self.bk_git_runner.cherry_pick(change.hash)
            if not ok2:
                # Retry with theirs strategy for modify/delete conflicts
                self.bk_git_runner.run(["cherry-pick", "--abort"])
                r2 = self.bk_git_runner.run(
                    ["cherry-pick", "-X", "theirs", change.hash]
                )
                if r2.returncode != 0:
                    self.on_log(f"Cherry-pick 失败: {r2.stderr}")
                    self.bk_git_runner.run(["cherry-pick", "--abort"])
                    return False
            self._append_incoming_formal(change.message, synced=True)
            change.triage = TrialAction.ACCEPTED
            self.on_log(f"Accept 完成: {change.hash[:12]} → Release")

        elif action == "promote":
            self.on_log(f"Promote: fetch trial {change.hash[:12]} 到 Workspace")
            if not self._fetch_trial_commit(self.ws_git_runner, trial_path, change.hash):
                return False
            branch = f"incoming/trial-{change.hash[:8]}"
            r2 = self.ws_git_runner.run(["branch", branch, change.hash])
            if r2.returncode != 0:
                self.on_log(f"创建分支 {branch} 失败: {r2.stderr}")
                return False
            change.triage = TrialAction.PROMOTED
            self.on_log(f"Promote 完成: 分支 {branch} 已创建")

        elif action == "discard":
            change.triage = TrialAction.DISCARDED
            self.on_log(f"Discard: 已忽略 {change.hash[:12]}")

        else:
            self.on_log(f"未知操作: {action}")
            return False

        # 持久化已处理结果（B-4）
        source = trial_source(trial_node)
        processed = set(self._trial_review["processed"]) if self._trial_review.get("source") == source else set()
        processed.add(change.hash)
        self._trial_review = {"source": source, "processed": sorted(processed)}
        self._last_op = {"op": f"triage_{action}", "status": "success",
                         "timestamp": datetime.now().isoformat()}
        self._publish_metadata(f"Trial {action} · {change.hash[:12]}", [(f"triage_{action}", {
            "trial_hash": change.hash, "trial_message": change.message.split("\n")[0][:80],
        })])

        all_processed = all(c.triage != TrialAction.PENDING for c in self.incoming_changes)
        if all_processed and trial_node:
            head = self.trial_git_runner.rev_parse("HEAD") if self.trial_git_runner else None
            # A newer, unreviewed commit must never be marked as seen.
            if head and head == self._trial_review_head:
                if self._advance_head(head, trial=True):
                    self.on_log(f"Trial last_known_head 已更新: {head[:12]}")
                else:
                    self.on_log("处理结果已保存，项目配置或试验仓库进度已变更，未改写进度")
        return True

    def _fetch_trial_commit(self, runner, trial_path: str, oid: str) -> bool:
        # Fetch only this selection through the existing protected Git adapter.
        # Do not overwrite a configured remote or rely on a shared FETCH_HEAD.
        if not Path(trial_path).is_absolute():
            self.on_log("Trial 仓库需要明确的本地绝对路径")
            return False
        if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", oid):
            self.on_log("Trial 提交标识无效")
            return False
        result = runner.run(["fetch", "--no-tags", "--no-write-fetch-head",
                             "--no-recurse-submodules", "--no-auto-maintenance",
                             trial_path, oid], timeout=60.0)
        if result.returncode:
            if getattr(result, "boundary_code", "") == "GIT_REPOSITORY_EXTENSION_UNSUPPORTED":
                self._trial_failure_code = result.boundary_code
            self.on_log(f"Fetch 失败: {result.stderr}")
            return False
        return True
