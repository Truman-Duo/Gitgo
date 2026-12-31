"""Git 操作 — get_git_log / get_trial_log / build_commit_template / validate_commit_message"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Optional

from backend.adapters import GitRunner, LocalGitRunner
from backend.core.config import ProjectConfig
from backend.models import IncomingChange

from .models import CommitInfo


_FORMAL_PREFIX = re.compile(r"^\[[A-Z0-9]+-\d+\]\s*")
_TYPE_AND_SCOPE = re.compile(r"([\w-]+(?:/[\w-]+)*)(?:\(([^()]*)\))?")


def parse_commit_type_and_scope(message: str | None) -> tuple[str, str | None]:
    """Read type and optional scope from a numbered or unnumbered commit title."""
    if not isinstance(message, str):
        return "unknown", None
    title = next((line for line in message.splitlines() if line.strip() and not line.startswith("#")), "")
    label, separator, _ = _FORMAL_PREFIX.sub("", title.strip()).partition(":")
    match = _TYPE_AND_SCOPE.fullmatch(label.strip()) if separator else None
    return (match[1], match[2]) if match else ("unknown", None)


def get_git_log(
    repo_path: str | Path = "",
    since_hash: Optional[str] = None,
    *,
    git_runner: GitRunner | None = None,
) -> list[CommitInfo]:
    """读取工作区的 git 日志，可指定起始 hash"""
    if git_runner is None:
        git_runner = LocalGitRunner(Path(repo_path).resolve())
    if not git_runner.is_git_repo():
        return []

    lines = git_runner.log(
        fmt="%H|||%s|||%b",
        since_hash=since_hash,
        reverse=True,
    )

    commits: list[CommitInfo] = []
    type_pattern = re.compile(
        r"^(feat|fix|docs|style|refactor|perf|test|chore)"
        r"(?:\(([^)]*)\))?:\s*(.*)"
    )

    for line in lines:
        if not line:
            continue
        parts = line.split("|||", 2)
        if len(parts) < 2:
            continue
        h = parts[0]
        s = parts[1]
        body = parts[2] if len(parts) > 2 else ""

        s_clean = _FORMAL_PREFIX.sub("", s)
        m = type_pattern.match(s_clean)
        if m:
            ctype = m.group(1)
            cscope = m.group(2)
            csubject = m.group(3)
        else:
            ctype = "chore"
            cscope = None
            csubject = s_clean

        commits.append(
            CommitInfo(
                hash=h,
                subject=csubject if m else s_clean,
                type=ctype,
                scope=cscope,
                body=body.strip(),
            )
        )

    return commits


def get_trial_log(
    trial_path: str | Path = "",
    since_hash: Optional[str] = None,
    *,
    git_runner: GitRunner | None = None,
) -> list[IncomingChange]:
    """读取 trial 仓库自 since_hash 以来的新 commit 列表。"""
    if git_runner is None:
        git_runner = LocalGitRunner(Path(trial_path).resolve())
    if not git_runner.is_git_repo():
        return []

    lines = git_runner.log(
        fmt="%H|||%s|||%an|||%ai|||%b",
        since_hash=since_hash,
        reverse=True,
    )

    changes: list[IncomingChange] = []
    for line in lines:
        if not line:
            continue
        parts = line.split("|||", 4)
        if len(parts) < 4:
            continue
        h, msg, author, ts = parts[0], parts[1], parts[2], parts[3]
        body = parts[4] if len(parts) > 4 else ""
        changes.append(IncomingChange(
            hash=h, message=msg, author=author, timestamp=ts, body=body,
        ))

    return changes


def _find_next_number(
    backup_path: str = "",
    prefix: str = "ANBM",
    *,
    git_runner: GitRunner | None = None,
    workspace_path: str = "",
    revision: str | None = None,
) -> int:
    """从本地计数器或备份仓库的 commit 历史中确定下一个可用编号。

    优先读 workspace .gitgo/next_number 本地计数器（单调递增）；
    回退到扫 release repo git log（向后兼容已有项目）。
    """
    local_n = -1
    if workspace_path:
        from backend.core.sync_session.state import peek_formal_number
        local_n = peek_formal_number(workspace_path) - 1

    if git_runner is None:
        if not backup_path:
            return max(0, local_n + 1)
        git_runner = LocalGitRunner(Path(backup_path).resolve())
    if not git_runner.is_git_repo():
        return max(0, local_n + 1)
    # Git's default grep syntax is BRE, not Python's \d/+ syntax.
    pattern = rf"\[{re.escape(prefix)}-[0-9][0-9]*\]"
    if revision is None:
        lines = git_runner.log(grep=pattern, fmt="%s", max_count=50)
    else:
        result = git_runner.run(["log", "--format=%s", "--max-count=50", "--grep=" + pattern,
                                 "--end-of-options", revision, "--"], timeout=30)
        if result.returncode:
            raise ValueError("COMMIT_NUMBER_HISTORY_UNAVAILABLE")
        lines = result.stdout.splitlines()
    max_n = -1
    pat = re.compile(rf"\[{prefix}-(\d+)\]")
    for line in lines:
        m = pat.search(line)
        if m:
            n = int(m.group(1))
            if n > max_n:
                max_n = n
    repo_max = max_n + 1 if max_n >= 0 else 0
    next_n = max(repo_max, local_n + 1)
    return next_n


def build_commit_template(
    commits: list[CommitInfo],
    project: ProjectConfig,
    *,
    template_name: str | None = None,
    git_runner: GitRunner | None = None,
    number: int | None = None,
    require_template: bool = False,
) -> str:
    """根据选中的 commit 生成正式 commit message 模板。

    若指定 template_name，从 commit-config.json 加载对应模板；
    否则使用项目默认模板（commit_format.template_name）。
    无匹配模板时回退到内置默认格式（向后兼容）。
    """
    from backend.core.template_manager import TemplateManager, _BUILTIN_DEFAULT

    prefix = project.commit_format.get("prefix", "PROJ")
    number_start = project.commit_format.get("number_start", 0)

    # 解析模板
    tpl_name = template_name or project.commit_format.get("template_name", "default")
    template = TemplateManager.get_template(tpl_name)
    if template is None:
        if require_template:
            raise ValueError("COMMIT_TEMPLATE_UNAVAILABLE")
        template = _BUILTIN_DEFAULT

    # 有效前缀（模板可覆盖）
    effective_prefix = template.prefix_override or prefix

    types = set(c.type for c in commits)
    scopes = set(c.scope for c in commits if c.scope)
    type_str = "/".join(sorted(types)) if len(types) > 1 else next(iter(types))
    scope_str = f"({','.join(sorted(scopes))})" if scopes else ""

    subjects = [c.subject for c in commits]
    if not subjects:
        agg_subject = "update"
    elif len(subjects) == 1:
        agg_subject = subjects[0]
    else:
        agg_subject = f"{subjects[0][:30]} +{len(subjects)-1} more"
        if len(agg_subject) > 50:
            agg_subject = agg_subject[:47] + "..."

    n = number
    if n is None:
        max_n = _find_next_number(project.backup_path, effective_prefix, git_runner=git_runner)
        n = max(max_n, number_start)

    # 格式变量
    commit_lines = []
    for i, c in enumerate(commits, 1):
        scope_part = f"({c.scope})" if c.scope else ""
        subj = c.subject[:60] + ("..." if len(c.subject) > 60 else "")
        commit_lines.append(f"  {i}. {c.type}{scope_part}: {subj}")
    commit_list = "\n".join(commit_lines)

    vars_dict = {
        "prefix": effective_prefix,
        "number": n,
        "type_str": type_str,
        "scope_str": scope_str,
        "subject": agg_subject,
        "project_name": project.name,
        "commit_count": str(len(commits)),
        "commit_list": commit_list,
    }

    header = template.header_format.format(**vars_dict)
    body = template.body_format.format(**vars_dict)

    return header + "\n\n" + body


def validate_commit_message(msg: str) -> Optional[str]:
    """验证 commit message，返回 None 或错误信息"""
    lines = [l for l in msg.split("\n") if l and not l.startswith("#")]
    if not lines:
        return "Commit message 不能为空"
    first = lines[0]
    pattern = re.compile(r"^\[[A-Z0-9]+-\d+\]\s+\w+")
    if not pattern.match(first):
        return "首行格式必须为 [PREFIX-N] type: subject"
    return None
