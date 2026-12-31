import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Box, ScrollBox, Text, TerminalRaster, type ScrollBoxHandle} from "@anthropic/ink";
import {SelectionRow, SelectionText} from "./Selection.js";
import {publishHead} from "./publishPresentation.js";
import {useManagedInput as useInput,useScrollInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {useCopy} from "../ui/PageFrame.js";
import {useModuleHelp} from "./ModuleHelpBoundary.js";
import {usePanelSize} from "../theme/index.js";
import type {BackendClient} from "../backend/client.js";
import type {FooterConfig} from "./CommandBar.js";
import type {PublishLocalState} from "../state/publishLocalState.js";
import {layoutCommitGraph, drawCommitGraph, type GraphFrontier} from "./publishCommitGraph.js";
import {isCommandMode} from "../input/commandInput.js";
import {useCommandChoices} from "../hooks/useCommandChoices.js";
import type {Copy} from "../ui/pageContract.js";
import {useGraphicsCapability} from "../ui/terminalGraphics.js";
import {commitGraphSvg} from "./publishGraphSvg.js";
import {useSvgRaster} from "../ui/svgRaster.js";

type Commit = {oid: string; parents: string[]; subject: string; author: {name: string; email: string; timestamp: number}};
type History = {snapshot_id: string; head_oid: string; relation: string; commits: Commit[]; next_cursor: string | null};
type Difference = {text: string; truncated?: boolean; base_oid: string; head_oid: string};
type Position = {cursor: string; frontier: GraphFrontier; selected: string};
type Saved = Position & {stack: Position[]; diffParent?: number; top?: number};
const safe = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");

export type HistoryEntry = {oid: string; cursor: string; snapshotId?: string};
export function PublishHistoryPanel({client, project, itemId, head, entry, onFooter, onDismiss, localState}: {
  entry?: HistoryEntry;
  client: BackendClient; project: string; itemId: string; head: string; localState?: PublishLocalState;
  onFooter: (footer: FooterConfig | null) => void; onDismiss: () => void;
}) {
  const t = useCopy(), input = useTextInput(), {w, h} = usePanelSize({minWidth: 20, widthOffset: 4});
  const help=useModuleHelp();
  const key = "history/" + itemId + "/" + head;
  const [saved] = useState(() => entry ? undefined : localState?.get<Saved>(key));
  const [page, setPage] = useState<History | null>(null), [selected, setSelected] = useState(0);
  const [frontier, setFrontier] = useState<GraphFrontier>(saved?.frontier ?? []);
  const [diff, setDiff] = useState<Difference | null>(null), [diffParent, setDiffParent] = useState<number | undefined>(undefined);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const commandSuggestion = (name: string, description: Copy) => ({label: `/${name}`, description: t(description)});
  const commands = [
    commandSuggestion("help",{en:"Help",zh:"帮助"}),
    commandSuggestion("refresh", {en: "Reload Git history", zh: "刷新 Git 历史"}),
    ...(page?.next_cursor ? [commandSuggestion("more", {en: "Next history page", zh: "下一页历史"})] : []),
    ...Array.from({length: page?.commits[selected]?.parents.length ?? 0}, (_, index) => ({
      label: `/parent ${index + 1}`, description: t({en: "Compare with this parent", zh: "与此父提交比较"})})),
  ];
  const suggestions = input.value.startsWith("/") ? commands.filter(row => row.label.startsWith(input.value.trim()))
    .sort((a, b) => Number(b.label === input.value.trim()) - Number(a.label === input.value.trim())) : [];
  const activeSuggestion = Math.min(suggestionIdx, Math.max(0, suggestions.length - 1));
  useEffect(() => setSuggestionIdx(0), [input.value, selected, page]);
  const generation = useRef(0), scroll = useRef<ScrollBoxHandle>(null);
  useScrollInput(scroll,!!diff&&!input.value);
  const position = useRef<Position>({cursor: entry?.cursor ?? saved?.cursor ?? "", frontier: saved?.frontier ?? [], selected: entry?.oid ?? saved?.selected ?? ""});
  const pages = useRef<Position[]>(saved?.stack ?? []), restoring = useRef(true), top = useRef(saved?.top ?? 0);
  const graph = useMemo(() => layoutCommitGraph(page?.commits ?? [], frontier, page?.head_oid), [page, frontier]);
  const graphRows = Math.max(3, Math.min(12, h - 12, graph.lanes + 2));
  const terminalGraphics = useGraphicsCapability();
  const scene = useMemo(() => terminalGraphics.sixel ? commitGraphSvg(graph, selected, w, graphRows, terminalGraphics) : null,
    [graph, selected, w, graphRows, terminalGraphics]);
  const {image: graphic, error: graphicsError} = useSvgRaster(scene);
  const remember = () => {
    if (!page) return;
    position.current.selected = page.commits[selected]?.oid ?? "";
    localState?.set(key, {...position.current, stack: pages.current, diffParent, top: scroll.current?.getScrollTop() ?? top.current});
  };
  const read = async (next: Position, push = false, expected?: HistoryEntry) => {
    const current = ++generation.current; setBusy(true); setError("");
    try {
      const result = await client.callTool("publish.history", {project, item_id: itemId, head, limit: 50, cursor: next.cursor}) as History;
      if (current !== generation.current) return;
      if (result.relation !== "git_parent" || !Array.isArray(result.commits)) throw new Error("PUBLISH_RESPONSE_MISMATCH");
      if (expected && ((expected.snapshotId && result.snapshot_id !== expected.snapshotId) || !result.commits.some(row => row.oid === expected.oid))) {
        throw new Error("PUBLISH_SNAPSHOT_CHANGED");
      }
      if (push && page) { remember(); pages.current.push({...position.current}); }
      position.current = {...next}; setFrontier(next.frontier);
      setPage(result); setSelected(Math.max(0, result.commits.findIndex(row => row.oid === next.selected))); setDiff(null); setDiffParent(undefined);
    } catch (failure: any) {
      if (current !== generation.current) return;
      if (!expected && restoring.current && next.cursor) {
        pages.current = []; restoring.current = false; top.current = 0;
        await read({cursor: "", frontier: [], selected: next.selected});
      } else setError(String(failure?.code || failure?.message));
    } finally { if (current === generation.current) setBusy(false); }
  };
  const readDiff = async (parent = 0, restore = false) => {
    const commit = page?.commits[selected];
    if (!commit || parent < 0 || parent >= Math.max(1, commit.parents.length)) return;
    const current = ++generation.current; setBusy(true); setError("");
    try {
      const result = await client.callTool("publish.diff", {project, item_id: itemId, head, snapshot_id: page!.snapshot_id,
        base_oid: commit.parents[parent] ?? "", head_oid: commit.oid, limit_bytes: 262144}) as Difference;
      if (current !== generation.current) return;
      top.current = restore ? saved?.top ?? 0 : 0;
      setDiff(result); setDiffParent(parent);
    } catch (failure: any) { if (current === generation.current) setError(String(failure?.code || failure?.message)); }
    finally { if (current === generation.current) setBusy(false); }
  };
  useEffect(() => { void read(position.current, false, entry); return () => { generation.current++; }; }, [project, itemId, head]);
  useEffect(() => {
    if (!page || !restoring.current) return;
    restoring.current = false;
    if (saved?.diffParent !== undefined && page.commits[selected]?.oid === saved.selected) void readDiff(saved.diffParent, true);
  }, [page]);
  useLayoutEffect(() => { remember(); }, [page, selected, diffParent]);
  useLayoutEffect(() => {
    const handle = scroll.current;
    if (!handle || !diff) return;
    handle.scrollTo(top.current);
    const timer = setTimeout(() => {
      top.current = handle.getScrollTop();
      localState?.set(key, {...position.current, stack: pages.current, diffParent, top: top.current});
    }, 25);
    const unsubscribe = handle.subscribe(() => {
      top.current = Math.max(0, handle.getScrollTop() + handle.getPendingDelta());
      localState?.set(key, {...position.current, stack: pages.current, diffParent, top: top.current});
    });
    return () => { clearTimeout(timer); top.current = handle.getScrollTop(); unsubscribe(); };
  }, [diff]);
  const choices=useCommandChoices(input,suggestions,suggestionIdx,setSuggestionIdx,command=>{
    input.setValue("");
    if(command==="/help"){help?.open("publish.history");return;}
    if (busy) return;
    if (command === "/more" && page?.next_cursor) void read({cursor: page.next_cursor, frontier: graph.frontier, selected: ""}, true);
    else if (command === "/refresh") { pages.current = []; if (!page && entry) void read(position.current, false, entry); else void read({cursor: "", frontier: [], selected: page?.commits[selected]?.oid ?? ""}); }
    else if (/^\/parent [1-9]\d*$/.test(command)) void readDiff(Number(command.split(" ")[1]) - 1);
  });
  useEffect(() => {
    onFooter(input.value.startsWith("/") ? {kind: "command", cmdInput: input, suggestions, suggestionIdx: activeSuggestion,
      onSuggestionSelect: setSuggestionIdx, onSuggestionActivate: choices.activate, cmdResult: "",
      statusText: ""} : {hidden: true});
    return () => onFooter(null);
  }, [input, input.value, input.cursor, onFooter, t, w, page, selected, suggestionIdx]);
  useInput((text, key) => {
    if (input.value.startsWith("/")) {
      if (matchChord("escape", text, key)) input.setValue("");
      else choices.handle(text, key);
      return;
    }
    if (!key.paste&&isCommandMode("",text)) { input.setValue(text); return; }
    if (matchChord("escape", text, key)) {
      generation.current++; setBusy(false);
      if (diff) { setDiff(null); setDiffParent(undefined); }
      else if (pages.current.length) void read(pages.current.pop()!);
      else { remember(); onDismiss(); }
      return;
    }
    const delta = matchChord("up", text, key) || matchChord("left", text, key) ? -1 : matchChord("down", text, key) || matchChord("right", text, key) ? 1 : 0;
    if (diff) { if (delta) scroll.current?.scrollBy(delta); }
    else if (delta) setSelected(value => Math.max(0, Math.min((page?.commits.length ?? 1) - 1, value + delta)));
    if (matchChord("enter", text, key) && !busy && !diff) void readDiff();
  });
  const commit = page?.commits[selected];
  // Match the short history label on both sides of a comparison. Only the
  // caption is abbreviated. Snapshot lookups and the patch retain full IDs.
  const objects = [commit?.oid, ...(commit?.parents ?? []), diff?.base_oid, diff?.head_oid];
  const caption = (oid: string) => {
    let length = 12;
    while (length < oid.length && objects.some(other =>
      other && other !== oid && other.startsWith(oid.slice(0,length)))) length++;
    return oid.slice(0,length);
  };
  return <Box flexDirection="column" flexGrow={1} minHeight={0} paddingX={1}>
    <Box flexDirection="column" flexShrink={0}>
      <Text bold>{t({en: "Git branch / merge graph", zh: "Git 分支 / 合并图"})} · {publishHead(t,head)}</Text>
      {busy ? <Text>{t({en: "Reading fixed Git objects…", zh: "正在读取固定 Git 对象…"})}</Text> : null}
      {error==="PUBLISH_SNAPSHOT_CHANGED" && entry && !page ? <Text>{t({en:"The selected history changed. Return to the workspace and reselect a commit.",zh:"选定的历史记录已变化，请返回工作区重新选择提交。"})}</Text> : error ? <Text>{safe(error)} · {t({en: "/refresh to reload", zh: "/refresh 刷新"})}</Text> : null}
      {graphicsError ? <Text>{graphicsError} · {t({en: "Using the text compatibility view", zh: "已切换文字兼容视图"})}</Text> : null}
    </Box>
    {diff ? <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      <Text>{diff.base_oid ? caption(diff.base_oid) : t({en: "Empty tree", zh: "空树"})} → {caption(diff.head_oid)}</Text>
      <Text>{safe(diff.text)}</Text>
      {diff.truncated ? <Text>{t({en: "Diff reached its display limit.", zh: "差异已达到显示上限。"})}</Text> : null}
    </ScrollBox> : <Box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden">
      {graphic ? <TerminalRaster image={graphic} columns={w} rows={graphRows}/> : <>
        <Text dimColor>{t({en: "Text compatibility view: terminal graphics unavailable.", zh: "文字兼容视图：当前终端未确认图形能力。"})}</Text>
        {drawCommitGraph(graph, selected, w, Math.max(3, h - 12)).map((line, index) => <Text key={index} wrap="truncate-end">{line}</Text>)}
      </>}
      {commit ? <>
        <SelectionRow selected highlight={false} onSelect={!busy && !input.value ? () => setSelected(selected) : undefined}
          onActivate={() => void readDiff()}>
          <SelectionText wrap="truncate-end">{caption(commit.oid)} · {safe(commit.subject)}</SelectionText>
        </SelectionRow>
        <Text wrap="truncate-end">{safe(commit.author.name)} · {t({en: "Parents", zh: "父提交"})}: {commit.parents.map(caption).join(" + ") || t({en: "root", zh: "根提交"})}</Text>
      </> : null}
      {page?.next_cursor ? <Text>{t({en: "More history available", zh: "还有更早记录"})}</Text> : null}
    </Box>}
  </Box>;
}
