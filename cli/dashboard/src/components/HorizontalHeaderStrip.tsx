import React from "react";
import { Box, Text } from "@anthropic/ink";
import { colors, displayWidth, truncate } from "../theme/index.js";
import {selectionClick, SelectionText, usePointerAnchor} from "./Selection.js";
import {geometry} from "../theme/tokens.js";

export type HeaderStripItem = { id: string; label: string };

export function clampHeaderIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index + delta));
}

export function fitHeaderWindow(items: HeaderStripItem[], selected: number, width: number) {
  if (items.length === 0) return { start: 0, end: 0, left: false, right: false, slotWidth: 5 };
  const active = Math.max(0, Math.min(items.length - 1, selected));
  // Every visible label and every overflow marker occupies one equal header
  // slot.  This preserves the established edge/inter-tab rhythm instead of
  // letting a five-character ellipsis collapse spacing at narrow widths.
  const slotWidth = Math.min(Math.max(1, width), Math.max(geometry.header.minimumSlot, ...items.map(item => displayWidth(item.label) + geometry.header.padding * 2)));
  const slots = Math.max(1, Math.floor(Math.max(1, width) / slotWidth));
  if (slots < 3 && items.length > slots) {
    // Keep the selected tab visible before spending scarce cells on markers.
    return {start: active, end: active + 1, left: slots > 1 && active > 0,
      right: slots > 1 && active === 0, slotWidth};
  }
  if (items.length <= slots) {
    return { start: 0, end: items.length, left: false, right: false, slotWidth };
  }
  let start = Math.max(0, active - Math.floor((slots - 1) / 2));
  let end = Math.min(items.length, start + slots);
  start = Math.max(0, end - slots);
  // Reserve a slot on each truncated side and recalculate around the selected
  // tab.  Navigation remains clamped; the header never forms a circular list.
  for (let pass = 0; pass < 3; pass += 1) {
    const left = start > 0;
    const right = end < items.length;
    const visibleSlots = Math.max(1, slots - Number(left) - Number(right));
    start = Math.max(0, Math.min(active - Math.floor(visibleSlots / 2), items.length - visibleSlots));
    end = Math.min(items.length, start + visibleSlots);
  }
  return { start, end, left: start > 0, right: end < items.length, slotWidth };
}

type Props = {
  items: HeaderStripItem[];
  selected: number;
  width: number;
  contentFocused?: boolean;
  /** Select a tab at the header. Entering its body is a separate input. */
  onSelect?: (index: number) => void;
  onActivate?: (index: number) => void;
};

/** One non-wrapping, width-aware header language for every dashboard page. */
export function HorizontalHeaderStrip({ items, selected, width, contentFocused = false, onSelect, onActivate }: Props) {
  const anchor = usePointerAnchor(selected,`${width}:${items.map(item=>item.label).join("\n")}`);
  const window = fitHeaderWindow(items, anchor.center, width);
  const visible = items.slice(window.start, window.end);
  const padding = " ".repeat(geometry.header.padding);
  const slot = (key: string, index: number, child: React.ReactNode) =>
    <Box key={key} flexGrow={1} flexBasis={window.slotWidth} justifyContent="center"
      onClick={selectionClick({
        onSelect: onSelect ? () => {
          if (index >= window.start && index < window.end) anchor.hold(index);
          onSelect(index);
        } : undefined,
        // Overflow markers only move the window, never enter an off-screen tab.
        onActivate: onActivate && index >= window.start && index < window.end ? () => onActivate(index) : undefined,
      })}>{child}</Box>;
  return <Box flexDirection="row" width="100%" height={1} minHeight={1} flexShrink={0} overflow="hidden">
    {window.left ? slot("overflow-left", window.start - 1, <Text dimColor>...</Text>) : null}
    {visible.map((item, offset) => {
      const index = window.start + offset;
      const active = index === selected;
      return slot(item.id, index,
        <SelectionText selected={active} focused={!contentFocused} variant="block"
          color={colors.tab.detail.fg} dimColor={!active}>
          {window.slotWidth < geometry.header.padding * 2 + 1 ? truncate(item.label, window.slotWidth)
            : padding + truncate(item.label, window.slotWidth - geometry.header.padding * 2) + padding}
        </SelectionText>);
    })}
    {window.right ? slot("overflow-right", window.end, <Text dimColor>...</Text>) : null}
  </Box>;
}
