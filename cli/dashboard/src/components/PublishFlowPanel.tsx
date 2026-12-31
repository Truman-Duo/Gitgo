import {REASONS,publishMethod,publishRole,publishState,publishStep,sourceLabel} from "./publishPresentation.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Box, ScrollBox, Text, TerminalRaster, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import type {PublishItem} from "../backend/publish.js";
import type {FooterConfig} from "./CommandBar.js";
import type {PublishLocalState} from "../state/publishLocalState.js";
import {useManagedInput as useInput,useScrollInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {colors, truncate, usePanelSize} from "../theme/index.js";
import {useCopy} from "../ui/PageFrame.js";
import {useGraphicsCapability} from "../ui/terminalGraphics.js";
import {roleGraphSvg} from "./publishGraphSvg.js";
import {useSvgRaster} from "../ui/svgRaster.js";
import {publishCommands, publishSuggestions} from "./publishCommands.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {isCommandMode} from "../input/commandInput.js";
import {useCommandChoices} from "../hooks/useCommandChoices.js";

const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
/** Business-role relationships only. Git parent edges belong to PublishHistoryPanel. */
export function publishRoleFlow(item: PublishItem) {
  const targetRole = item.plan?.destination === "formal" ? "formal" : item.plan ? "workspace" : null;
  const sources = item.plan?.contributions?.length ? item.plan.contributions : item.candidate ? [item.candidate] : [];
  return {targetRole, edges: targetRole ? sources.map(source => ({from: source.role, to: targetRole,
    sourceRef: source.source_ref, oid: source.oid, targetRef: item.plan!.target_ref})) : []};
}

export function PublishFlowPanel({item, onFooter, onDismiss, onOpenNode, onCommand, localState}: {
  item: PublishItem; onFooter: (footer: FooterConfig | null) => void; onDismiss: () => void;
  onOpenNode: (index: number) => void; localState: PublishLocalState;
  onCommand: (command: string) => void;
}) {
  const t = useCopy(), {w, h} = usePanelSize({minWidth: 20, widthOffset: 4});
  const commands = publishCommands({item}).filter(row => !["help", "flow", "settings", "refresh", "more", "prepare", "formal", "combine", "account", "share", "share-refresh", "send", "platform-reconcile"].includes(row.name));
  for (const draft of item.collaboration?.drafts ?? []) {
    if (draft.state === "draft" && item.allowed_actions.includes("collaborate_send")) commands.push({name: `send ${draft.id}`, title: {en: `Send draft ${draft.id}`, zh: `发送草稿 ${draft.id}`}});
    if (["sending", "unknown"].includes(draft.state) && item.allowed_actions.includes("collaborate_reconcile")) commands.push({name: `platform-reconcile ${draft.id}`, title: {en: `Reconcile draft ${draft.id}`, zh: `核对草稿 ${draft.id}`}});
  }
  const runSteps = item.plan?.destination === "formal" ? "verify execute" : "adopt";
  const rows = [...item.nodes.map(node => ({id: node.id, node})), ...commands.map(command => ({id: "action:" + command.name, command}))];
  const [selected, setSelected] = useState(() => Math.max(0, rows.findIndex(node =>
    node.id === localState.get<string>(`flow/${item.id}`))));
  const index = Math.min(selected, Math.max(0, rows.length - 1));
  const input = useTextInput(), [suggestionIdx, setSuggestionIdx] = useState(0);
  const suggestions = publishSuggestions({item}, input.value, t);
  const activeSuggestion = Math.min(suggestionIdx, Math.max(0, suggestions.length - 1));
  const flow = publishRoleFlow(item);
  const graphRows = h < 28 ? 3 : h < 40 ? 5 : 7;
  const terminalGraphics = useGraphicsCapability();
  const scene = useMemo(() => terminalGraphics.sixel ? roleGraphSvg(flow.edges, w, graphRows, terminalGraphics) : null,
    [item.id, item.revision, w, graphRows, terminalGraphics]);
  const {image: graphic, error: graphicsError} = useSvgRaster(scene);
  const scroll = useRef<ScrollBoxHandle>(null), selectedRow = useRef<DOMElement>(null);
  useLayoutEffect(() => {
    if (selectedRow.current) scroll.current?.scrollIntoView(selectedRow.current);
  }, [index, w, h, !!graphic]);
  const choices=useCommandChoices(input,suggestions,suggestionIdx,setSuggestionIdx,command=>{
    input.setValue("");onCommand(command);
  });
  useEffect(() => {onFooter(input.value.startsWith("/") ? {kind: "command", cmdInput: input, suggestions, suggestionIdx: activeSuggestion,
    onSuggestionSelect: setSuggestionIdx, onSuggestionActivate: choices.activate, cmdResult: "",
    statusText: ""} : {hidden: true});
    return () => onFooter(null);}, [onFooter, input, input.value, input.cursor, suggestionIdx, item]);
  useEffect(() => setSuggestionIdx(0), [input.value, item.revision]);
  useEffect(() => { localState.set(`flow/${item.id}`, rows[index]?.id); }, [item.id, index, localState]);
  const openRow = (at:number) => {
    const row = rows[at];
    if (!row) return;
    if ("node" in row) onOpenNode(at);
    else onCommand(row.command.name === "run" ? "/run " + runSteps : "/" + row.command.name);
  };
  useScrollInput(scroll,!input.value);
  useInput((text, key) => {
    if (input.value.startsWith("/")) {
      if (matchChord("escape", text, key)) {input.setValue(""); return;}
      choices.handle(text,key);
      return;
    }
    if (!key.paste&&isCommandMode("",text)) {input.setValue(text); return;}
    if (matchChord("escape", text, key)) onDismiss();
    const delta = matchChord("up", text, key) ? -1 : matchChord("down", text, key) ? 1 : 0;
    if (delta) setSelected(value => Math.max(0, Math.min(rows.length - 1, value + delta)));
    if (matchChord("home", text, key)) setSelected(0);
    if (matchChord("end", text, key)) setSelected(rows.length - 1);
    if (matchChord("enter", text, key)) openRow(index);
  });
  return <Box flexDirection="column" flexGrow={1} minHeight={0} paddingX={1}>
    <Box flexDirection="column" flexShrink={0}>
    <Text bold>{t(graphic ? {en: "Role flow", zh: "三角色流转"} : {en: "Role flow · compatibility view", zh: "三角色流转 · 兼容视图"})}</Text>
    <Text wrap="truncate-end">{clean(item.title)} · {publishState(t,item.status)}</Text>
    {graphicsError ? <Text>{graphicsError}</Text> : null}
    {graphic ? <><TerminalRaster image={graphic} columns={w} rows={graphRows}/>
      <Box><Box width="33%" justifyContent="center"><Text>{t({en: "Workspace", zh: "工作区"})}</Text></Box><Box width="34%" justifyContent="center"><Text>{t({en: "Trial", zh: "试验"})}</Text></Box><Box width="33%" justifyContent="center"><Text>{t({en: "Formal", zh: "正式"})}</Text></Box></Box>
    </> : null}
    <Text dimColor wrap="truncate-end">{t({en: "Saved plan", zh: "已保存计划"})} · {publishMethod(t,item.plan?.method ?? "—")}</Text>
    {flow.edges[0] ? <Text wrap="truncate-end">{publishRole(t,flow.edges[0].from)} · {truncate(sourceLabel(flow.edges[0].sourceRef,flow.edges[0].oid), Math.max(12, Math.floor(w / 2)-4))} → {publishRole(t,flow.edges[0].to)} · {clean(flow.edges[0].targetRef)}{flow.edges.length > 1 ? ` (+${flow.edges.length - 1})` : ""}</Text>
      : <Text wrap="truncate-end">{t({en: "No bound role transition. Prepare a candidate first.", zh: "尚未绑定角色流转，请先准备候选。"})}</Text>}
    </Box>
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      {rows.map((row, rowIndex) => <SelectionRow key={row.id} flexShrink={0} ref={rowIndex === index ? selectedRow : undefined}
         selected={rowIndex===index} onSelect={!input.value ? ()=>setSelected(rowIndex) : undefined}
         onActivate={()=>openRow(rowIndex)}><SelectionText wrap="truncate-end">
        {"node" in row ? `${publishStep(t,row.node.id)} · ${publishState(t,row.node.status)}${item.current_node === row.node.id ? " ◀" : ""}`
          : row.command.name === "run" ? t(item.plan?.destination === "formal" ? {en: "Start: verify → execute", zh: "开始处理：检查 → 执行计划"}
            : {en: "Start: adopt for rework", zh: "开始处理：接手继续完善"}) : t(row.command.title)}
      </SelectionText></SelectionRow>)}
      {flow.edges.slice(1).map((edge, edgeIndex) => <Text key={edgeIndex} wrap="truncate-end">{publishRole(t,edge.from)} · {sourceLabel(edge.sourceRef,edge.oid)} → {publishRole(t,edge.to)} · {clean(edge.targetRef)}</Text>)}
      <Text wrap="truncate-end">{t({en: "Owner", zh: "负责人"})}: {clean(item.owner ?? "—")}</Text>
      {item.rework ? <Text>{t({en: "Remaining work", zh: "剩余工作"})}: {clean(item.rework)}</Text> : null}
    </ScrollBox>
    {item.nodes[index] ? <Box flexShrink={0}><Text dimColor wrap="truncate-end">{t(REASONS[item.nodes[index]!.reason] ?? {en:"Open to inspect this step.",zh:"打开查看此步骤的依据。"})}</Text></Box> : null}
  </Box>;
}
