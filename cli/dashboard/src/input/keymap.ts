// src/input/keymap.ts — pure key→action resolution.
// Single source of truth for keyboard dispatch. Takes a read-only snapshot of
// UI state (InputContext) + a key event, returns a list of InputActions the
// thin controller applies. No React, no side effects here (except the
// clipboard paste, which is handled by the controller before this runs).
//
// Three action kinds:
//   state  → dispatched to the store reducer (state/store.ts).
//   text   → drives an imperative useTextInput buffer (cmd / text / llm).
//   effect → async/side-effecting intents (run_command / stop_process / send_chat).

import type {
  AppAction,
  NavigatePatch,
  Mode,
  OverlayType,
  Scene,
  StatusBarSelection,
} from "../state/store.js";
import { isChatScene } from "../state/store.js";
import type { Suggestion } from "../components/CommandBar.js";
import {isBindingAction} from "./router.js";
import { chordLabel, matchChord } from "./bindings.js";

// ── Text buffer ops (drive useTextInput methods) ──────────

export type TextBuffer = "cmd" | "text" | "llm";

export type TextOp =
  | { op: "insert"; text: string; paste?: boolean }
  | { op: "delete_back" }
  | { op: "delete_forward" }
  | { op: "move_cursor"; delta: number }
  | { op: "move_visual_line"; delta: -1 | 1; width: number }
  | { op: "move_word"; delta: number }
  | { op: "move_to_start" }
  | { op: "move_to_end" }
  | { op: "kill_to_end" }
  | { op: "kill_to_start" }
  | { op: "kill_word_back" }
  | { op: "yank" }
  | { op: "set_value"; text: string; reply?: {kind:"conditions"|"discuss"; index:number} };

// ── Effects (async / side-effecting intents) ──────────────

export type EffectAction =
  | { type: "run_command"; cmd: string }
  | { type: "stop_process"; pid: string }
  | { type: "send_chat"; text: string; decisionSubmission?: boolean }
  | { type: "scroll_chat"; delta: number }
  | { type: "scroll_chat_bottom" }
  | { type: "focus_decision"; details?: boolean }
  | { type: "edit_prompt_external" }
  | { type: "previous_decision_question" }
  | { type: "next_decision_question" }
  | { type: "report_notice"; code: number; params?: Record<string, any> };

// ── InputAction (keymap output) ───────────────────────────

export type InputAction =
  | { kind: "state"; action: AppAction }
  | { kind: "text"; buffer: TextBuffer; op: TextOp }
  | { kind: "effect"; effect: EffectAction };

// ── Context (read-only snapshot of UI state) ──────────────

export type InterruptTarget = { pid?: string; requestId?: string; running: boolean };

export type InputContext = {
  scene: Scene;
  agentReturnScene?: "workspace" | "process_list";
  mode: Mode;
  chatInputFocused: boolean;

  // command buffer (cmdInput)
  cmdValue: string;
  cmdCursor: number;

  // text buffer (textInput)
  textValue: string;
  textCursor: number;
  textVisualWidth: number;

  // projects / selection
  projectsLength: number;
  projectNames: string[];
  sel: number;
  activeProject: string | null;

  // process list
  processListIds: string[];
  processListSelIdx: number;

  // Footer entries in the project workspace.
  runningBIds: string[];
  statusBarSelection: StatusBarSelection;
  statusBarFocused: boolean;
  notificationsAvailable?: boolean;
  modelShortcutAvailable?: boolean;
  effortShortcut?: import("../backend/tools.js").EffortOptions;

  // Host-owned user decision currently rendered in the A workspace.
  decisionOptionLabels: (string | null)[];
  decisionRoundCanGoBack?: boolean;
  decisionRoundCanSelectQuestion?: boolean;
  decisionAllowFreeForm: boolean;
  decisionSelection: number;
  decisionOffscreen?: boolean;
  decisionHasDetails?: boolean;
  decisionDetailsOpen?: boolean;
  decisionComposing: boolean;
  decisionSubmitting: boolean;
  chatBusy: boolean;

  // command suggestions / history
  suggestions: Suggestion[];
  suggestionIdx: number;
  cmdHistory: string[];
  cmdHistoryIdx: number;

  // interrupt resolution (computed by controller from live process map)
  interruptTarget: InterruptTarget;
};

// ── Action builders ───────────────────────────────────────

