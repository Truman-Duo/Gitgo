import React from "react";
import { Box } from "@anthropic/ink";
import { SelectionText } from "./Selection.js";

/** A compact action in the status row. The surrounding scene owns keyboard focus. */
export function StatusBarNotice({ label, selected, onOpen }: {
  label: string; selected: boolean; onOpen?: () => void;
}) {
  return <Box height={1} flexShrink={0} overflow="hidden" onClick={onOpen} clickMode={onOpen?"action":undefined}>
    <SelectionText selected={selected} variant="block" dimColor>{label}</SelectionText>
  </Box>;
}
