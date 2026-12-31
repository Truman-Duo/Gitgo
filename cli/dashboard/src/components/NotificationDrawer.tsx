import React from "react";
import { Box } from "@anthropic/ink";
import { useListNavigation } from "../hooks/useListNavigation.js";
import { useContentViewport, useManagedInput } from "../input/runtime.js";
import { useCopy } from "../ui/PageFrame.js";
import { reconcileSelection, standardKey, type Copy } from "../ui/pageContract.js";
import { InlineNotice } from "./InlineNotice.js";
import { NavigableListRow } from "./NavigableListRow.js";
import { SelectionText } from "./Selection.js";

export type NotificationGroup = {
  id: string;
  label: Copy;
  count: number;
  onOpen: () => void;
};

/** The shared footer drawer lists groups. Each source owns its destination and status. */
export function NotificationDrawer({ groups, selection, onSelect, onDismiss }: {
  groups: readonly NotificationGroup[];
  selection: string;
  onSelect: (id: string) => void;
  onDismiss: () => void;
}) {
  const t = useCopy();
  const viewport = useContentViewport()!;
  const rows = groups.map(group => ({ id: group.id, enabled: true }));
  const selected = reconcileSelection(rows, selection) ?? "";
  const move = useListNavigation(rows, selected, onSelect, viewport);
  const open = (group: NotificationGroup) => {
    onSelect(group.id);
    group.onOpen();
  };

  useManagedInput((input, key) => {
    const action = standardKey(input, key);
    if (action === "back") onDismiss();
    else if (action === "activate") {
      const group = groups.find(group => group.id === selected);
      if (group) open(group);
    }
    else if (action === "up" || action === "down") move(action === "up" ? -1 : 1);
    else return false;
  });

  return <Box flexDirection="column">
    {groups.length ? groups.map(group =>
      <NavigableListRow key={group.id} selected={group.id === selected} onSelect={() => onSelect(group.id)}
        onActivate={group.onOpen}>
        <SelectionText wrap="truncate-end">{t(group.label)} ({group.count})</SelectionText>
      </NavigableListRow>
    ) : <InlineNotice notice={{ tone: "info", text: t({ en: "No notifications.", zh: "暂无通知。" }) }}/>}
  </Box>;
}
