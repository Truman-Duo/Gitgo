// src/input/commandInput.ts — shared COMMAND-mode key resolution + action applier.
// ConfigPanel tabs (and future overlays) share the same /-command input model:
// a pure resolver turns a key event into CommandAction(s); the applier mutates
// the shared cmdInput buffer + suggestion index. No React, no side effects here.

import type { Dispatch, SetStateAction } from "react";
import type { TextOp } from "./keymap.js";
import { applyTextOp, type UseTextInputReturn } from "../hooks/useTextInput.js";
import { matchChord } from "./bindings.js";

export type CommandAction =
  | { type: "insertSlash" }
  | { type: "run"; command?: string }
  | { type: "suggestionUp" }
  | { type: "suggestionDown" }
  | { type: "suggestionTab" }
  | { type: "text"; op: TextOp };

export function isCommandMode(cmdValue: string, input: string): boolean {
  return cmdValue.startsWith("/") || (input.startsWith("/") && cmdValue === "");
}

/** Both Enter and a pointer activation respect commands that still need arguments. */
export function acceptLocalSuggestion(value: string, label: string, mode: "execute" | "fill" = "fill"): CommandAction {
  if (label === value.trim()) return {type:"run"};
  return mode === "execute" ? {type:"run", command:label} : {type:"suggestionTab"};
}

export function resolveCommandKeys(
  cmdValue: string,
  suggestionCount: number,
  input: string,
  key: any,
  activeSuggestion = "",
  activeSuggestionMode: "execute" | "fill" = "fill",
): CommandAction[] {
  if (input === "/" && cmdValue === "") return [{ type: "insertSlash" }];
  if (matchChord("enter", input, key)) {
    return [suggestionCount > 0 ? acceptLocalSuggestion(cmdValue, activeSuggestion, activeSuggestionMode) : {type:"run"}];
  }
  if (matchChord("up", input, key) && suggestionCount > 0) return [{ type: "suggestionUp" }];
  if (matchChord("down", input, key) && suggestionCount > 0) return [{ type: "suggestionDown" }];
  if (matchChord("backspace", input, key)) return [{ type: "text", op: { op: "delete_back" } }];
  if (matchChord("delete", input, key)) return [{ type: "text", op: { op: "delete_forward" } }];
  if (matchChord("left", input, key)) return [{ type: "text", op: { op: "move_cursor", delta: -1 } }];
  if (matchChord("right", input, key)) return [{ type: "text", op: { op: "move_cursor", delta: 1 } }];
  if (matchChord("home", input, key)) return [{ type: "text", op: { op: "move_to_start" } }];
  if (matchChord("end", input, key)) return [{ type: "text", op: { op: "move_to_end" } }];
  if (input && input.length >= 1 && !key.ctrl && !key.meta) {
    return [{ type: "text", op: { op: "insert", text: input } }];
  }
  return [];
}

export type CommandHandlers = {
  cmdInput: UseTextInputReturn;
  suggestionLabels: string[];
  suggestionIdx: number;
  setSuggestionIdx: Dispatch<SetStateAction<number>>;
  runCommand: (cmd: string) => void;
};

export function applyCommandAction(a: CommandAction, h: CommandHandlers): void {
  switch (a.type) {
    case "insertSlash":
      h.cmdInput.insert("/");
      break;
    case "run": {
      const cmd = (a.command ?? h.cmdInput.value).trim();
      if (cmd) {
        h.runCommand(cmd);
        h.setSuggestionIdx(0);
      }
      break;
    }
    case "suggestionUp":
      h.setSuggestionIdx((s) => (s - 1 + h.suggestionLabels.length) % h.suggestionLabels.length);
      break;
    case "suggestionDown":
      h.setSuggestionIdx((s) => (s + 1) % h.suggestionLabels.length);
      break;
    case "suggestionTab":
      h.cmdInput.setValue(h.suggestionLabels[h.suggestionIdx % h.suggestionLabels.length]);
      break;
    case "text":
      applyTextOp(a.op, h.cmdInput);
      break;
  }
}
