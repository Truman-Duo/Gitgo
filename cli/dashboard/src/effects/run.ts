// src/effects/run.ts — async effect runner.
// Translates command execution into AppActions and dispatches them.
// Kept free of React so it can be unit-tested in isolation.

import type { AppAction, Scene } from "../state/store.js";
import { isChatScene } from "../state/store.js";
import {
  executeCommand,
  findRootScene,
  getCommands,
  type CommandContext,
  type CommandOutcome,
} from "../commands.js";
import {copy,type Language} from "../ui/pageContract.js";
import type {FeedbackOptions} from "../hooks/useFeedback.js";
import { noticeToActions } from "../notices.js";
import { enterProject, stopProcess } from "../backend/tools.js";
import type { BackendClient } from "../backend/client.js";

function sceneLabel(s: Scene, language:Language="en"): string {
  switch (s) {
    case "projects": return copy({en:"Projects",zh:"项目列表"},language);
    case "workspace": return copy({en:"Workspace",zh:"工作区"},language);
    case "process_list": return copy({en:"Process List",zh:"子进程列表"},language);
    case "agent_detail": return copy({en:"Agent Detail",zh:"子进程详情"},language);
  }
}

// ── Pure: CommandOutcome → AppAction[] ────────────────────

export function commandOutcomeToActions(
  outcome: CommandOutcome,
  scene: Scene,
  projectNames: string[],
  sel: number,
  activeProject: string | null,
  language:Language="en",
): AppAction[] {
  const result: AppAction = { type: "set_cmd_result", text: outcome.resultText };
  const acts: AppAction[] = outcome.navigateTo ? [] : [result];

  if (outcome.showHelp) acts.push({ type: "push_overlay", overlay: "help" });
  if (outcome.showQuit) acts.push({ type: "push_overlay", overlay: "quitConfirm" });
  if (outcome.showCreate) acts.push({ type: "push_overlay", overlay: "createForm" });
  if (outcome.showExport) {
    const projName = projectNames[sel] ?? activeProject;
    if (projName) acts.push({ type: "push_overlay", overlay: "exportPanel", props: { project: projName } });
    else acts.push(...noticeToActions(3002,undefined,language));
  }
  if (outcome.showPanel) {
    acts.push({ type: "push_overlay", overlay: outcome.showPanel.overlay, props: outcome.showPanel.props });
  }
  if (outcome.refreshTrigger) acts.push({ type: "bump_refresh_key" });
  if (outcome.jumpToProject !== undefined) acts.push({ type: "select_project", index: outcome.jumpToProject });

  // Chat scenes exit command mode back to NORMAL after running.
  if (isChatScene(scene)) acts.push({ type: "exit_command" });

  // Navigation after exit_command so the navigate's mode-setting wins,
  // landing non-chat scenes (e.g. process_list) in COMMAND mode.
  // Navigation clears the previous scene's notice. Report on the destination.
  if (outcome.navigateTo) acts.push({ type: "navigate", scene: outcome.navigateTo }, result);

  return acts;
}

// ── run_command effect ────────────────────────────────────

export type RunCommandDeps = {
  dispatch: (action: AppAction) => void;
  setCommandValue: (value: string) => void;
  cmdCtx: CommandContext;
  projectNames: string[];
  sel: number;
  activeProject: string | null;
  capturePanelTarget: () => () => boolean;
  showCommandFeedback: (text: string, options?: FeedbackOptions) => void;
};

export function isDelegationCommand(scene: Scene, cmd: string): boolean {
  return scene === "process_list" && /^\/?create(?:\s|$)/i.test(cmd.trim());
}

