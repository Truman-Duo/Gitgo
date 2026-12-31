import {copy,type Copy} from "../ui/pageContract.js";
// src/components/CommandBar.tsx — v7: FooterConfig injection for overlays.
// chat scenes (workspace, agent_detail) → NORMAL box for typing, / to command.
// non-chat scenes (projects, process_list) → no NORMAL box,
//   / pops COMMAND box, Esc dismisses it.
// Overlays inject a FooterConfig to override the footer; CommandBar renders
// the overlay's cmdInput/suggestions/status instead of the default scene props.
import React, { memo } from "react";
import { Box, Text, Ansi } from "@anthropic/ink";
import { TextInput } from "./TextInput.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import type {Feedback} from "../hooks/useFeedback.js";
import {SuggestionRow, usePointerAnchor} from "./Selection.js";
import { isChatScene, type Scene, type Mode } from "../state/store.js";
import type { UseTextInputReturn } from "../hooks/useTextInput.js";
import { colors, displayWidth, truncate, useColorTransition } from "../theme/index.js";
import { ContextStatus } from "./ContextStatus.js";
import { StatusBarNotice } from "./StatusBarNotice.js";
import {geometry} from "../theme/tokens.js";
import type { ProcessInfo } from "../hooks/useLoopData.js";

export type Suggestion = {
  label: string;
  description: string;
  inputMode?: "execute" | "fill";
};

/** Overlay-provided footer configuration. */
export type FooterConfig =
  | { hidden: true }
  | {
      hidden?: false;
      kind?: "command" | "normal";
      secret?: boolean;
      preserveStatus?: boolean;
      readOnly?: boolean;
      cmdInput: UseTextInputReturn;
      statusText: string;
      suggestions: Suggestion[];
      suggestionIdx: number;
      onSuggestionSelect?: (index: number) => void;
      onSuggestionActivate?: (index: number, label:string) => void;
      cmdResult: string;
    };

type Props = {
  width: number;
  mode: Mode;
  advancement?: "auto" | "manual" | null;
  advancementPending?: boolean;
  advancementUnavailable?: boolean;
  textInput: UseTextInputReturn;
  cmdInput: UseTextInputReturn;
  cmdResult: string;
  sceneFeedback?: Feedback;
  readerFeedback?: Feedback;
  statusText: string;
  suggestions: Suggestion[];
  suggestionIdx: number;
  onSuggestionSelect?: (index: number) => void;
  onSuggestionActivate?: (index: number, label:string) => void;
  scene: Scene;
  footerOverride?: FooterConfig | null;
  workerStrip?: React.ReactNode;
  statusModel?: FooterAction;
  statusEffort?: FooterAction;
  statusNotice?: { count: number; focused: boolean; onOpen?: () => void };
  contextPct?: string;
  cachePct?: number | null;
  cacheScope?: string;
  footerDrawer?: React.ReactNode;
  editorHidden?: boolean;
  editorFocused?: boolean;
  language?: "en" | "zh";
};
type FooterAction = {label: string; focused: boolean; onOpen?: () => void};

export function CommandInputFrame({borderColor,prompt,onFocus,children}:{
  borderColor:React.ComponentProps<typeof Box>["borderColor"]; prompt?:string;
  onFocus?:()=>void; children:React.ReactNode;
}) {
  return <Box flexDirection="column" paddingX={1} borderStyle="single" borderLeft={false} borderRight={false}
    borderColor={borderColor} clickMode={onFocus ? "text" : undefined} onClick={onFocus}>
    <Box flexDirection="row">{prompt ? <Ansi>{prompt}</Ansi> : null}{children}</Box>
  </Box>;
}

