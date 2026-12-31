import {useRuntimePointer} from "./runtimePointer.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {useCopy} from "../ui/PageFrame.js";
// src/components/GovernancePanel.tsx — /runtime governance: Quality/Patterns/Feed/Releases/Recent events
import React, { memo, useState, useEffect, useRef, useCallback } from "react";
import { Box, ScrollBox, Text, type ScrollBoxHandle } from "@anthropic/ink";
import { useManagedInput as useInput, useScrollInput } from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import {
  governanceQuality, governancePatterns, governanceFeed, governanceReleases, historyList,
} from "../backend/tools.js";
import { resolveInlineContextKey } from "../input/overlays/inlineContext.js";
import { colors, usePanelSize } from "../theme/index.js";
import {processNames} from "../daemon/agentLabels.js";
import {EventsTab} from "./EventsTab.js";
import type {ProcessInfo, ToolEvent} from "../hooks/useLoopData.js";
import { governanceSections } from "./governancePresentation.js";
import { matchChord } from "../input/bindings.js";
import { HorizontalHeaderStrip } from "./HorizontalHeaderStrip.js";

type Props = {
  client: BackendClient;
  project: string;
  cols: number;
  processes?: Record<string, ProcessInfo>;
  toolEvents?: ToolEvent[];
  initialTab?: number;
  onDismiss: () => void;
  interactive?: boolean;
};

const TABS = ["Quality", "Patterns", "Feed", "Releases", "Events"] as const;

