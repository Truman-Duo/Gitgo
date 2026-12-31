import {useCallback, useLayoutEffect, useRef} from "react";
import type {Suggestion} from "../components/CommandBar.js";
import {useCommandHint} from "../components/ModuleHelpBoundary.js";
import {acceptLocalSuggestion, applyCommandAction, resolveCommandKeys, type CommandHandlers} from "../input/commandInput.js";

/** A footer may outlive a render of the page it serves. Resolve the clicked index
 * against that page's current candidates, not a pending selection state update. */
export function useCommandChoices(
  cmdInput: CommandHandlers["cmdInput"], suggestions: readonly Suggestion[], selected: number,
  setSuggestionIdx: CommandHandlers["setSuggestionIdx"], runCommand: CommandHandlers["runCommand"], enabled = true,
) {
  useCommandHint(enabled && !cmdInput.value);
  useLayoutEffect(() => {setSuggestionIdx(0);}, [cmdInput.value, setSuggestionIdx]);
  const index = Math.min(selected, Math.max(0, suggestions.length - 1));
  const handlers = {cmdInput, suggestionLabels: suggestions.map(row => row.label), suggestionIdx:index, setSuggestionIdx, runCommand};
  const current = useRef<typeof handlers & {suggestions: readonly Suggestion[]} | null>(null);
  useLayoutEffect(() => {
    current.current = enabled && cmdInput.value.startsWith("/") ? {...handlers, suggestions} : null;
    return () => {current.current = null;};
  });
  const activate = useCallback((row: number, label:string) => {
    const active = current.current, item = active?.suggestions[row];
    if (!active || !item || item.label !== label) return;
    applyCommandAction(acceptLocalSuggestion(active.cmdInput.value, item.label, item.inputMode), {...active, suggestionIdx:row});
  }, []);
  const handle = (text:string, key:Record<string,any>) => {
    if (!enabled) return;
    const item = suggestions[index];
    for (const action of resolveCommandKeys(cmdInput.value, suggestions.length, text, key, item?.label, item?.inputMode)) {
      applyCommandAction(action,handlers);
    }
  };
  return {index, activate, handle};
}