export const CommandBar = memo(function CommandBar({
  width, mode, advancement, advancementPending = false, advancementUnavailable = false, textInput, cmdInput, cmdResult, sceneFeedback, readerFeedback,
  statusText, suggestions, suggestionIdx, onSuggestionSelect, onSuggestionActivate, scene, footerOverride,
  workerStrip, statusNotice, statusModel, statusEffort, contextPct, cachePct, cacheScope,
  footerDrawer, editorHidden = false, editorFocused = true,
  language = "en",
}: Props) {
  const t=(value:Copy)=>copy(value,language);
  const isOverridden = !!(footerOverride && !footerOverride.hidden);
  const overrideKind = isOverridden ? (footerOverride.kind ?? "command") : "command";

  // Overrides may be a COMMAND bar (green, / prompt) or a NORMAL bar
  // (blue, shared normal prompt) via the `kind` field.
  const isCommand = isOverridden ? overrideKind === "command" : mode === "COMMAND";
  const effectiveCommand = isOverridden ? overrideKind === "command" : (isCommand || !isChatScene(scene));
  const explicitCommand = isOverridden ? false : (isCommand && isChatScene(scene));

  // Use overlay values when overridden
  const activeCmdInput = isOverridden ? footerOverride.cmdInput : cmdInput;
  const activeCmdResult = isOverridden ? footerOverride.cmdResult : cmdResult;
  const activeFeedback = footerOverride ? undefined : sceneFeedback;
  const sceneStatus = !isOverridden || footerOverride.preserveStatus;
  const activeStatusText = sceneStatus ? statusText : footerOverride.statusText;
  const activeSuggestions: Suggestion[] = isOverridden
    ? footerOverride.suggestions
    : suggestions;
  const activeSuggestionIdx = isOverridden ? footerOverride.suggestionIdx : suggestionIdx;
  const selectSuggestion = isOverridden ? footerOverride.onSuggestionSelect : onSuggestionSelect;
  const activateSuggestion = isOverridden ? footerOverride.onSuggestionActivate : onSuggestionActivate;

  // Non-chat scenes: suggestions only when user has typed a leading /
  const nonChatScene = !isChatScene(scene);
  const showSuggestions = effectiveCommand && activeSuggestions.length > 0
    && (nonChatScene ? activeCmdInput.value.startsWith("/") : true);
  const idx = activeSuggestions.length ? activeSuggestionIdx % activeSuggestions.length : 0;
  const windowAnchor = usePointerAnchor(idx, showSuggestions ? `${width}/${activeSuggestions.length}/${activeCmdInput.value}` : "");
  // List scenes keep their green command bar mounted, with a prompt when idle.
  const projectListIdle = !isOverridden && (scene === "projects" || scene === "process_list") && !activeCmdInput.value.startsWith("/");
  const showInput = !editorHidden && (isOverridden || isChatScene(scene) || scene === "projects" || scene === "process_list" || activeCmdInput.value.startsWith("/"));

  // Border color animation on mode switch
  const effectiveColor = useColorTransition(
    effectiveCommand,
    colors.input.normal.border,
    colors.input.command.border,
  );
  const contextValue = contextPct || "";
  const statusWidth = Math.max(1, width - 2);
  const noticeBudget = Math.max(1, Math.floor(statusWidth / 2));
  const noticeCount = statusNotice?.count ?? 0;
  const fullNotice = noticeCount ? t({en:`Notifications (${noticeCount})`,zh:`通知 (${noticeCount})`}) : "";
  const noticeLabel = displayWidth(fullNotice) <= noticeBudget ? fullNotice
    : truncate(t({en:`Notices ${noticeCount}`,zh:`通知 ${noticeCount}`}), noticeBudget);
  const noticeWidth = noticeLabel ? displayWidth(noticeLabel) : 0;
  const noticeGap = noticeWidth > 0 && noticeWidth < statusWidth ? 1 : 0;
  const leftWidth = Math.max(0, statusWidth - noticeWidth - noticeGap);
  const chatStatus = sceneStatus && isChatScene(scene);
  const modeLabel = advancementUnavailable ? t({en:"Mode unconfirmed",zh:"推进方式待核实"}) : advancement !== undefined
    ? (advancement === "auto" ? "AUTO" : advancement === "manual" ? "MANUAL" : "…") + (advancementPending ? " …" : "") : "";
  const contextPrefix = displayWidth("● ");
  const statusSeparatorWidth = displayWidth(" · ");
  const contextLabel = truncate(contextValue || "0%", Math.max(0, leftWidth - contextPrefix));
  const reserved = displayWidth(contextLabel) + contextPrefix + (modeLabel ? statusSeparatorWidth + displayWidth(modeLabel) : 0);
  const effortWidth = statusEffort ? Math.min(displayWidth(statusEffort.label), Math.max(0, Math.floor((leftWidth - reserved - 6) / 3))) : 0;
  const modelWidth = Math.max(0, leftWidth - reserved - statusSeparatorWidth - (effortWidth > 0 ? effortWidth + statusSeparatorWidth : 0));
  const focusedNarrow = !modelWidth && statusModel?.focused ? statusModel
    : !effortWidth && statusEffort?.focused ? statusEffort : null;
  const renderAction = (item: FooterAction, cells: number) => <>
    <Text dimColor> · </Text><StatusBarNotice label={truncate(item.label, cells)} selected={item.focused} onOpen={item.onOpen}/>
  </>;

  // Footer override hidden → render nothing (after all hooks to keep order stable).
  if (footerOverride && footerOverride.hidden) {
    return <Box flexDirection="column" flexShrink={0} />;
  }

  // Available width for text wrapping inside the input area.
  const outputWidth = Math.max(30, width);
  // Two horizontal padding cells plus the visible two-cell prompt are outside
  // TextInput's wrap width. Keeping the renderer and cursor on the same width
  // prevents cumulative drift on long CJK/emoji input.
  const horizontalPadding = 2;
  const promptWidth = effectiveCommand && !explicitCommand ? 0 : 2;
  const inputMaxWidth = Math.max(20, outputWidth - horizontalPadding - promptWidth);

  return (
    <Box flexDirection="column" flexShrink={0}>
      {workerStrip ? <Box paddingX={1}>{workerStrip}</Box> : null}
      {showInput && !footerDrawer && !footerOverride && readerFeedback ? (
        <FeedbackMessage formula feedback={readerFeedback}/>
      ) : null}
      {/* Input area */}
      {showInput && (
        <CommandInputFrame borderColor={effectiveColor}
          prompt={effectiveCommand && !explicitCommand ? undefined :
            explicitCommand ? colors.input.command.prompt : colors.input.normal.prompt}>
            {projectListIdle ? (
              <Text dimColor>{t(scene === "process_list"
                ? {en:"/create <task> to delegate · / for commands",zh:"/create <任务> 发起委派 · / 打开指令"}
                : {en:"Type / for commands",zh:"输入 / 打开指令"})}</Text>
            ) : isOverridden || effectiveCommand ? (
              <TextInput
                value={isOverridden && footerOverride.secret ? "•".repeat(activeCmdInput.value.length) : activeCmdInput.value}
                cursorOffset={activeCmdInput.cursor}
                showCursor={editorFocused&&!projectListIdle&&!(isOverridden&&footerOverride.readOnly)}
                color={effectiveCommand ? colors.input.command.fg : undefined}
                maxWidth={inputMaxWidth}
              />
            ) : (
              <TextInput
                value={textInput.value}
                cursorOffset={textInput.cursor}
                showCursor={editorFocused}
                maxWidth={inputMaxWidth}
              />
            )}
        </CommandInputFrame>
      )}

      {/* Command result — below the input box */}
      {showInput && !footerDrawer && (activeFeedback || activeCmdResult) ? (
        <Box flexDirection="row" paddingLeft={2} marginTop={1}>
          {activeFeedback ? <FeedbackMessage feedback={activeFeedback}/> : <Text color={colors.input.result.fg}>{activeCmdResult}</Text>}
        </Box>
      ) : null}

      {/* Suggestions — vertical list outside the box, pushes input up */}
      {footerDrawer ? <Box flexDirection="column" paddingLeft={geometry.choice.inset} marginTop={1}>{footerDrawer}</Box> : showSuggestions && (() => {
        const maxVisible = geometry.choice.maxVisible;
        const half = Math.floor(maxVisible / 2);
        const windowStart = Math.max(0, Math.min(windowAnchor.center - half, Math.max(0, activeSuggestions.length - maxVisible)));
        const visibleSlice = activeSuggestions.slice(windowStart, windowStart + maxVisible);
        return (
        <Box flexDirection="column" paddingLeft={geometry.choice.inset} marginTop={1}>
          {visibleSlice.map((s, i) => {
            const actualIdx = windowStart + i;
            const active = actualIdx === idx;
            return (
              <SuggestionRow key={s.label} selected={active} label={s.label} description={s.description}
                onSelect={selectSuggestion ? () => {windowAnchor.hold(actualIdx); selectSuggestion(actualIdx);} : undefined}
                onActivate={activateSuggestion ? () => activateSuggestion(actualIdx, s.label) : undefined}/>
            );
          })}
        </Box>
        );
      })()}

      {/* Status text */}
      <Box paddingLeft={1} paddingRight={1} marginTop={showInput ? 1 : 0}>
        {chatStatus ? (
          <>
            {leftWidth > 0 ? <Box width={leftWidth} height={1} flexShrink={0}>
              {focusedNarrow ? <StatusBarNotice label={truncate(focusedNarrow.label,leftWidth)} selected onOpen={focusedNarrow.onOpen}/> : <>
                <ContextStatus key={cacheScope} contextPct={contextLabel} cachePct={cachePct} width={statusWidth}/>
                {modeLabel && reserved <= leftWidth ? <><Text dimColor> · </Text>
                  <Text color={colors.input.advancement[advancementUnavailable ? "unavailable" : advancement ?? "unavailable"]}>{modeLabel}</Text></> : null}
                {statusModel && modelWidth > 0 ? renderAction(statusModel, modelWidth) : null}
                {statusEffort && effortWidth > 0 ? renderAction(statusEffort, effortWidth) : null}
              </>}
            </Box> : null}
            {statusNotice && noticeLabel ? <>
              {noticeGap ? <Box width={noticeGap} flexShrink={0}/> : null}
              <StatusBarNotice label={noticeLabel} selected={statusNotice.focused} onOpen={statusNotice.onOpen}/>
            </> : null}
          </>
        ) : (
          <>
            {contextValue ? <><ContextStatus key={cacheScope} contextPct={contextValue} cachePct={cachePct} width={statusWidth}/><Text>  </Text></> : null}
            <Text dimColor>{activeStatusText || " "}</Text>
          </>
        )}
      </Box>
    </Box>
  );
});