function state(a: AppAction): InputAction {
  return { kind: "state", action: a };
}
function text(buffer: TextBuffer, op: TextOp): InputAction {
  return { kind: "text", buffer, op };
}
function effect(e: EffectAction): InputAction {
  return { kind: "effect", effect: e };
}

// Navigation preserves scoped chat drafts and clears only the command buffer.
function nav(scene: Scene, patch?: NavigatePatch): InputAction[] {
  return [
    text("cmd", { op: "set_value", text: "" }),
    state({ type: "navigate", scene, patch }),
  ];
}

function pushOverlay(overlay: OverlayType, props?: Record<string, any>): InputAction[] {
  return [
    text("cmd", { op: "set_value", text: "" }),
    state({ type: "push_overlay", overlay, props }),
  ];
}

/** Both Enter and a double click act on the same pending decision. */
export function activateDecisionOption(
  ctx: Pick<InputContext,"decisionOptionLabels"|"decisionSubmitting"|"decisionAllowFreeForm">,
  index: number,
): InputAction[] {
  if (index < 0 || index >= ctx.decisionOptionLabels.length + Number(ctx.decisionAllowFreeForm)) return [];
  // A/B decisions are control messages for the current task tree.  A
  // live root stream is expected while a child waits for approval, so
  // only a duplicate decision submission is blocked here.
  if (ctx.decisionSubmitting) {
    return [effect({ type: "report_notice", code: 2004 })];
  }
  if (index < ctx.decisionOptionLabels.length && ctx.decisionOptionLabels[index] == null) return [];
  if(index===ctx.decisionOptionLabels.length)return [
    text("text",{op:"set_value",text:""}),
    state({type:"set_chat_input_focused",focused:true}),
    state({type:"set_decision_composing",composing:true}),
  ];
  return [
    state({ type: "set_decision_submitting", submitting: true }),
    effect({
      type: "send_chat",
      text: `Choose option ${index + 1}: ${ctx.decisionOptionLabels[index]}`,
      decisionSubmission: true,
    }),
  ];
}

function enterCommand(): InputAction[] {
  return [
    text("cmd", { op: "set_value", text: "" }),
    state({ type: "enter_command" }),
  ];
}

function exitCommand(alsoResetHistory = false): InputAction[] {
  const acts: InputAction[] = [state({ type: "exit_command" })];
  if (alsoResetHistory) acts.push(state({ type: "set_cmd_history_idx", index: -1 }));
  return acts;
}

function suggestionValue(
  scene: Scene,
  suggestion: Suggestion,
  current: string,
  forEditor: boolean,
): string {
  let value: string;
  if (suggestion.label.startsWith("/")) {
    value = suggestion.label;
  } else {
    const lastSpace = current.lastIndexOf(" ");
    value = lastSpace >= 0
      ? current.slice(0, lastSpace + 1) + suggestion.label
      : suggestion.label;
  }
  // Chat renders its slash as prompt chrome; the editor buffer never owns it.
  // Command execution, and non-chat command bars, still use a complete `/cmd`.
  if (forEditor && isChatScene(scene) && value.startsWith("/")) {
    value = value.slice(1);
  }
  return value;
}