export const GovernancePanel = memo(function GovernancePanel({
  client, project, processes, toolEvents = [], initialTab = 0, onDismiss, interactive = true,
}: Props) {
  const t=useCopy();
  const scrollRef = useRef<ScrollBoxHandle>(null);
  const generation = useRef(0);
  const [tab, setTab] = useState(initialTab);
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState("");
  const [feedLoadingOlder, setFeedLoadingOlder] = useState(false);
  const feedPaged = useRef(false);
  const feedHistory = useRef<any[]>([]);
  const selectTab = (next: number) => {
    if (next === tab) return;
    // Feed and history have different scopes. Never render a stale feed
    // response under the project history heading, even for one frame.
    setData(null); setErr(""); setTab(next);
  };

  useEffect(() => {
    let alive = true;
    generation.current++;
    setFeedLoadingOlder(false);
    scrollRef.current?.scrollTo(0);
    let busy = false;
    setData(null);
    setErr("");
    feedPaged.current = false;
    feedHistory.current = [];
    const loaders = [governanceQuality, governancePatterns, governanceFeed, governanceReleases, historyList];
    const fn = loaders[tab];
    const args = tab === 2 ? [client, project, 20, ""] : [client, project];
    const refresh = () => {
      if (busy || !alive) return;
      busy = true;
      (fn as any)(...args)
      .then((r: any) => {
        if (!alive) return;
        if (tab === 2 && feedPaged.current) return;
        if (r?.error) setErr(String(r.error));
        else if (TABS[tab] === "Events" && !Array.isArray(r?.entries) && !Array.isArray(r)) {
          setErr(t({en:"Project history is unavailable.",zh:"无法读取项目历史。"}));
        } else { setErr(""); setData(r); }
      })
      .catch((e: any) => { if (alive && !(tab === 2 && feedPaged.current)) setErr(String(e.message || e)); })
      .finally(() => { busy = false; });
    };
    refresh();
    // Project history is a snapshot on entry, as in the original reader.
    const timer = TABS[tab] === "Events" ? undefined : setInterval(refresh, 5000);
    return () => { alive = false; generation.current++; if (timer) clearInterval(timer); };
  }, [tab, client, project, t]);

  const loadOlderFeed = useCallback(() => {
    const cursor = String(data?.page?.next_cursor || "");
    if (tab !== 2 || !data?.page?.has_more || !cursor || feedLoadingOlder) return;
    feedPaged.current = true;
    setErr("");
    setFeedLoadingOlder(true);
    const requestGeneration = generation.current;
    governanceFeed(client, project, 20, cursor)
      .then((next: any) => {
        if (requestGeneration !== generation.current) return;
        if (next?.error) throw new Error(String(next.error));
        setErr("");
        feedHistory.current.push(data);
        scrollRef.current?.scrollTo(0);
        setData(next);
      })
      .catch((e: any) => {
        if (requestGeneration !== generation.current) return;
        feedPaged.current = feedHistory.current.length > 0;
        setErr(String(e?.message || e));
      })
      .finally(() => { if (requestGeneration === generation.current) setFeedLoadingOlder(false); });
  }, [client, project, tab, data, feedLoadingOlder]);

  const loadNewerFeed = useCallback(() => {
    if (tab !== 2 || feedLoadingOlder || feedHistory.current.length === 0) return;
    const previous = feedHistory.current.pop();
    feedPaged.current = feedHistory.current.length > 0;
    setErr("");
    setData(previous);
    scrollRef.current?.scrollTo(0);
  }, [tab, feedLoadingOlder]);

  const menuHelp=useLocalHelpCommand("governance",undefined,interactive);
  const pointer=useRuntimePointer(interactive,menuHelp.active);
  // Feed Page Up/Down navigate history pages. The wheel only moves the current page.
  useScrollInput(scrollRef,interactive && !menuHelp.active,{pageKeys:false});
  useInput((input: string, key: any) => {
    if(menuHelp.handle(input,key))return;
    if (matchChord("up", input, key)) { scrollRef.current?.scrollBy(-1); return; }
    if (matchChord("down", input, key)) { scrollRef.current?.scrollBy(1); return; }
    for (const a of resolveInlineContextKey(input, key)) {
      if (a.type === "dismiss") onDismiss();
      else if (a.type === "move") selectTab(Math.max(0, Math.min(TABS.length - 1, tab + a.delta)));
      else if (a.type === "page") {
        if (tab !== 2) scrollRef.current?.scrollBy(a.delta * 10);
        else if (a.delta > 0) loadOlderFeed();
        else loadNewerFeed();
      }
    }
  }, {isActive: interactive});

  const { w } = usePanelSize({ minWidth: 20, widthOffset: 4 });

  const recent = TABS[tab] === "Events";
  const sections = data && !recent ? governanceSections(tab, data, t, tab === 2 && processes ? processNames(processes, t) : undefined) : [];

  return (
    <Box flexDirection="column" paddingLeft={1} paddingRight={1} width={w} flexGrow={1} flexBasis={0} minHeight={0}>
      <Box flexDirection="column" flexShrink={0}>
        <HorizontalHeaderStrip
          items={TABS.map((label,index) => ({id: label, label:[t({en:"Quality",zh:"质量"}),t({en:"Patterns",zh:"模式"}),t({en:"Feed",zh:"动态"}),t({en:"Push history",zh:"推送记录"}),t({en:"Recent events",zh:"近期事件"})][index]!}))}
          selected={tab} width={Math.max(10, w - 2)} contentFocused={!interactive}
          onSelect={pointer?.(selectTab)}
        />
        <Text dimColor wrap="truncate-end">{project}</Text>
        {tab === 2 && data && !err ? <Text dimColor>
          {t({en:"Page ",zh:"页 "})}{feedHistory.current.length + 1} · {data.items?.length ?? 0} {t({en:data.items?.length === 1 ? "event" : "events",zh:"条事件"})}
          {feedLoadingOlder ? t({en:" · Loading…",zh:" · 正在读取…"}) : data.page?.has_more ? "" : t({en:" · End of history",zh:" · 已到历史末尾"})}
        </Text> : null}
      </Box>
      <ScrollBox ref={scrollRef} marginTop={1} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
        {err && recent ? <Text dimColor>{t({en:"Project history is unavailable. Reopen Recent events to retry.",zh:"无法读取项目历史，请重新进入近期事件重试。"})}</Text>
          : err ? <Text color={colors.danger}>{t({en:"Error: ",zh:"错误："})}{err}</Text>
          : !data ? <Text dimColor>{t({en:"Loading...",zh:"正在读取…"})}</Text>
          : recent ? <EventsTab events={Array.isArray(data)?data:data.entries||[]} toolEvents={toolEvents} width={w}/>
          : sections.length === 0 ? <Text dimColor>{tab === 2 ? t({en:"No governance activity recorded yet.",zh:"尚无治理活动记录。"}) : t({en:"No pushes recorded yet.",zh:"尚无推送记录。"})}</Text>
          : sections.map((section, index) => <Box key={index} flexDirection="column" marginBottom={1}>
              <Text bold>{section.title}</Text>
              {section.lines.length ? section.lines.map((line, i) => <Text key={i} wrap="wrap">{line}</Text>)
                : tab !== 2 ? <Text dimColor>{t({en:"No observations yet.",zh:"尚无观察记录。"})}</Text> : null}
            </Box>)}
      </ScrollBox>
    </Box>
  );
});
