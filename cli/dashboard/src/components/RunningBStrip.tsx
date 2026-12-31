import React from "react";
import {Box, Text} from "@anthropic/ink";
import type {ProcessInfo} from "../hooks/useLoopData.js";
import {agentLabel,processNames} from "../daemon/agentLabels.js";
import {useCopy} from "../ui/PageFrame.js";
import {colors, displayWidth, truncate} from "../theme/index.js";
import {selectionClick,SelectionText,usePointerAnchor} from "./Selection.js";

const marker = (worker: ProcessInfo) => worker.status === "running" ? "●" : "○";

export function RunningBStrip({runningB, processes, selIdx, focused, width, onOpen, onBrowse}: {
  processes?: Record<string,ProcessInfo>;
  runningB: ProcessInfo[]; selIdx: number; focused: boolean; width: number;
  onOpen?: (processId: string) => void; onBrowse?: (index: number) => void;
}) {
  const t=useCopy();
  const names = React.useMemo(() => processNames(processes ?? Object.fromEntries(
    runningB.map(worker=>[worker.process_id,worker])),t),[processes,runningB,t]);
  const nameFor = (worker: ProcessInfo) => names.get(worker.process_id) ?? agentLabel(worker,t);
  const labelWidth = (worker: ProcessInfo) => displayWidth(marker(worker)+" "+nameFor(worker));
  const selected = Math.max(0, Math.min(runningB.length - 1, selIdx));
  const anchor = usePointerAnchor(selected,JSON.stringify([width,...runningB.map(p=>[p.process_id,nameFor(p)])]));
  if (!runningB.length || width < 1) return null;
  let start = anchor.center;
  let end = start + 1;
  const size = (first: number, last: number) => runningB.slice(first, last).reduce((sum, worker) => sum + labelWidth(worker), 0)
    + Math.max(0, last - first - 1) * 2 + (first > 0 ? 2 : 0) + (last < runningB.length ? 2 : 0);
  while (end < runningB.length && size(start, end + 1) <= width) end++;
  while (start > 0 && size(start - 1, end) <= width) start--;
  const left = start > 0 && width >= 7, right = end < runningB.length && width >= 7;
  const singleWidth = width - (left ? 2 : 0) - (right ? 2 : 0);
  return <Box width={width} height={1} flexDirection="row" overflow="hidden">
    {left && <Box width={2} flexShrink={0} onClick={onBrowse ? () => onBrowse(start - 1) : undefined}><Text dimColor>‹ </Text></Box>}
    {runningB.slice(start, end).map((worker, index) => {
      const active = focused && start + index === selected;
      const name = truncate(nameFor(worker), Math.max(0, (end - start === 1 ? singleWidth : labelWidth(worker)) - displayWidth(marker(worker)+" ")));
      return <React.Fragment key={worker.process_id}>
        {index ? <Text>  </Text> : null}
        <Box flexShrink={0} onClick={selectionClick({
          onSelect:onBrowse ? () => {anchor.hold(start+index);onBrowse(start+index);} : undefined,
          onActivate:onOpen ? () => onOpen(worker.process_id) : undefined,
        })}>
          <SelectionText selected={active} variant="block"
            color={worker.status === "running" ? colors.success : colors.named.gray}>{marker(worker)}</SelectionText>
          {name ? <SelectionText selected={active} variant="block"> {name}</SelectionText> : null}
        </Box>
      </React.Fragment>;
    })}
    {right && <Box width={2} flexShrink={0} onClick={onBrowse ? () => onBrowse(end) : undefined}><Text dimColor> ›</Text></Box>}
  </Box>;
}
