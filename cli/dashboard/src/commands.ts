// src/commands.ts — command execution handlers
import type { SubmitDelegation } from "./chat/sendChat.js";
import type { BackendClient } from "./backend/client.js";
import type { ProjectRow } from "./hooks/useGitgoData.js";
import type { Scene, OverlayType } from "./state/store.js";
import { randomUUID } from "node:crypto";

import { getCommands, REGISTRY, type CommandDef } from "./keybindings.js";
export { getCommands };

import { formatNotice } from "./notices.js";
import type {FeedbackTone} from "./hooks/useFeedback.js";
import {copy, type Copy, type Language} from "./ui/pageContract.js";
import {maintenanceIssue} from "./ui/conversationMaintenance.js";
import {needsBackup,noBackup,snapshotOutcome} from "./ui/memorySnapshots.js";
import {legacyIndex,legacyReceipt} from "./ui/legacyChanges.js";
import {label} from "./ui/runtimeLabels.js";

import {
  lessonVerify,
  memorySnapshot, memoryRestore,
  trialTriage,
  formalEditMessage, formalDelete, formalDissolve,
  archiveProject,
  resumeRecovery, discardRecovery,
  previewUndo,
} from "./backend/tools.js";

export type CommandContext = {
  language?: Language;
  client: BackendClient;
  projects: ProjectRow[];
  sel: number;
  activeProject: string | null;
  refresh: () => Promise<void>;
  scene: Scene;
  activeProcessId?: string;
  selectedProcessId?: string;
  refreshProcesses?: () => Promise<void>;
  createB?: SubmitDelegation;
};

export type CommandOutcome = {
  resultText: string;
  commandDraft?: string;
  jumpToProject?: number;
  showHelp?: boolean;
  showQuit?: boolean;
  showCreate?: boolean;
  showExport?: boolean;
  refreshTrigger?: boolean;
  exitApp?: boolean;
  navigateTo?: Scene;
  showPanel?: CommandPanel;
  loadPanel?: () => Promise<CommandPanel | CommandFeedback>;
};

type CommandPanel = {overlay: OverlayType; props?: Record<string, any>};
export type CommandFeedback = {message: Copy; tone: FeedbackTone};

// ── Helpers ──────────────────────────────────────────────

const say=(ctx:CommandContext,value:Copy)=>copy(value,ctx.language ?? "en");
function noProject(ctx:CommandContext): CommandOutcome {
  return { resultText: formatNotice(3001,undefined,ctx.language) };
}

/** Resolve the project a runtime command should act on. In chat scenes the
 *  workspace/agent's activeProject wins; elsewhere fall back to the selected row. */
function resolveProject(ctx: CommandContext): string | undefined {
  if (ctx.scene === "workspace" || ctx.scene === "agent_detail" || ctx.scene === "process_list") {
    return ctx.activeProject ?? ctx.projects[ctx.sel]?.name;
  }
  return ctx.projects[ctx.sel]?.name;
}

// Normalize short root aliases (s→status, h→help, q→quit)
const SHORT_ALIASES: Record<string, string> = { s: "status", h: "help", q: "quit" };

/** Locate a root command across the full REGISTRY (ignoring scene). Returns its
 *  scene list, or undefined for global commands / unknown tokens. */
export function findRootScene(token: string): Scene[] | undefined {
  const resolved = SHORT_ALIASES[token.toLowerCase()] || token.toLowerCase();
  const nodes = REGISTRY.filter(
    (c) => c.slashName === resolved || c.slashAliases?.includes(resolved)
  );
  if (nodes.length === 0 || nodes.some((node) => !node.scene)) return undefined;
  return Array.from(new Set(nodes.flatMap((node) => node.scene || [])));
}

/** Walk REGISTRY tree matching tokens against slashName + slashAliases. */
function findNode(tokens: string[], registry: CommandDef[]): { node: CommandDef; consumed: number } | null {
  let children = registry;
  let node: CommandDef | undefined;
  let consumed = 0;
  for (let i = 0; i < tokens.length; i++) {
    const match = children.find(
      (c) => c.slashName === tokens[i] || c.slashAliases?.includes(tokens[i])
    );
    if (!match) break;
    node = match;
    children = match.children || [];
    consumed = i + 1;
  }
  return node ? { node, consumed } : null;
}

// ── Shared runtime handlers ──────────────────────────────

function configPage(initialTab: import("./components/config/types.js").ConfigTabId) {
  return async (ctx: CommandContext): Promise<CommandOutcome> => ({
    resultText: "", showPanel: {overlay: "configPanel", props: {project: resolveProject(ctx), initialTab}},
  });
}

