// src/components/EventsTab.tsx — Governance: Recent events with tool icons
import React, { memo } from "react";
import { Box, Text } from "@anthropic/ink";
import type { ToolEvent } from "../hooks/useLoopData.js";
import { toolIcon, colors } from "../theme/index.js";
import {label} from "../ui/runtimeLabels.js";
import type {Copy} from "../ui/pageContract.js";
import {useCopy} from "../ui/PageFrame.js";

const operations:Record<string,Copy>={
  scan:{en:"Scan",zh:"扫描"},formalize:{en:"Create formal record",zh:"生成正式记录"},
  sync:{en:"Sync",zh:"同步"},push:{en:"Push",zh:"推送"},tool_executed:{en:"Tool call",zh:"工具调用"},
  triage_accept:{en:"Accept change",zh:"接收变更"},triage_promote:{en:"Move to workspace",zh:"转入工作区"},
  triage_discard:{en:"Discard change",zh:"丢弃变更"},delete_formal:{en:"Delete formal record",zh:"删除正式记录"},
  dissolve_formal:{en:"Dissolve formal record",zh:"拆解正式记录"},
};
type Props = { events: any[]; toolEvents: ToolEvent[]; width: number };

export const EventsTab = memo(function EventsTab({ events, toolEvents, width }: Props) {
  const t=useCopy();
  const toolItems = toolEvents.slice(-15).map((event) => ({
    type: "tool" as const,
    timestamp:event.timestamp,
    time:event.timestamp?.slice(11,19)||"",
    toolName:event.tool_name,
    allowed:event.allowed,
    agent:event.role && event.role!==event.process_id ? label(event.role,t) : "",
  }));

  // Do not let a burst of tool calls displace the project history.
  const eventItems = events.map((e: any) => ({
    type: "event" as const,
    timestamp:e.timestamp,
    time: e.timestamp?.slice(11, 19) || "",
    text: [Object.hasOwn(operations,e.operation)?t(operations[e.operation]!):e.operation,
      e.status==="success"?t({en:"Succeeded",zh:"成功"}):label(e.status,t)].filter(Boolean).join(" · "),
  }));

  const combined = [...toolItems, ...eventItems]
    .sort((a, b) => (b.timestamp||"").localeCompare(a.timestamp||""));

  if (combined.length === 0) return <Text dimColor>{t({en:"No recent events",zh:"暂无近期事件"})}</Text>;

  return (
    <Box flexDirection="column">
      {combined.map((item, i) => {
        if (item.type === "event") {
          return (
            <Box key={i} flexDirection="row">
              <Text dimColor>{item.time} </Text>
              <Text dimColor>{item.text.slice(0, width - 12)}</Text>
            </Box>
          );
        }
        const tItem = item as typeof toolItems[0];
        const icon = toolIcon(tItem.toolName);
        const statusColor = tItem.allowed ? colors.named.green : colors.named.red;
        const statusLabel = tItem.allowed ? t({en:"Allowed",zh:"已放行"}) : t({en:"Blocked",zh:"未放行"});
        return (
          <Box key={i} flexDirection="row">
            <Text dimColor>{tItem.time} </Text>
            <Text dimColor>{icon} {tItem.toolName}</Text>
            <Text> </Text>
            <Text color={statusColor}>{statusLabel}</Text>
            {tItem.agent ? (
              <Text dimColor> {tItem.agent}</Text>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
});