export async function runCommandEffect(cmd: string, deps: RunCommandDeps): Promise<void> {
  const { dispatch, setCommandValue, cmdCtx, projectNames, sel, activeProject } = deps;
  const scene = cmdCtx.scene;

  dispatch({ type: "push_cmd_history", cmd });

  const clean = cmd.replace(/^[:\/]\s*/, "").trim().split(/\s+/)[0]?.toLowerCase();
  // Screen gate: reject commands not available on the current screen.
  if (clean && clean !== "quit" && clean !== "q") {
    const valid = getCommands(scene, clean).length > 0;
    if (!valid) {
      const scenes = findRootScene(clean);
      if (scenes && scenes.length > 0 && !scenes.includes(scene)) {
        // Command exists but not in this scene → 1002
        for (const a of noticeToActions(1002, { scene: scenes.map(s=>sceneLabel(s,cmdCtx.language)).join(" / ") },cmdCtx.language)) dispatch(a);
        if (isChatScene(scene)) dispatch({ type: "exit_command" });
        return;
      }
      // Otherwise the command doesn't exist anywhere — fall through to
      // executeCommand, which reports 1001 (Unknown).
    }
  }

  const submitting = isDelegationCommand(scene, cmd);
  const current = submitting ? deps.capturePanelTarget() : undefined;
  if (submitting) {
    dispatch({type:"set_cmd_result", text:""});
    deps.showCommandFeedback(copy({
      en:"Waiting for the main process to accept the request…", zh:"正在等待主进程接收委派请求…",
    }, cmdCtx.language ?? "en"), {retention:{kind:"until-resolved", reason:"operation-pending"}});
  }
  const outcome = await executeCommand(cmd, cmdCtx);
  if (current && !current()) return;
  if (submitting && outcome.commandDraft !== undefined && !outcome.navigateTo) {
    setCommandValue(outcome.commandDraft);
    deps.showCommandFeedback(outcome.resultText, {tone:"warning"});
    return;
  }
  const acts = commandOutcomeToActions(outcome, scene, projectNames, sel, activeProject, cmdCtx.language);
  for (const a of acts) dispatch(a);
  setCommandValue(outcome.commandDraft ?? "");
  if (outcome.loadPanel) {
    const isCurrent = deps.capturePanelTarget();
    const result = await outcome.loadPanel();
    if (isCurrent()) {
      if ("overlay" in result) dispatch({type: "push_overlay", ...result});
      else deps.showCommandFeedback(copy(result.message, cmdCtx.language ?? "en"), {tone:result.tone});
    }
  }
}

// ── stop_process effect ───────────────────────────────────

export type StopProcessDeps = {
  language?:Language;
  dispatch: (action: AppAction) => void;
  client: BackendClient;
  activeProject: string | null;
};

export async function stopProcessEffect(pid: string, deps: StopProcessDeps): Promise<void> {
  if (!deps.activeProject) return;
  try {
    await stopProcess(deps.client, deps.activeProject, pid);
    for (const a of noticeToActions(2003, undefined, deps.language)) deps.dispatch(a);
  } catch (e: any) {
    for (const a of noticeToActions(2002, { reason: e.message }, deps.language)) deps.dispatch(a);
  }
}

export async function enterProjectEffect(client: BackendClient, name: string,
  dispatch: (action: AppAction) => void, isCurrent: () => boolean = () => true, language:Language="en"): Promise<void> {
  try {
    await enterProject(client, name);
    if (isCurrent()) dispatch({type: "navigate", scene: "workspace", patch: {activeProject: name, activeAgentId: null}});
  } catch (error: any) {
    if (!isCurrent())return;
    const {workspace,archive_at:archiveAt}=error?.details ?? {};
    let message=copy({en:"Could not open project",zh:"项目打开失败"},language)+" · "+String(error?.message || error);
    if(error?.code==="WORKSPACE_NOT_FOUND" && typeof workspace==="string"){
      message=copy({en:"Workspace not found",zh:"未找到工作区"},language)+" · "+workspace;
      if(typeof archiveAt==="string"&&Number.isFinite(Date.parse(archiveAt))){
        const when=new Date(archiveAt).toLocaleString(language==="zh"?"zh-CN":"en");
        message+=" · "+copy({en:`If still missing, it will be archived at ${when}.`,zh:`若仍找不到，将在 ${when} 自动归档。`},language);
      }
    }
    dispatch({type:"set_cmd_result",text:message});
  }
}