export function acceptCommandSuggestion(scene: Scene, current: string, suggestion: Suggestion): InputAction {
  // Browsing a partial command must not archive the selected project or process.
  if (suggestion.label === "/archive" && current.trim().replace(/^\//, "").toLowerCase() !== "archive") {
    return text("cmd", {op: "set_value", text: suggestionValue(scene, suggestion, current, true)});
  }
  if (suggestion.inputMode === "fill") {
    const value = suggestionValue(scene, suggestion, current, true);
    return text("cmd", {op: "set_value", text: value.trimEnd() + " "});
  }
  return effect({type: "run_command", cmd: suggestionValue(scene, suggestion, current, false)});
}

// ── Scene keymap ──────────────────────────────────────────

export function resolveSceneKey(ctx: InputContext, input: string, key: any): InputAction[] {
  if (ctx.scene === "workspace" && ctx.mode === "NORMAL") {
    const targets: StatusBarSelection[] = ctx.runningBIds.map((_, index) => index);
    if (ctx.modelShortcutAvailable) targets.push("model");
    if (ctx.effortShortcut) targets.push("effort");
    if (ctx.activeProject && ctx.notificationsAvailable) targets.push("notifications");
    const count = targets.length;
    const current = targets.indexOf(ctx.statusBarSelection);
    if (matchChord("tab", input, key) && count > 0) {
      const focus = state({ type: "set_status_bar_focused", focused: !ctx.statusBarFocused });
      return !ctx.statusBarFocused && current < 0
        ? [state({ type: "select_status_bar", selection: targets[0]! }), focus] : [focus];
    }
    if (ctx.statusBarFocused) {
      if (!count || current < 0 || matchChord("escape", input, key)) {
        return [state({ type: "set_status_bar_focused", focused: false })];
      }
      const selected = current;
      const left = matchChord("left", input, key);
      if (left || matchChord("right", input, key)) {
        const next = (selected + count + (left ? -1 : 1)) % count;
        return [state({ type: "select_status_bar", selection: targets[next]! })];
      }
      if (matchChord("enter", input, key)) {
        const target = targets[selected];
        if (target === "model") return [state({type: "push_overlay", overlay: "modelPicker"})];
        if (target === "effort") return [state({type: "push_overlay", overlay: "effortPicker", props: {options: ctx.effortShortcut}})];
        if (target === "notifications") return [state({ type: "push_overlay", overlay: "notificationDrawer" })];
        if (typeof target === "number") return [state({ type: "navigate", scene: "agent_detail", patch: { activeAgentId: ctx.runningBIds[target] } })];
      }
      return [];
    }
  }
  // P1: COMMAND mode
  if (ctx.mode === "COMMAND") {
    if (!isChatScene(ctx.scene)) {
      const cmdVal = ctx.cmdValue;
      if (!cmdVal.startsWith("/")) {
        // List navigation mode: arrows move selection, Enter enters.
        if (ctx.scene === "projects") {
          if (matchChord("up", input, key)) return [state({ type: "select_project", index: Math.max(0, ctx.sel - 1) })];
          if (matchChord("down", input, key)) return [state({ type: "select_project", index: Math.min(ctx.projectsLength - 1, ctx.sel + 1) })];
          if (matchChord("enter", input, key) && ctx.projectsLength > 0) {
            return nav("workspace", { activeProject: ctx.projectNames[ctx.sel] ?? null, activeAgentId: null });
          }
        } else if (ctx.scene === "process_list") {
          if (matchChord("escape", input, key)) return nav("workspace");
          if (matchChord("tab", input, key)) return nav("workspace");
          if (matchChord("up", input, key)) return [state({ type: "select_process", index: Math.max(0, ctx.processListSelIdx - 1) })];
          if (matchChord("down", input, key)) return [state({ type: "select_process", index: Math.min(ctx.processListIds.length - 1, ctx.processListSelIdx + 1) })];
          if (matchChord("enter", input, key)) {
            const pid = ctx.processListIds[ctx.processListSelIdx];
            if (pid) return [state({ type: "navigate", scene: "agent_detail", patch: { activeAgentId: pid } })];
            return [];
          }
        }
        if (matchChord("escape", input, key)) return [];
        // Non-chat scenes have no free-text editor. Only a leading slash opens
        // the command bar; other printable keys must not create a dead buffer.
        if (!(input.startsWith("/") && cmdVal === "")) return [];
      }
    }
    return resolveCommandInput(ctx, input, key);
  }

  // Close the active editor first. Awaiting a reply is also interruptible,
  // but that action belongs to the question, not its text editor.
  if (isChatScene(ctx.scene) && matchChord("escape", input, key)
      && !(ctx.decisionComposing && ctx.decisionOptionLabels.length && !ctx.decisionSubmitting)
      && (ctx.interruptTarget.pid || ctx.interruptTarget.requestId)
      && ctx.interruptTarget.running) {
    return [state({ type: "push_overlay", overlay: "interruptConfirm", props: {
      processId: ctx.interruptTarget.pid, requestId: ctx.interruptTarget.requestId,
      project: ctx.activeProject,
      subtree: ctx.scene === "workspace",
    } })];
  }

  // A pending decision is an explicit interaction mode. Keep the routing
  // identity in useChat/sendChat, while deterministic UI bookkeeping stays in
  // the host instead of consuming model turns.
  if(isChatScene(ctx.scene) && ctx.decisionRoundCanSelectQuestion && !ctx.decisionSubmitting && !ctx.decisionComposing && (!ctx.chatInputFocused || ctx.textValue==="")){
    if(matchChord("left",input,key))return [effect({type:"previous_decision_question"})];
    if(matchChord("right",input,key))return [effect({type:"next_decision_question"})];
  }
  if (isChatScene(ctx.scene) && ctx.decisionRoundCanGoBack && !ctx.decisionSubmitting && !ctx.decisionComposing && !ctx.chatInputFocused && matchChord("left", input, key)) {
    return [effect({type: "previous_decision_question"})];
  }
  if (isChatScene(ctx.scene) && ctx.decisionOptionLabels.length > 0) {
    if (ctx.decisionComposing) {
      if (matchChord("escape", input, key)) {
        return [
          text("text", { op: "set_value", text: "" }),
          state({ type: "set_chat_input_focused", focused: false }),
          state({ type: "set_decision_composing", composing: false }),
        ];
      }
      // The ordinary NORMAL editor owns all other keys while composing.
    } else {
      const count = ctx.decisionOptionLabels.length + Number(ctx.decisionAllowFreeForm);
      if (matchChord("end", input, key)) return [effect({type:"focus_decision"})];
      if (ctx.decisionHasDetails && matchChord("right", input, key)) {
        return [effect({type:"focus_decision", details:true})];
      }
      if (matchChord("left", input, key) && !ctx.decisionSubmitting && !ctx.textValue) {
        if (ctx.decisionDetailsOpen) return [effect({type:"focus_decision", details:false})];
        return ctx.scene === "agent_detail"
          ? nav(ctx.agentReturnScene || "workspace", {activeAgentId:null}) : nav("projects");
      }
      if (matchChord("slash", input, key)) return enterCommand();
      const select = (index: number) => {
        const actions = [state({ type: "set_decision_selection", index })];
        // A virtualized card may not be mounted yet when browsing history.
        if (ctx.decisionOffscreen) actions.push(effect({type:"focus_decision"}));
        return actions;
      };
      if (matchChord("up", input, key)) return select((ctx.decisionSelection - 1 + count) % count);
      if (matchChord("down", input, key)) return select((ctx.decisionSelection + 1) % count);
      if (/^[1-9]$/.test(input)) {
        const index = Number(input) - 1;
        return index < count ? select(index) : [];
      }
      if (matchChord("enterNoShift", input, key)) {
        if (!ctx.decisionSubmitting && ctx.decisionOffscreen) return [effect({type:"focus_decision"})];
        return activateDecisionOption(ctx,Math.min(ctx.decisionSelection,count-1));
      }
      if (ctx.decisionAllowFreeForm) {
        const kind = isBindingAction("decision.conditions", input, key) ? "conditions"
          : isBindingAction("decision.discuss", input, key) ? "discuss" : null;
        if (kind) {
          const index = ctx.decisionSelection;
          const label = ctx.decisionOptionLabels[index];
          const draft: TextOp = label === undefined ? {op:"set_value", text:""} : {
            op:"set_value", reply:{kind, index},
            text:kind === "conditions" ? `Choose option ${index+1}: ${label}; conditions: ` : `Discuss option ${index+1}: ${label}; concern: `,
          };
          return [text("text", draft), state({type:"set_chat_input_focused",focused:true}),
            state({type:"set_decision_composing",composing:true})];
        }
      }
      if (matchChord("escape", input, key)) return [];
      if (input && input.length >= 1 && !key.ctrl && !key.meta && ctx.decisionAllowFreeForm) {
        return [
          text("text", { op: "set_value", text: input }),
          state({ type: "set_chat_input_focused", focused: true }),
          state({ type: "set_decision_composing", composing: true }),
        ];
      }
      return [];
    }
  }

  // Idle Escape only releases editor focus. Active execution is handled once,
  // before decision/command modes above; never cancel as a second side effect.
  if (matchChord("escape", input, key)) {
    if (ctx.chatInputFocused) return [state({ type: "set_chat_input_focused", focused: false })];
    if (!isChatScene(ctx.scene)) return [];
    return [effect(ctx.textValue ? {type:"report_notice",code:2001}
      : {type:"report_notice",code:2005,params:{back:chordLabel("left")}})];
  }

  // P3: "/" enters COMMAND mode (empty text only)
  if (matchChord("slash", input, key) && ctx.textValue === "") {
    return enterCommand();
  }

  // P4: Screen-specific navigation. Help is deliberately command-only
  // (`/help`) so printable question marks remain ordinary input everywhere.
  if (ctx.scene === "workspace") {
    if (matchChord("tab", input, key)) {
      return [];
    }
    if (matchChord("shiftEnter", input, key)) return [
      state({ type: "set_chat_input_focused", focused: true }),
      text("text", {op: "insert", text: "\n"}),
    ];
  }

  // P5.5: Chat scroll (unfocused only — typing keeps the cursor keys)
  if (isChatScene(ctx.scene) && !ctx.chatInputFocused && !ctx.statusBarFocused) {
    if (matchChord("up", input, key)) return [effect({ type: "scroll_chat", delta: -1 })];
    if (matchChord("down", input, key)) return [effect({ type: "scroll_chat", delta: 1 })];
    if (matchChord("pageUp", input, key)) return [effect({ type: "scroll_chat", delta: -10 })];
    if (matchChord("pageDown", input, key)) return [effect({ type: "scroll_chat", delta: 10 })];
    if (matchChord("end", input, key)) return [effect({ type: "scroll_chat_bottom" })];
  }

  // P5.6: Left arrow — cursor when typing, back navigation when idle
  if (matchChord("left", input, key)) {
    if (ctx.chatInputFocused || ctx.textValue.length > 0) {
      return [text("text", { op: "move_cursor", delta: -1 })];
    }
    if (ctx.scene === "agent_detail") return nav(ctx.agentReturnScene || "workspace", { activeAgentId: null });
    if (ctx.scene === "workspace") return nav("projects");
    return [];
  }
  if (matchChord("right", input, key)) return [text("text", { op: "move_cursor", delta: 1 })];
  if (matchChord("home", input, key)) return [text("text", { op: "move_to_start" })];
  if (matchChord("end", input, key)) return [text("text", { op: "move_to_end" })];
  if (matchChord("delete", input, key)) return [text("text", { op: "delete_forward" })];

  // P5.7: Emacs word nav (Ctrl+Left/Right, Alt+B/F)
  if (matchChord("ctrlLeft", input, key)) return [text("text", { op: "move_word", delta: -1 })];
  if (matchChord("ctrlRight", input, key)) return [text("text", { op: "move_word", delta: 1 })];
  if (matchChord("altB", input, key)) return [text("text", { op: "move_word", delta: -1 })];
  if (matchChord("altF", input, key)) return [text("text", { op: "move_word", delta: 1 })];

  // P5.8: Kill-ring (Ctrl+K/U/W/Y)
  if (matchChord("ctrlK", input, key)) return [text("text", { op: "kill_to_end" })];
  if (matchChord("ctrlU", input, key)) return [text("text", { op: "kill_to_start" })];
  if (matchChord("ctrlW", input, key)) return [text("text", { op: "kill_word_back" })];
  if (matchChord("ctrlY", input, key)) return [text("text", { op: "yank" })];
  if (isChatScene(ctx.scene) && matchChord("ctrlG", input, key)) {
    return [effect({type: "edit_prompt_external"})];
  }
  if (isChatScene(ctx.scene) && ctx.chatInputFocused) {
    if (matchChord("up", input, key)) return [text("text", {op: "move_visual_line", delta: -1, width: ctx.textVisualWidth})];
    if (matchChord("down", input, key)) return [text("text", {op: "move_visual_line", delta: 1, width: ctx.textVisualWidth})];
  }

  // P6: NORMAL text input — insert + auto-focus
  if (input && input.length >= 1 && !key.ctrl && !key.meta && !key.return) {
    const acts: InputAction[] = [text("text", { op: "insert", text: input, paste: Boolean(key.paste) })];
    if (!ctx.chatInputFocused && (ctx.scene === "projects" || ctx.scene === "workspace" || ctx.scene === "agent_detail")) {
      acts.push(state({ type: "set_chat_input_focused", focused: true }));
    }
    return acts;
  }

  // P7: Backspace in NORMAL
  if (matchChord("backspace", input, key) && ctx.textValue.length > 0 && ctx.textCursor > 0) {
    return [text("text", { op: "delete_back" })];
  }

  // P8: Enter in NORMAL
  if (matchChord("enter", input, key)) {
    if (ctx.textValue.trim()) {
      const decisionReply = ctx.decisionAllowFreeForm;
      if (isChatScene(ctx.scene) && (decisionReply ? ctx.decisionSubmitting : ctx.chatBusy)) {
        return [effect({ type: "report_notice", code: 2004 })];
      }
      const txt = ctx.textValue.trim();
      const acts: InputAction[] = [text("text", { op: "set_value", text: "" })];
      if (isChatScene(ctx.scene)) {
        if (decisionReply) acts.push(state({type: "set_decision_submitting", submitting: true}));
        acts.push(effect({ type: "send_chat", text: txt, ...(decisionReply ? {decisionSubmission: true} : {}) }));
      }
      return acts;
    }
    if (ctx.scene === "projects" && ctx.projectsLength > 0) {
      return nav("workspace", { activeProject: ctx.projectNames[ctx.sel] ?? null, activeAgentId: null });
    }
    return [];
  }

  return [];
}

// ── Command input keymap (COMMAND-mode editing) ───────────

export function resolveCommandInput(ctx: InputContext, input: string, key: any): InputAction[] {
  const canExitCommand = isChatScene(ctx.scene);
  const cmdBuf = ctx.cmdValue;
  const cmdCursor = ctx.cmdCursor;
  const suggestions = ctx.suggestions;
  const suggestionIdx = ctx.suggestionIdx;
  const suggestionsActive =
    suggestions.length > 0 && (isChatScene(ctx.scene) ? true : cmdBuf.startsWith("/"));

  if (matchChord("enter", input, key)) {
    if (suggestionsActive) {
      const s = suggestions[suggestionIdx % suggestions.length];
      if (s) return [acceptCommandSuggestion(ctx.scene, cmdBuf, s)];
    }
    const cmd = cmdBuf.trim();
    if (cmd) return [effect({ type: "run_command", cmd })];
    if (canExitCommand) {
      return [text("cmd", { op: "set_value", text: "" }), ...exitCommand()];
    }
    return [];
  }

  if (matchChord("escape", input, key)) {
    if (cmdBuf.length > 0) {
      return [
        text("cmd", { op: "set_value", text: "" }),
        state({ type: "set_cmd_history_idx", index: -1 }),
      ];
    }
    if (canExitCommand) return exitCommand(true);
    return [];
  }

  if (matchChord("left", input, key)) return [text("cmd", { op: "move_cursor", delta: -1 })];
  if (matchChord("right", input, key)) return [text("cmd", { op: "move_cursor", delta: 1 })];
  if (matchChord("home", input, key)) return [text("cmd", { op: "move_to_start" })];
  if (matchChord("end", input, key)) return [text("cmd", { op: "move_to_end" })];

  if (matchChord("backspace", input, key)) {
    if (cmdCursor > 0) return [text("cmd", { op: "delete_back" })];
    if (canExitCommand) return exitCommand();
    return [];
  }
  if (matchChord("delete", input, key)) {
    if (cmdCursor < cmdBuf.length) return [text("cmd", { op: "delete_forward" })];
    return [];
  }

  if (matchChord("up", input, key)) {
    if (suggestionsActive) {
      return [state({ type: "set_suggestion_idx", index: (suggestionIdx - 1 + suggestions.length) % suggestions.length })];
    }
    const cmdHistory = ctx.cmdHistory;
    const cmdHistoryIdx = ctx.cmdHistoryIdx;
    if (cmdHistory.length > 0) {
      const nextIdx = cmdHistoryIdx === -1 ? cmdHistory.length - 1 : Math.max(0, cmdHistoryIdx - 1);
      return [
        text("cmd", { op: "set_value", text: cmdHistory[nextIdx] }),
        state({ type: "set_cmd_history_idx", index: nextIdx }),
      ];
    }
    if (canExitCommand) {
      return [text("cmd", { op: "set_value", text: "" }), ...exitCommand()];
    }
    return [];
  }

  if (matchChord("down", input, key)) {
    if (suggestionsActive) {
      return [state({ type: "set_suggestion_idx", index: (suggestionIdx + 1) % suggestions.length })];
    }
    const cmdHistoryIdx = ctx.cmdHistoryIdx;
    if (cmdHistoryIdx > -1) {
      const nextIdx = cmdHistoryIdx + 1;
      if (nextIdx >= ctx.cmdHistory.length) {
        return [
          text("cmd", { op: "set_value", text: "" }),
          state({ type: "set_cmd_history_idx", index: -1 }),
        ];
      }
      return [
        text("cmd", { op: "set_value", text: ctx.cmdHistory[nextIdx] }),
        state({ type: "set_cmd_history_idx", index: nextIdx }),
      ];
    }
    return [];
  }

  if (input && input.length >= 1 && !key.ctrl && !key.meta) {
    return [text("cmd", { op: "insert", text: input })];
  }

  return [];
}