async function lessonListHandler(ctx: CommandContext): Promise<CommandOutcome> {
  const name = resolveProject(ctx);
  if (!name) return noProject(ctx);
  return { resultText: "", showPanel: { overlay: "lessonsPanel", props: { project: name } } };
}

async function memoryListHandler(ctx: CommandContext): Promise<CommandOutcome> {
  const name = resolveProject(ctx);
  if (!name) return noProject(ctx);
  return { resultText: "", showPanel: { overlay: "memoryPanel", props: { project: name } } };
}

async function trialListHandler(ctx: CommandContext): Promise<CommandOutcome> {
  const name = resolveProject(ctx);
  if (!name) return noProject(ctx);
  return { resultText: "", showPanel: { overlay: "trialPanel", props: { project: name } } };
}

async function formalListHandler(ctx: CommandContext): Promise<CommandOutcome> {
  const name = resolveProject(ctx);
  if (!name) return noProject(ctx);
  return { resultText: "", showPanel: { overlay: "formalPanel", props: { project: name } } };
}

// ── HANDLERS: keyed by REGISTRY node name ────────────────

const HANDLERS: Record<string, (ctx: CommandContext, args: string[]) => Promise<CommandOutcome>> = {
  "workspace.delegationDraft": async (ctx, [task]) => {
    if (!task) return {resultText: say(ctx,{
      en:"Open /processlist and use /create <task> to request delegation.",
      zh:"到 /processlist 后用 /create <任务> 提交助手任务。"})};
    if (!ctx.activeProject) return noProject(ctx);
    return {
      navigateTo: "process_list", commandDraft: "/create " + task,
      resultText: say(ctx,{en:"Unsent draft · Enter requests delegation · Esc discards",
        zh:"委派草稿未提交 · Enter 确认委派 · Esc 放弃"}),
    };
  },
  "process.create": async (ctx, [task]) => {
    const commandDraft = "/create " + (task || "");
    if (!ctx.activeProject) return {...noProject(ctx), commandDraft};
    if (!task) return {commandDraft, resultText: say(ctx,{en:"/create <task>",zh:"/create <助手任务>"})};
    let admission: Awaited<ReturnType<SubmitDelegation>> | undefined;
    try { admission = await ctx.createB?.(task); }
    catch { admission = "unconfirmed"; }
    if (admission === "admitted") return {navigateTo: "workspace", resultText: say(ctx,{
      en:"The main process accepted your request. Check /processlist for assistants.",
      zh:"主进程已接收委派请求，可在 /processlist 查看助手。"})};
    if (admission === "waiting") return {commandDraft, resultText: say(ctx,{
      en:"Task not submitted. The main process needs your answer. Esc discards the draft, then Esc returns.",
      zh:"任务未提交，主进程正在等你答复。按 Esc 放弃草稿，再按 Esc 返回主对话。"})};
    if (admission === "unconfirmed") return {commandDraft, resultText: say(ctx,{
      en:"Submission unconfirmed. Check the conversation before retrying.",
      zh:"无法确认是否提交，请先核对主对话再决定是否重试。"})};
    if (admission === "rejected" || admission === undefined) return {commandDraft, resultText: say(ctx,{
      en:"Task not submitted. Check the project and connection, then retry.",
      zh:"任务未提交。请核对当前项目和连接后重试。"})};
    return {commandDraft, resultText: say(ctx,{
      en:"Task not submitted. Main process busy. Press Enter to retry when free (GITGO-E3107).",
      zh:"任务未提交。主进程正忙，空闲后按 Enter 重试（GITGO-E3107）。"})};
  },
  "process.rename": async (ctx, args) => {
    const project = resolveProject(ctx);
    if (!project) return noProject(ctx);
    if (!ctx.selectedProcessId) return {resultText: say(ctx,{en:"Select a subprocess first",zh:"请先选择一个子进程"})};
    const display_name = args.join(" ").trim();
    if (!display_name) return {resultText: say(ctx,{en:"/rename <display name>",zh:"/rename <显示名称>"})};
    await ctx.client.callTool("process.rename", {project, process_id: ctx.selectedProcessId, display_name});
    await ctx.refreshProcesses?.();
    return {resultText: say(ctx,{en:`Renamed to ${display_name}. Identity unchanged.`,zh:`已更名为“${display_name}”，身份不变。`})};
  },
  "process.archive": async (ctx, args) => {
    if (args.length) return {resultText:"/archive"};
    const project = resolveProject(ctx);
    if (!project) return noProject(ctx);
    if (!ctx.selectedProcessId) return {resultText: say(ctx,{en:"Select a subprocess first",zh:"请先选择一个子进程"})};
    await ctx.client.callTool("process.archive", {project, process_id: ctx.selectedProcessId, archived: true});
    await ctx.refreshProcesses?.();
    return {resultText: say(ctx,{en:"Archived from this list; execution and data unchanged",zh:"已从列表归档，执行和数据均未改变"})};
  },
  "process.detail": async(ctx)=>{
    const project=resolveProject(ctx);if(!project)return noProject(ctx);
    return {resultText:"",showPanel:{overlay:"processDetail",props:{project,
      processId:ctx.scene==="process_list"?ctx.selectedProcessId||"":ctx.activeProcessId||""}}};
  },
  // System
  "app.help": async () => ({ resultText: "", showHelp: true }),
  "app.quit": async () => ({ resultText: "", showQuit: true }),
  "projects.bin": async () => ({ resultText: "", showPanel: { overlay: "binPanel" } }),

  // Projects scene
  "projects.create": async () => ({ resultText: "", showCreate: true }),
  "projects.version": async (ctx, args) => args.length
    ? {resultText: say(ctx,{en:"/version — view version and updates without arguments",zh:"请直接输入 /version 查看版本和更新，无需参数"})}
    : {resultText: "", showPanel: {overlay: "updatePanel"}},
  "projects.archive": async (ctx, args) => {
    if (args.length) return {resultText:"/archive"};
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    await archiveProject(ctx.client, name);
    ctx.refresh();
    return { resultText: say(ctx,{en:`${name} archived`,zh:`已归档 ${name}`}) };
  },
  "projects.stats_overview": async () => ({
    resultText: "", showPanel: { overlay: "statsOverview" },
  }),
  "workspace.stats": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "statsPanel", props: { project: name } } };
  },
  "workspace.publish": async (ctx) => {
    const name=resolveProject(ctx);if(!name)return noProject(ctx);
    return {resultText:"",showPanel:{overlay:"publishPanel",props:{project:name}}};
  },
  "publish.trial": trialListHandler,
  "publish.formal": async ctx => {
    const project = resolveProject(ctx);
    return project ? {resultText:"",showPanel:{overlay:"publishPanel",props:{project,initialRow:"formal"}}} : noProject(ctx);
  },
  "projects.export": async () => ({ resultText: "", showExport: true }),
  "projects.config": configPage("providers"),
  "projects.preferences": configPage("display"),
  "preferences.display": configPage("display"),
  "preferences.work": configPage("work"),

  // Navigation
  "nav.processlist": async () => ({ resultText: "", navigateTo: "process_list" }),
  "workspace.compact": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    // Open first so a provider-backed compaction never looks like a frozen terminal.
    return { resultText: "", showPanel: { overlay: "compactPanel", props: {
      project: name, processId: ctx.activeProcessId || "",
      result: { status: "starting", attempt: 0 },
    } } };
  },
  "workspace.undo": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    let preview:any;
    try {preview=await previewUndo(ctx.client,name,ctx.activeProcessId || "");}
    catch(error){
      const issue=maintenanceIssue(error);
      if(issue)return {resultText:say(ctx,issue)};
      throw error;
    }
    return {resultText: "", showPanel: {overlay: "undoPanel", props: {
      project: name, processId: ctx.activeProcessId || preview.process_id || "", preview,
    }}};
  },
  "workspace.btw": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const question = args.join(" ").trim();
    if (!question) return { resultText: say(ctx,{en:"/btw <question>",zh:"/btw <问题>"}) };
    return { resultText: "", showPanel: { overlay: "btwPanel", props: {
      project: name,
      processId: ctx.activeProcessId || "",
      question,
      answer: "",
      reasoning: "",
      sidecarId: randomUUID(),
    } } };
  },

  // Config deep-links (projects scene)
  "provider.model": async () => ({resultText:"",showPanel:{overlay:"modelPicker",props:{kind:"route"}}}),
  "config.general": configPage("display"),
  "config.keybindings": configPage("keybindings"),
  "config.llm": configPage("providers"),
  "config.llm.default": configPage("providers"),

  "config.bin": async () => ({ resultText: "", showPanel: { overlay: "binPanel" } }),
  "config.bin.delete_delay": async () => ({ resultText:"", showPanel:{overlay:"binPanel",props:{initialTab:"delay"}} }),

  // Runtime root — opens the secondary menu overlay
  "workspace.runtime": async () => ({
    resultText: "",
    showPanel: { overlay: "runtimeMenu" },
  }),

  // Lesson
  "runtime.lesson": lessonListHandler,
  "runtime.lesson.list": lessonListHandler,
  "runtime.lesson.search": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const q = args.join(" ");
    if (!q) return { resultText: say(ctx,{en:"/runtime lesson search <query>",zh:"/runtime lesson search <关键词>"}) };
    return { resultText: "", showPanel: { overlay: "lessonsPanel", props: { project: name, initialQuery: q } } };
  },
  "runtime.lesson.verify": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const id = args[0];
    const version = args[1];
    if (!id || !version) return { resultText: say(ctx,{en:"Review and verify in /runtime lesson, or use /runtime lesson verify <id> <content-version>",zh:"请在 /runtime lesson 中核对，或用 /runtime lesson verify <编号> <内容版本>"}) };
    await lessonVerify(ctx.client, name, id, version);
    return { resultText: say(ctx,{en:`Experience verified`,zh:`经验已核实`}) };
  },

  // Contract
  "runtime.contract": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "context", props: { project: name } } };
  },

  // Governance
  "runtime.governance": async () => ({
    resultText: "", showPanel: {overlay:"governancePanel", props:{initialTab:0}},
  }),
  "runtime.governance.quality": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "governancePanel", props: { project: name, initialTab: 0 } } };
  },
  "runtime.governance.patterns": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "governancePanel", props: { project: name, initialTab: 1 } } };
  },
  "runtime.governance.feed": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "governancePanel", props: { project: name, initialTab: 2 } } };
  },
  "runtime.governance.releases": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "governancePanel", props: { project: name, initialTab: 3 } } };
  },

  "runtime.governance.events": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "governancePanel", props: { project: name, initialTab: 4 } } };
  },

  // Memory
  "runtime.memory": memoryListHandler,
  "runtime.memory.list": memoryListHandler,
  "runtime.memory.snapshot": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const result=await memorySnapshot(ctx.client, name);
    return { resultText: name+" · "+say(ctx,snapshotOutcome("snapshot",result).message) };
  },
  "runtime.memory.restore": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const ts = args[0];
    if (!ts) return { resultText: say(ctx,{en:"/runtime memory restore <timestamp>",zh:"/runtime memory restore <时间戳>"}) };
    const result=await memoryRestore(ctx.client, name, ts);
    return { resultText: name+" · "+say(ctx,snapshotOutcome("restore",result).message) };
  },

  // Context
  "runtime.context": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "runtimeContext", props: { project: name } } };
  },

  "runtime.tools": async (ctx) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    return { resultText: "", showPanel: { overlay: "runtimeToolsPanel", props: { project: name } } };
  },

  // Cross-daemon recovery is always explicit. The verified path additionally
  // requires a durable human attestation note; the Host never invents one.
  "runtime.recovery": async (ctx) => ({
    resultText: say(ctx,{en:"/runtime recovery <resume|resume_verified|discard> <process ID>",
      zh:"/runtime recovery <resume|resume_verified|discard> <进程编号>"}),
  }),
  "runtime.recovery.resume": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const processId = args[0];
    if (!processId) return { resultText: say(ctx,{en:"/runtime recovery resume <process_id>",zh:"/runtime recovery resume <进程编号>"}) };
    const result: any = await resumeRecovery(ctx.client, name, processId);
    return { resultText: name+" · "+label(result?.status || "resumed",value=>say(ctx,value)), refreshTrigger: true };
  },
  "runtime.recovery.resume_verified": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const processId = args[0];
    const note = args.slice(1).join(" ").trim();
    if (!processId || !note) {
      return { resultText: say(ctx,{en:"/runtime recovery resume_verified <process_id> <manual verification note>",zh:"/runtime recovery resume_verified <进程编号> <人工核对说明>"}) };
    }
    const result: any = await resumeRecovery(ctx.client, name, processId, {
      manuallyVerified: true,
      verificationNote: note,
    });
    return { resultText: name+" · "+label(result?.status || "resumed",value=>say(ctx,value)), refreshTrigger: true };
  },
  "runtime.recovery.discard": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const processId = args[0];
    const reason = args.slice(1).join(" ").trim();
    if (!processId) return { resultText: say(ctx,{en:"/runtime recovery discard <process_id> [reason]",zh:"/runtime recovery discard <进程编号> [原因]"}) };
    await discardRecovery(ctx.client, name, processId, reason);
    return { resultText: say(ctx,{en:`${name} · Recovery discarded`,zh:`${name} · 已放弃恢复会话`}), refreshTrigger: true };
  },

  // Trial
  "runtime.trial": trialListHandler,
  "runtime.trial.list": trialListHandler,
  "runtime.trial.triage": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const idx = legacyIndex(args[0]);
    const act = args[1]?.toLowerCase();
    if (idx===undefined || (act!=="accept" && act!=="promote" && act!=="discard")) return { resultText: say(ctx,{en:"/runtime trial triage <index> <accept|promote|discard>",zh:"/runtime trial triage <序号> <accept|promote|discard>"}) };
    const receipt=legacyReceipt(act,idx,await trialTriage(ctx.client, name, idx, act));
    return {resultText:name+" · "+say(ctx,receipt.message)};
  },

  // Formal
  "runtime.formal": formalListHandler,
  "runtime.formal.list": formalListHandler,
  "runtime.formal.edit": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const idx = legacyIndex(args[0]);
    const msg = args.slice(1).join(" ");
    if (idx===undefined || !msg) return { resultText: say(ctx,{en:"/runtime formal edit <index> <message>",zh:"/runtime formal edit <序号> <说明>"}) };
    const receipt=legacyReceipt("edit",idx,await formalEditMessage(ctx.client, name, idx, msg));
    return {resultText:name+" · "+say(ctx,receipt.message)};
  },
  "runtime.formal.delete": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const idx = legacyIndex(args[0]);
    if (idx===undefined) return { resultText: say(ctx,{en:"/runtime formal delete <index>",zh:"/runtime formal delete <序号>"}) };
    const receipt=legacyReceipt("delete",idx,await formalDelete(ctx.client, name, idx));
    return {resultText:name+" · "+say(ctx,receipt.message)};
  },
  "runtime.formal.dissolve": async (ctx, args) => {
    const name = resolveProject(ctx);
    if (!name) return noProject(ctx);
    const idx = legacyIndex(args[0]);
    if (idx===undefined) return { resultText: say(ctx,{en:"/runtime formal dissolve <index>",zh:"/runtime formal dissolve <序号>"}) };
    const receipt=legacyReceipt("dissolve",idx,await formalDissolve(ctx.client, name, idx));
    return {resultText:name+" · "+say(ctx,receipt.message)};
  },

};

