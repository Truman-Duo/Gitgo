// src/notices.ts — centralized notice/error dispatch.
// Single source of truth for transient user-facing feedback. Every notice carries
// an internal routing code. `noticeToActions` translates a
// code (+ params) into the AppActions that realize the notice — a toast alone, or
// a toast that also links other components (refresh / navigate / panel).
//
// Pure, no React.

import {copy, type Copy, type Language} from "./ui/pageContract.js";
import type { AppAction, OverlayType, Scene } from "./state/store.js";

export type NoticeKind = "toast" | "refresh" | "navigate" | "panel";

type NoticeDef = {
  code: number;
  kind: NoticeKind;
  message: Copy; // may contain {param} placeholders
};

export const NOTICES: Record<number, NoticeDef> = {
  // 1xxx — command resolution
  1001: { code: 1001, kind: "toast", message: {en:"Unknown command: {cmd}",zh:"未识别指令 {cmd}"} },
  1002: { code: 1002, kind: "toast", message: {en:"Only available in {scene}",zh:"仅在{scene}中可用"} },

  // 2xxx — process / interrupt
  2001: { code: 2001, kind: "toast", message: {en:"No running agent to interrupt",zh:"当前没有正在运行的进程"} },
  2002: { code: 2002, kind: "toast", message: {en:"Interrupt failed: {reason}",zh:"中断失败，{reason}"} },
  2003: { code: 2003, kind: "toast", message: {en:"Process interrupted",zh:"已中断进程"} },
  2004: { code: 2004, kind: "toast", message: {en:"Agent is still running; wait or press Esc to interrupt",zh:"进程仍在运行，请等待或按 Esc 中断"} },

  2005: { code: 2005, kind: "toast", message: {en:"No running task here. Press {back} to go back.",zh:"当前没有执行中的任务，按 {back} 返回。"} },

  // 3xxx — project selection
  3001: { code: 3001, kind: "toast", message: {en:"No project selected",zh:"未选择项目"} },
  3002: { code: 3002, kind: "toast", message: {en:"No project selected for export",zh:"请先选择要导出的项目"} },

  // 4xxx — backend / generic
  4001: { code: 4001, kind: "toast", message: {en:"Error: {reason}",zh:"操作失败，{reason}"} },
};

export type NoticeParams = Record<string, any>;

/** Only an unrecognized notice needs its code for troubleshooting. */
export function formatNotice(code: number, params?: NoticeParams, language:Language="en"): string {
  const def = NOTICES[code];
  const raw = copy(def?.message ?? {en:`Unknown notice code ${code}`,zh:`未知提示编号 ${code}`},language);
  const message = raw.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = params?.[key];
    return v === undefined || v === null ? `{${key}}` : String(v);
  });
  return message;
}

/** Translate a notice into the AppActions that realize it. */
export function noticeToActions(code: number, params?: NoticeParams, language:Language="en"): AppAction[] {
  const def = NOTICES[code];
  const acts: AppAction[] = [{ type: "set_cmd_result", text: formatNotice(code, params, language) }];

  const kind: NoticeKind = def?.kind ?? "toast";
  switch (kind) {
    case "refresh":
      acts.push({ type: "bump_refresh_key" });
      break;
    case "navigate":
      if (params?.scene) acts.push({ type: "navigate", scene: params.scene as Scene });
      break;
    case "panel":
      if (params?.overlay) {
        acts.push({
          type: "push_overlay",
          overlay: params.overlay as OverlayType,
          props: params.props,
        });
      }
      break;
    case "toast":
      break;
  }

  return acts;
}
