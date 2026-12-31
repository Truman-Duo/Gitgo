import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
// Two command roots share the same tab shell, focus rules and persistence.
import React, { memo, useState, useCallback, useMemo } from "react";
import { Box, Text } from "@anthropic/ink";
import { useManagedInput as useInput, ScrollableInputLayer } from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import type { UseTextInputReturn } from "../hooks/useTextInput.js";
import type { FooterConfig } from "./CommandBar.js";
import { colors, usePanelSize, separator } from "../theme/index.js";
import { HorizontalHeaderStrip, clampHeaderIndex } from "./HorizontalHeaderStrip.js";
import { settingsTabs, PREFERENCE_TABS } from "./config/registry.js";
import type { ConfigTabId, ShellControls, TabReport } from "./config/types.js";
import { matchChord } from "../input/bindings.js";
import {useCopy} from "../ui/PageFrame.js";

type Props = {
  client: BackendClient;
  project: string;
  initialTab?: string;
  cmdInput: UseTextInputReturn;
  onFooter: (cfg: FooterConfig | null) => void;
  onBack: () => void;
  onStatusUpdate?: (text: string) => void;
  onRefresh?: () => void;
  initialSetting?: string;
  onSettingSaved?: (key: string) => Promise<string | void>;
};

export const ConfigPanel = memo(function ConfigPanel({
  client, project, initialTab, cmdInput, onFooter, onBack, onStatusUpdate, onRefresh, initialSetting, onSettingSaved,
}: Props) {
  const requestedTab = initialSetting === "terminal" ? "work" : initialTab === "general" ? "display" : initialTab;
  const t = useCopy();
  const [tab, setTab] = useState<ConfigTabId>((requestedTab as ConfigTabId) || "providers");
  const tabs = settingsTabs(tab);
  const preferences = tabs === PREFERENCE_TABS;
  const [tabReport, setTabReport] = useState<TabReport>({ sub: false, fullscreen: false });
  const [contentFocused, setContentFocused] = useState(Boolean(initialSetting));

  const [entry, setEntry] = useState(initialSetting);
  const goToTab = useCallback((id: ConfigTabId) => {
    setTabReport({ sub: false, fullscreen: false });
    setContentFocused(false);
    setTab(id);
    setEntry(undefined);
  }, []);
  const tabPrev = useCallback(() => {
    setTabReport({ sub: false, fullscreen: false });
    setContentFocused(false);
    setTab((t) => {
      const i = tabs.findIndex((x) => x.id === t);
      return tabs[clampHeaderIndex(i, -1, tabs.length)].id;
    });
  }, [tabs]);
  const tabNext = useCallback(() => {
    setTabReport({ sub: false, fullscreen: false });
    setContentFocused(false);
    setTab((t) => {
      const i = tabs.findIndex((x) => x.id === t);
      return tabs[clampHeaderIndex(i, 1, tabs.length)].id;
    });
  }, [tabs]);
  const report = useCallback((r: TabReport) => setTabReport(r), []);
  const leaveContent = useCallback(() => {
    setEntry(undefined);
    setContentFocused(false);
  }, []);
  const focusContent = useCallback(() => setContentFocused(true), []);

  const menuHelp=useLocalHelpCommand(preferences ? "preferences" : "config",onFooter,!contentFocused&&!tabReport.fullscreen);
  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if (contentFocused || tabReport.fullscreen) return false;
    if (matchChord("left", input, key)) { tabPrev(); return; }
    if (matchChord("right", input, key)) { tabNext(); return; }
    if (matchChord("enter", input, key)) { focusContent(); return; }
    if (matchChord("escape", input, key)) onBack();
  },{clipboard:false});

  const shell: ShellControls = useMemo(
    () => ({ back: onBack, goToTab, tabPrev, tabNext, leaveContent, focusContent: menuHelp.active ? undefined : focusContent }),
    [onBack, goToTab, tabPrev, tabNext, leaveContent, menuHelp.active, focusContent],
  );

  const active = tabs.find((t) => t.id === tab) ?? tabs[0];
  const Active = active.Component;

  const { w } = usePanelSize({ minWidth: 40, widthOffset: 4 });
  const content = <Active key={active.id}
    section={active.id === "providers" || active.id === "keybindings" ? undefined : active.id}
    client={client}
    project={project}
    cmdInput={cmdInput}
    onFooter={onFooter}
    onStatusUpdate={onStatusUpdate}
    onRefresh={onRefresh}
    report={report}
    shell={shell}
    contentFocused={contentFocused}
    initialSetting={entry}
    onSettingSaved={onSettingSaved}
  />;

  return (
    <Box flexDirection="column" paddingTop={1} paddingLeft={1} flexGrow={1} flexBasis={0} minHeight={0}>
      {!tabReport.fullscreen && (
        <Box flexDirection="column" flexShrink={0}>
          <HorizontalHeaderStrip
            items={tabs.map(item => ({id: item.id, label: t(item.label)}))}
            selected={Math.max(0, tabs.findIndex(item => item.id === tab))}
            width={w}
            contentFocused={contentFocused}
            onSelect={!tabReport.sub && !menuHelp.active ? index => goToTab(tabs[index]!.id) : undefined}
            onActivate={focusContent}
          />
          <Text color={colors.divider.color}>{separator(w)}</Text>
        </Box>
      )}
      <Box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
        {active.ownsViewport ? content : <ScrollableInputLayer>{content}</ScrollableInputLayer>}
      </Box>
    </Box>
  );
});
