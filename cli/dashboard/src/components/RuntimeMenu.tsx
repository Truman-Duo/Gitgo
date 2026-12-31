import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages} from "../ui/pageContract.js";
import {RUNTIME_TABS, runtimeTabs} from "./RuntimeShell.js";
import {PageHeader} from "../ui/PageHeader.js";
// src/components/RuntimeMenu.tsx — /runtime secondary menu (LLMConfig-style tab header)
// Root tabs own navigation until Enter moves focus into the selected page.
import React, { memo, useState } from "react";
import { Box } from "@anthropic/ink";
import { InputSuspension, useManagedInput as useInput } from "../input/runtime.js";
import { resolveRuntimeMenuKey } from "../input/overlays/runtimeMenu.js";
import { usePanelSize } from "../theme/index.js";
import { clampHeaderIndex } from "./HorizontalHeaderStrip.js";
import type { BackendClient } from "../backend/client.js";
import type { ProcessInfo, ToolEvent } from "../hooks/useLoopData.js";
import { InlineContext } from "./InlineContext.js";
import { RuntimeContentFocus } from "./runtimePointer.js";
import { LessonsPanel } from "./LessonsPanel.js";
import { ExperienceEditorActivity } from "./ExperiencePendingPanel.js";
import { GovernancePanel } from "./GovernancePanel.js";
import { MemoryPanel } from "./MemoryPanel.js";
import { RuntimeContextPanel } from "./RuntimeContextPanel.js";
import { RuntimeToolsPanel } from "./RuntimeToolsPanel.js";
import { TaskMechanismsPanel } from "./TaskMechanismsPanel.js";
import type { UseTextInputReturn } from "../hooks/useTextInput.js";
import type { ExperiencePending } from "../hooks/useExperiencePending.js";
import type { FooterConfig } from "./CommandBar.js";

export type RuntimeEntry =
  | { tab: "lesson"; query?: string; legacy?: boolean }
  | { tab: "contract" }
  | { tab: "governance"; subTab?: number }
  | { tab: "memory" | "context" | "tools" };

type Props = {
  cols: number;
  rows: number;
  client: BackendClient;
  project: string;
  processes: Record<string, ProcessInfo>;
  toolEvents?: ToolEvent[];
  onDismiss: () => void;
  cmdInput: UseTextInputReturn;
  onFooter: (config: FooterConfig | null) => void;
  experiencePending?: ExperiencePending | null;
  openExperiencePending?: boolean;
  entry?: RuntimeEntry;
};

export const RuntimeMenu = memo(function RuntimeMenu({
  cols: _cols, rows: _rows, client, project, processes, toolEvents, onDismiss,
  cmdInput, onFooter, experiencePending, openExperiencePending = false, entry,
}: Props) {
  const t=useCopy();
  const ITEMS=runtimeTabs(t, experiencePending?.items.length);
  const { w } = usePanelSize({ minWidth: 40, widthOffset: 4 });
  const [selIdx, setSelIdx] = useState(() => entry ? RUNTIME_TABS.findIndex(item => item.id === entry.tab) : 0);
  const [focus, setFocus] = useState<"header" | "content" | "direct">(
    entry?.tab === "contract" ? "content" : entry ? "direct" : openExperiencePending ? "content" : "header",
  );
  const contentFocused = focus !== "header";
  const activeId = ITEMS[selIdx]?.id || "lesson";
  const [editingExperience, setEditingExperience] = useState(false);
  const lessonVisible = activeId === "lesson";
  const menuHelp=useLocalHelpCommand("runtime",undefined,!contentFocused);
  useInput((input: string, key: any) => {
    if(menuHelp.handle(input,key))return;
    if (contentFocused) return false;
    for (const a of resolveRuntimeMenuKey(input, key)) {
      if (a.type === "dismiss") {
        // Leaving a different tab cannot silently discard a suspended edit.
        if (editingExperience) {
          setSelIdx(ITEMS.findIndex(item => item.id === "lesson"));
          setFocus("content");
        } else onDismiss();
      } else if (a.type === "move") {
        setSelIdx((s) => clampHeaderIndex(s, a.delta, ITEMS.length));
      } else if (a.type === "confirm") {
        setFocus("content");
      }
    }
  }, {isActive: !contentFocused});

  const enterFromHeader=!contentFocused && !menuHelp.active ? () => setFocus("content") : undefined;
  const leaveContent = () => {
    if (focus === "direct") onDismiss();
    else setFocus("header");
  };
  const content = lessonVisible
    ? null
    : activeId === "contract"
      ? <InlineContext key={project} project={project} client={client} interactive={contentFocused} onDismiss={leaveContent}/>
      : activeId === "governance"
        ? <GovernancePanel key={project} client={client} project={project} processes={processes} toolEvents={toolEvents} cols={_cols} onDismiss={leaveContent}
            initialTab={entry?.tab === "governance" ? entry.subTab : undefined} interactive={contentFocused}/>
        : activeId === "memory"
          ? <MemoryPanel client={client} project={project} cols={_cols} onDismiss={leaveContent} interactive={contentFocused}/>
          : activeId === "context"
            ? <RuntimeContextPanel project={project} processes={processes} onDismiss={leaveContent} interactive={contentFocused}/>
            : activeId === "mechanisms"
              ? <TaskMechanismsPanel client={client} project={project} processes={processes} onDismiss={leaveContent} interactive={contentFocused}/>
              : <RuntimeToolsPanel client={client} project={project} cols={_cols} onDismiss={leaveContent} interactive={contentFocused}/>;

  return (
    <PageFrame page={pages.runtime}>
      {/* Tab header */}
      <PageHeader items={ITEMS} selected={selIdx} width={w} contentFocused={contentFocused}
        onSelect={!menuHelp.active ? index => { setSelIdx(index); setFocus("header"); } : undefined} onActivate={() => setFocus("content")}/>

      {(lessonVisible || editingExperience) && <Box display={lessonVisible ? "flex" : "none"}
        flexDirection="column" flexGrow={1} minHeight={0}>
        <InputSuspension suspended={!lessonVisible || !contentFocused}>
          <RuntimeContentFocus.Provider value={lessonVisible ? enterFromHeader : undefined}>
          <ExperienceEditorActivity.Provider value={setEditingExperience}>
            <LessonsPanel key={experiencePending?.projectId ?? project}
              client={client} project={project} cols={_cols} onDismiss={leaveContent}
              experiencePending={experiencePending} onDismissPending={openExperiencePending ? onDismiss : undefined}
              initialQuery={entry?.tab === "lesson" ? entry.query : undefined}
              initialLegacy={entry?.tab === "lesson" && entry.legacy}
              interactive={lessonVisible && contentFocused} cmdInput={cmdInput} onFooter={onFooter}/>
          </ExperienceEditorActivity.Provider>
          </RuntimeContentFocus.Provider>
        </InputSuspension>
      </Box>}
      <RuntimeContentFocus.Provider value={enterFromHeader}>
      {lessonVisible ? null : <Box flexDirection="column" flexGrow={1} minHeight={0}>{content}</Box>}
      </RuntimeContentFocus.Provider>
    </PageFrame>
  );
});
