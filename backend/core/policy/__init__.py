"""Policy Engine — 可插拔治理策略框架。"""

from __future__ import annotations
from typing import TYPE_CHECKING, Any
from backend.core.policy.base import PolicyCheck
from backend.core.policy.lessons import LessonTriggerCheck
from backend.core.policy.contract import ContractDriftCheck
from backend.core.policy.identity import IdentityIntegrityCheck
from backend.core.policy.dependency import DependencyChainCheck

if TYPE_CHECKING:
    from backend.core.sync_session import SyncSession
    from backend.core.config import ProjectConfig

__all__ = ["PolicyEngine", "PolicyCheck",
           "LessonTriggerCheck", "ContractDriftCheck",
           "IdentityIntegrityCheck", "DependencyChainCheck"]


class PolicyEngine:
    """运行一组 PolicyCheck 策略，返回结果字典。"""

    def __init__(self, checks: list[PolicyCheck] | None = None,
                 contract: Any = None, lessons: list | None = None,
                 changed_files: list[str] | None = None):
        self._checks = checks or self._defaults(
            contract, lessons, changed_files=changed_files,
        )
        # Registry-loaded checks still consume the same authoritative watcher
        # event.  The hint is deliberately scoped to this PolicyEngine run;
        # it is not persisted on SyncSession where it could become stale.
        if changed_files is not None:
            for check in self._checks:
                if isinstance(check, LessonTriggerCheck):
                    check.set_changed_files(changed_files)

    @staticmethod
    def _defaults(contract: Any = None,
                  lessons: list | None = None,
                  changed_files: list[str] | None = None) -> list[PolicyCheck]:
        return [
            LessonTriggerCheck(lessons=lessons, changed_files=changed_files),
            ContractDriftCheck(contract=contract),
            IdentityIntegrityCheck(),
            DependencyChainCheck(),
        ]

    @classmethod
    def from_project(cls, project_name: str,
                     workspace_path: Path,
                     changed_files: list[str] | None = None) -> "PolicyEngine":
        """从 contract.yaml 加载项目级策略配置和 contract 对象。"""
        from backend.core.policy.registry import load_checks
        # Checks read contract facts only when applicable to the task. A
        # malformed action configuration must not prevent conversational admission.
        checks = load_checks(project_name, workspace_path)
        return cls(checks=checks, changed_files=changed_files)

    def run(self, session: "SyncSession",
            project: "ProjectConfig", *, task_kind: str = "") -> dict:
        """运行所有策略。返回 {check_name: [alerts]}。"""
        results: dict = {}
        for check in self._checks:
            if not check.applies_to(task_kind):
                continue
            results[check.name] = check.check(session, project)
        return results


def build_policy_message(results: dict) -> str:
    """构建给 agent 看的修正需求消息。"""
    parts = []
    for lesson in results.get("lesson_triggers", []):
        parts.append(f"[{lesson['severity']}] lesson[{lesson['lesson_id']}]: {lesson['rule']}")
    for d in results.get("contract_drift", []):
        parts.append(f"[warning] contract drift: {d['message']}")
    for i in results.get("identity_integrity", []):
        parts.append(f"[{i.get('level','warning')}] integrity: {i.get('message','')}")
    for dc in results.get("dependency_chain", []):
        parts.append(f"[info] dep-chain: {dc['message']}")
    if parts:
        return "本轮变更匹配到以下治理规则，请先修正：\n" + "\n".join(parts)
    return ""
