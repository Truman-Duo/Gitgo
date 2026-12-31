import {copy,type Copy} from "../ui/pageContract.js";
// src/components/Overview.tsx — compact project list
// Uses string padding for column alignment — no inner Box wrappers so
// backgroundColor on Text elements drives correct Ink dirty/blit behavior.
import React, { memo, useLayoutEffect, useRef } from "react";
import { Box, Text, ScrollBox } from "@anthropic/ink";
import type {DOMElement, ScrollBoxHandle} from "@anthropic/ink";
import type { ProjectRow } from "../hooks/useGitgoData.js";
import { usePanelSize, truncate, padEndWidth } from "../theme/index.js";
import {SelectionRow, SelectionText, TableHeaderText} from "./Selection.js";
import { projectRuntimeCategory } from "../projectRuntimeState.js";

type Props = { viewport?: React.RefObject<ScrollBoxHandle|null>; projects: ProjectRow[]; sel: number; mode: "NORMAL" | "COMMAND"; cols: number; listActive: boolean;
  onSelectProject?: (index: number) => void; onOpenProject?: (name: string) => void; onRetry?: () => void; language?: "en" | "zh" };

export const Overview = memo(function Overview({ viewport,projects, sel, mode, cols: _cols, listActive, onSelectProject, onOpenProject, onRetry, language = "en" }: Props) {
  const t=(value:Copy)=>copy(value,language);
  const { w: terminalWidth, h } = usePanelSize({ minWidth: 60 });
  const w = Math.max(1, Math.min(terminalWidth, _cols) - 2);
  const local = useRef<ScrollBoxHandle>(null);
  const scrollRef=viewport??local;
  const selectedRow = useRef<DOMElement>(null);
  useLayoutEffect(() => {
    if (selectedRow.current) scrollRef.current?.scrollIntoView(selectedRow.current);
  }, [sel, w, h, projects[sel]?.name]);
  const procW = Math.min(7, Math.max(0,w - 5));
  const fixedW = procW;
  const flexW = w - fixedW;
  const nameW = Math.floor(flexW * 0.5);
  const pathW = flexW - nameW;
  const tableFocused = listActive;

  // Projects arrive pre-ordered by the same canonical state projection.
  const running = projects.filter(p => projectRuntimeCategory(p) === "running");
  const pending = projects.filter(p => projectRuntimeCategory(p) === "pending");
  const reading = projects.filter(p => projectRuntimeCategory(p) === "reading");
  const unavailable = projects.filter(p => projectRuntimeCategory(p) === "unavailable");
  const groups = [
    { label: language === "zh" ? "运行中" : "Running", items: running, start: 0 },
    { label: language === "zh" ? "已完成 / 等待" : "Completed / Waiting", items: pending, start: running.length },
    { label: language === "zh" ? "正在读取运行状态" : "Reading runtime status", items: reading, start: running.length + pending.length },
    { label: language === "zh" ? "不可用" : "Unavailable", items: unavailable, start: running.length + pending.length + reading.length },
  ];

  return (
    <Box flexDirection="column" paddingLeft={1} paddingRight={1} paddingTop={1} flexGrow={1} minHeight={0}>
      <TableHeaderText>{padEndWidth(truncate(t({en:"Name",zh:"项目名称"}),nameW),nameW)}<Text dimColor>
        {padEndWidth(t({en:"Active",zh:"执行中"}),procW)}{t({en:"Path",zh:"项目位置"})}
      </Text></TableHeaderText>

      {projects.length === 0 ? (
        <Box flexDirection="column" paddingTop={1}>
          {onRetry ? <Box onClick={onRetry} clickMode="action"><Text dimColor>{t({en:"Press Enter to retry",zh:"按 Enter 重试"})}</Text></Box>
            : <Text dimColor>{t({en:"No projects yet.",zh:"还没有项目。"})}</Text>}

        </Box>
      ) : null}

      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
      {groups.map((group) => {
        if (group.items.length === 0) return null;
        return (
          <React.Fragment key={group.label}>
            <Text dimColor bold>
              {group.label} ({group.items.length})
            </Text>
            {group.items.map((p, gi) => {
              const i = group.start + gi;
              const isSelected = i === sel;

              const procBadge = p.daemonOnline && p.countScope === "live_executions"
                ? "~" + String(p.activeProcessCount)
                : projectRuntimeCategory(p) === "running" ? String(p.activeProcessCount) : "";
              const procStr = (procBadge || "-").padEnd(procW);

              const pathBase = p.workspace.split(/[\\/]/).filter(Boolean).pop() || p.workspace;
              const nameTextW = Math.max(1, nameW);
              const paddedName = padEndWidth(truncate(p.name, nameTextW), nameTextW);
              const pathStr = truncate(pathBase, pathW);

              return (
                <SelectionRow key={p.name} ref={isSelected ? selectedRow : undefined} selected={isSelected} focused={tableFocused} flexDirection="row"
                  onActivate={tableFocused && onOpenProject ? () => onOpenProject(p.name) : undefined}
                  onSelect={tableFocused && onSelectProject ? () => onSelectProject(i) : undefined}>
                  <SelectionText>
                    {paddedName}
                  </SelectionText>
                  <SelectionText dimColor>{procStr}</SelectionText>
                  <SelectionText dimColor>{pathStr}</SelectionText>
                </SelectionRow>
              );
            })}
          </React.Fragment>
        );
      })}
      </ScrollBox>
    </Box>
  );
});
