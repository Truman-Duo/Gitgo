import {label} from "../ui/runtimeLabels.js";
import {useCopy} from "../ui/PageFrame.js";
// src/components/LessonsTab.tsx — v4 blueprint: Pending + Abstract + Instances layers
import React, { memo } from "react";
import { Box, Text } from "@anthropic/ink";
import type { Color } from "@anthropic/ink";
import { colors, truncate } from "../theme/index.js";

type Props = { lessons: any; width: number; legacy?: boolean };

const SEV_LABEL: Record<string, string> = {
  critical: "C", high: "H", medium: "M", low: "L",
};

const SEV_COLOR: Record<string, Color> = {
  critical: colors.named.red,
  high: colors.named.yellow,
  medium: colors.named.gray,
  low: colors.named.gray,
};

function freshness(lesson: any,t:Parameters<typeof label>[1]): string {
  const state = String(lesson?.applicability?.state || "current");
  return state === "current" ? "" : " · "+label(state,t);
}

export const LessonsTab = memo(function LessonsTab({ lessons, width, legacy }: Props) {
  const t=useCopy();
  if (!lessons) return <Text dimColor>{t({en:"Loading...",zh:"正在读取…"})}</Text>;

  const pending = lessons?.pending || [];
  const abstract = lessons?.abstract || [];
  const instances = lessons?.instances || [];
  const noSummary = t({en:"No description recorded",zh:"未记录说明"});
  const hasAny = pending.length > 0 || abstract.length > 0 || instances.length > 0;
  if (!hasAny) return legacy ? null : <Text dimColor>{t({en:"No legacy lessons recorded.",zh:"尚无旧经验记录。"})}</Text>;

  return (
    <Box flexDirection="column">
      {legacy && <Text bold>{t({en:"Legacy lessons",zh:"旧经验"})}</Text>}
      {/* Pending */}
      {pending.length > 0 ? (
        <Box flexDirection="column">
          <Text bold>{t({en:"Pending",zh:"待审阅"})} ({pending.length})</Text>
          {pending.slice(0, 10).map((l: any, i: number) => {
            const sev = l.severity || "medium";
            const letter = SEV_LABEL[sev] || "M";
            const color = SEV_COLOR[sev] || colors.named.gray;
            const trigger = l.trigger || l.description || l.rule || noSummary;
            return (
              <Box key={i} flexDirection="row">
                <Text color={color}>[{letter}]</Text>
                <Text dimColor> {truncate(trigger, Math.max(1,width-10))}{freshness(l,t)}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {/* Abstract */}
      {abstract.length > 0 ? (
        <Box flexDirection="column">
          <Text bold>{t({en:"Abstract",zh:"抽象规则"})} ({abstract.length})</Text>
          {abstract.slice(0, 10).map((a: any, i: number) => {
            const rule = a.rule || a.trigger || a.description || noSummary;
            const sev = a.severity || "medium";
            const letter = SEV_LABEL[sev] || "M";
            const color = SEV_COLOR[sev] || colors.named.gray;
            return (
              <Box key={i} flexDirection="row">
                <Text color={color}>[{letter}]</Text>
                <Text dimColor> {truncate(rule, Math.max(1,width-10))}{freshness(a,t)}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {/* Instances */}
      {instances.length > 0 ? (
        <Box flexDirection="column">
          <Text bold>{t({en:"Instances",zh:"应用实例"})} ({instances.length})</Text>
          {instances.slice(0, 10).map((ins: any, i: number) => {
            const loc = ins.file ? ins.file + (ins.line ? ":" + ins.line : "") : ins.trigger;
            const summary = [loc, ins.rule || ins.description].filter(Boolean).join(" · ") || noSummary;
            const date = ins.applied_at || ins.verified_at || "";
            const dateStr = date ? date.slice(0, 10) : "";
            const sev = ins.severity || "medium";
            const letter = SEV_LABEL[sev] || "L";
            const color = SEV_COLOR[sev] || colors.named.gray;
            return (
              <Box key={i} flexDirection="row">
                <Text color={color}>[{letter}]</Text>
                <Text dimColor> {truncate(summary, Math.max(1,width-(dateStr?20:7)))}</Text>
                {dateStr ? <Text dimColor> {"—"} {dateStr}</Text> : null}
                <Text dimColor>{freshness(ins,t)}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}
    </Box>
  );
});