// ── executeCommand ───────────────────────────────────────

export async function executeCommand(
  cmd: string,
  ctx: CommandContext,
): Promise<CommandOutcome> {
  let clean = cmd.trim();
  if (clean.startsWith("/")) clean = clean.slice(1).trim();
  const parts = clean.split(/\s+/);
  const action = parts[0]?.toLowerCase();
  if (!action) return { resultText: "" };

  // Normalize short root aliases (s→status, h→help, q→quit)
  const resolvedAction = SHORT_ALIASES[action] || action;
  const tokens = [resolvedAction, ...parts.slice(1)];

  // Filter REGISTRY to commands available in current scene
  const sceneRegistry = REGISTRY.filter(
    (c) => !c.scene || c.scene.includes(ctx.scene)
  );

  try {
    const found = findNode(tokens, sceneRegistry);

    if (found && HANDLERS[found.node.name]) {
      // Await inside this try boundary. Returning the raw Promise lets an
      // asynchronous backend rejection escape the catch and terminate Ink.
      // Task descriptions can contain quoted paths, indentation and line breaks.
      const args = found.node.slashName === "create" && ctx.scene !== "projects"
        ? [clean.slice(parts[0]!.length).trim()] : tokens.slice(found.consumed);
      return await HANDLERS[found.node.name](ctx, args);
    }

    // Node partially matched — if it has children, show subcommand help
    if (found && found.node.children && found.node.children.length > 0) {
      const subs = found.node.children
        .filter((c) => !c.hidden)
        .map((c) => c.slashName)
        .join("|");
      return { resultText: `${found.node.slashName} <${subs}>` };
    }

    // Unknown command
    return {resultText: formatNotice(1001, {
      cmd:"/"+action+" · "+say(ctx,{en:"See /help for commands on this screen.",zh:"输入 /help 查看本页指令。"}),
    },ctx.language)};
  } catch (e: any) {
    return { resultText: needsBackup(e) ? say(ctx,noBackup) : formatNotice(4001, { reason: e.message },ctx.language) };
  }
}
