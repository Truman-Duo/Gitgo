import React, {useLayoutEffect, useMemo, useRef} from "react";
import {Box, useTerminalSize, type DOMElement} from "@anthropic/ink";
import {useContentViewport} from "../input/runtime.js";
import {colors, displayWidth, truncate} from "../theme/index.js";
import {useSharedClock} from "../hooks/useSharedClock.js";
import {FieldLabel} from "./FieldLabel.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import {geometry} from "../theme/tokens.js";

export function fieldLabelWidth(labels: string[], maximum = Infinity, suffix = ": ") {
  return Math.max(1, Math.min(maximum, Math.max(0, ...labels.map(label => displayWidth(label + suffix))) + geometry.field.gap));
}

/** No leading marker. Widths are terminal cells, shared by every field in a group. */
export function FormFieldRow({label, selected, editing = false, disabled = false, muted = false, labelWidth, suffix = ": ", highlight = true, enumField = false, onSelect, onActivate, children}: {
  label: string; selected: boolean; editing?: boolean; disabled?: boolean; muted?: boolean; labelWidth?: number; suffix?: string; highlight?: boolean; enumField?: boolean;
  onSelect?: () => void; onActivate?: () => void; children: React.ReactNode;
}) {
  const viewport=useContentViewport(), row=useRef<DOMElement>(null), {columns, rows}=useTerminalSize();
  useLayoutEffect(()=>{if(selected && row.current) viewport?.current?.scrollIntoView(row.current);},[selected,editing,labelWidth,columns,rows,viewport]);
  const gap = labelWidth === undefined ? geometry.field.gap : Math.min(geometry.field.gap, Math.max(0, labelWidth - 1));
  return <SelectionRow ref={row} selected={selected} disabled={disabled} muted={muted} highlight={highlight} flexShrink={0} onSelect={onSelect} onActivate={onActivate}>
    {label ? <Box width={labelWidth === undefined ? undefined : Math.max(1, labelWidth - gap)} flexShrink={0}><FieldLabel label={label} suffix={suffix} selected={selected} editing={selected && editing && !disabled && !enumField}/></Box> : null}
    {label ? <Box width={gap} flexShrink={0}/> : null}
    <Box flexGrow={1} minWidth={0}>{children}</Box>
  </SelectionRow>;
}

/** A controlled, single-value enum. The owner supplies its draft and handles confirmation. */
export function EnumValue({value, editing, compact = false, maxWidth, onStep, onFocus}: {
  value: string; editing: boolean; compact?: boolean; maxWidth?: number;
  onStep?: (direction: -1 | 1) => void; onFocus?: () => void;
}) {
  const clock = useSharedClock(colors.form.blinkMs, editing);
  const started = useMemo(() => Date.now(), [editing, value]);
  const brackets = editing || compact;
  const candidate = maxWidth === undefined ? value : truncate(value, Math.max(1, maxWidth - (brackets ? 2 : 0)));
  const visible = !editing || Math.floor(Math.max(0, clock - started) / colors.form.blinkMs) % 2 === 0;
  const shown = visible ? candidate : " ".repeat(displayWidth(candidate));
  if (!brackets) return <SelectionText wrap="truncate-end">{candidate}</SelectionText>;
  const step = (direction: -1 | 1) => {onFocus?.(); onStep?.(direction);};
  return <Box minWidth={0} overflow="hidden" flexShrink={0}>
    <Box flexShrink={0} onClick={onStep ? () => step(-1) : undefined} clickMode={onStep?"action":undefined}><SelectionText>{"<"}</SelectionText></Box>
    <Box minWidth={0} onClick={onFocus}><SelectionText wrap="truncate-end">{shown}</SelectionText></Box>
    <Box flexShrink={0} onClick={onStep ? () => step(1) : undefined} clickMode={onStep?"action":undefined}><SelectionText>{">"}</SelectionText></Box>
  </Box>;
}
