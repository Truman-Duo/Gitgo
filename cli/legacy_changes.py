"""Compatibility CLI for reviewed formal records and incoming trial commits."""
from __future__ import annotations

import json
import sys

from backend.core.application import ApplicationServices, OperationError


def _safe(value):
    # The operator must review an unambiguous target, even for multi-line subjects.
    return json.dumps(str(value), ensure_ascii=False)


def _show(rows, *, trial, en, reviewing=False):
    if not rows:
        print(("No incoming changes." if trial else "No formal records.") if en
              else ("无试验传入变更" if trial else "无正式记录"))
        return
    if trial:
        print(f"{len(rows)} incoming changes" if en else f"共 {len(rows)} 条试验传入变更")
    for row in rows:
        i = row["index"]
        title = _safe(row["message"] if reviewing else row["message"].split("\n", 1)[0][:80])
        if trial:
            tag = {"accepted": "[✓]", "promoted": "[↑]", "discarded": "[✗]"}.get(row["triage"], "[ ]")
            print(f"  [{i}] {tag} {row['hash'][:12]}  {title}")
            label = "Author" if en else "作者"
            print(f"      {label}  {_safe(row['author'])}  {row['date']}")
        else:
            flags = [label for key, label in (
                ("synced", "synced" if en else "已同步"), ("pushed", "pushed" if en else "已推送"),
                ("is_incoming", "incoming" if en else "传入")) if row[key]]
            status = ", ".join(flags) or ("draft" if en else "草稿")
            print(f"  [{i}] [{row['prefix']}-{row['number']}] ({status})")
            print(f"      {title}")


def run_legacy(cfg, project, kind, action, index, *, json_output, expected_revision,
               message=None, new_number=None):
    """Unattended callers echo a reviewed revision. Interactive callers can review now."""
    en = cfg.language == "en"
    trial = kind == "trial"

    def fail(code, detail):
        if json_output:
            print(json.dumps({"result": "fail", "action": action, "index": index,
                              "error": code, "message": detail}, ensure_ascii=False))
        else:
            print(detail)
        raise SystemExit(1)

    if not any(p.name == project for p in cfg.projects):
        fail("PROJECT_NOT_FOUND", f"Project not found · {project}" if en else f"未找到项目「{project}」")
    service = ApplicationServices()
    read = service.compatible_trial_list if trial else service.formal_list

    try:
        if action == "list":
            rows = read(project)
            if json_output:
                print(json.dumps(rows, indent=2, ensure_ascii=False))
            else:
                _show(rows, trial=trial, en=en)
            return
        if type(index) is not int or index < 0:
            option = "--index" if trial else "--formal-index"
            fail("INDEX_REQUIRED", f"Provide {option} N." if en else f"请指定 {option} N。")
        if action == "edit-message" and not message:
            fail("MESSAGE_REQUIRED", "Provide --message." if en else "请指定 --message。")
        if action == "edit-number" and new_number is None:
            fail("NUMBER_REQUIRED", "Provide --new-number." if en else "请指定 --new-number。")
        if not expected_revision:
            if json_output or not (sys.stdin and sys.stdin.isatty() and sys.stdout.isatty()):
                fail("LEGACY_SELECTION_REQUIRED",
                     f"Read --mode {kind} --json and pass the selected row's revision as --expected-revision."
                     if en else f"请先用 --mode {kind} --json 核对目标，再用 --expected-revision 传回该条的 revision。")
            rows = read(project)
            if index >= len(rows):
                fail("LEGACY_SELECTION_STALE", "Reload the list." if en else "记录已变化，请重新查看列表。")
            row = rows[index]
            verb = action if en else {"accept": "接收到发布仓库", "promote": "创建工作区分支", "discard": "忽略",
                  "delete": "删除", "edit-message": "修改说明", "edit-number": "修改编号",
                  "dissolve": "解除正式记录", "clear-sources": "清除来源关联"}.get(action, action)
            print(f"{_safe(project)} · {verb}")
            _show([row], trial=trial, en=en, reviewing=True)
            if action in ("edit-message", "edit-number"):
                print("→ " + _safe(message if action == "edit-message" else new_number))
            try:
                answer = input("Apply to this record? [y/N] " if en else "确认对这条记录执行操作？[y/N] ")
            except EOFError:
                answer = ""
            if answer.strip().casefold() != "y":
                fail("CANCELLED", "Cancelled. No changes." if en else "已取消，未做更改。")
            expected_revision = row["revision"]

        if trial:
            change = service.trial_triage(project, index, action, expected_revision=expected_revision)
            ok = change["triaged"]
        else:
            writers = {
                "delete": (service.formal_delete, (), "deleted"),
                "edit-message": (service.formal_edit_message, (message,), "updated"),
                "edit-number": (service.formal_edit_number, (new_number,), "updated"),
                "dissolve": (service.formal_dissolve, (), "dissolved"),
                "clear-sources": (service.formal_clear_sources, (), "sources_cleared"),
            }
            if action not in writers:
                fail("INVALID_ACTION", "Invalid action." if en else "操作无效。")
            write, args, key = writers[action]
            change = write(project, index, *args, expected_revision=expected_revision)
            ok = change[key]
    except OperationError as exc:
        fail(exc.code, str(exc))

    if change.get("stale"):
        fail("LEGACY_SELECTION_STALE", "No changes. Read the current list again." if en
             else "未做更改，请重新核对当前列表。")
    if change.get("failure_code") == "GIT_REPOSITORY_EXTENSION_UNSUPPORTED":
        fail(change["failure_code"], "Transfer blocked. Check both repositories for unsupported Git configuration."
             if en else "传入受阻，请检查两端仓库是否使用了不支持的 Git 配置。")
    if json_output:
        print(json.dumps({"result": "ok" if ok else "fail", "action": action, "index": index}))
    else:
        print(f"[{'OK' if ok else 'FAIL'}] {action} {kind}[{index}]")
    if not ok:
        raise SystemExit(1)
