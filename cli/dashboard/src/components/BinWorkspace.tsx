import React, {memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {useModuleHelp} from "./ModuleHelpBoundary.js";
import {Box, ScrollBox, Text, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {archiveProject, configGet, configSet} from "../backend/tools.js";
import type {UseTextInputReturn} from "../hooks/useTextInput.js";
import {isCommandMode} from "../input/commandInput.js";
import {useCommandChoices} from "../hooks/useCommandChoices.js";
import {chordLabel, matchChord} from "../input/bindings.js";
import {useManagedInput as useInput, useScrollInput} from "../input/runtime.js";
import {colors, separator, usePanelSize} from "../theme/index.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import {EnumValue, FormFieldRow, fieldLabelWidth} from "./FormFieldRow.js";
import {label as stateLabel} from "../ui/runtimeLabels.js";
import {useCopy} from "../ui/PageFrame.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {cycleChoiceIndex} from "../input/choice.js";
import type {FooterConfig, Suggestion} from "./CommandBar.js";
import {PageActions} from "../ui/PageActions.js";
import {clampHeaderIndex, HorizontalHeaderStrip} from "./HorizontalHeaderStrip.js";

type TabId = "targets" | "plans" | "delay";
type Target = {
  scope: "project" | "process";
  project: string;
  process_id?: string;
  display_name?: string;
  status?: string;
};
type Confirmation = {planId: string; message: string};

const TABS = [
  {id: "targets", label: {en:"Projects and Subprocesses",zh:"项目与子进程"}},
  {id: "plans", label: {en:"Deletion Plans",zh:"删除计划"}},
  {id: "delay", label: {en:"Retention and Delays",zh:"保留与延迟"}},
] as const;
const DELAYS = [0, 5, 10, 15, 60, 1440, 4320];
const DELAY_ROWS = [
  {field: "project", key: "delete_delay_minutes", label: {en:"Project deletion",zh:"项目删除"}},
  {field: "process", key: "process_delete_delay_minutes", label: {en:"Subprocess deletion",zh:"子进程删除"}},
  {field: "missing", key: "unavailable_project_archive_delay_minutes", label: {en:"Missing workspace archive",zh:"工作区缺失后归档"}},
] as const;

// Only translate known receipts verbatim. An unfamiliar warning must stay visible.
function deletionEffect(effect:string,t:ReturnType<typeof useCopy>) {
  switch(effect){
    case "Remove project runtime/governance and unregister; keep workspace files.":
      return t({en:effect,zh:"删除项目运行和治理记录，取消项目登记。保留工作区文件。"});
    case "Remove project runtime/governance and unregister; remove workspace files.":
      return t({en:effect,zh:"删除项目运行和治理记录，取消项目登记。工作区文件也将删除。"});
    case "Remove this B session and all its execution records; preserve A, other B and shared-workspace files. A's historical evidence and numeric usage remain; unreferenced blobs use bounded GC.":
      return t({en:effect,zh:"删除此子进程会话及全部执行记录。保留主进程、其他子进程、共享工作区文件，以及主进程的历史证据和用量统计。未引用的数据将分批回收。"});
    default: return effect;
  }
}

type Props = {
  initialTab?: "delay";
  client: BackendClient;
  cmdInput: UseTextInputReturn;
  onFooter: (config: FooterConfig | null) => void;
  onDismiss: () => void;
  onRefresh?: () => void;
};

export const BinWorkspace = memo(function BinWorkspace({
  client, cmdInput, onFooter, onDismiss, onRefresh, initialTab,
}: Props) {
  const t=useCopy();
  const {w, h} = usePanelSize({minWidth: 40, widthOffset: 4, headerRows: 6, footerRows: 2});
  const [tab, setTab] = useState<TabId>(initialTab ?? "targets");
  const [index, setIndex] = useState(0);
  const [suggestion, setSuggestion] = useState(0);
  const [data, setData] = useState<any>({projects: [], processes: []});
  const [plans, setPlans] = useState<any[]>([]);
  const feedback = useFeedback({kind:"page",id:`bin:${tab}`});
  const status=feedback.text, setStatus=feedback.show;
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [confirmNo, setConfirmNo] = useState(true);
  const [delays, setDelays] = useState({project: 10, process: 10, missing: 60});
  const [delayRow, setDelayRow] = useState(0);
  const [editing, setEditing] = useState(false);
  const [delayDraft, setDelayDraft] = useState(10);
  const [delaySaving, setDelaySaving] = useState(false);
  const help=useModuleHelp(),menuHelp=useLocalHelpCommand("bin",onFooter,tab==="delay"&&!editing&&!confirmation);
  const choosingCommand = menuHelp.active || cmdInput.value.startsWith("/");
  const scroll=useRef<ScrollBoxHandle>(null),selectedRow=useRef<DOMElement>(null);
  useScrollInput(scroll);
  useLayoutEffect(()=>{if(selectedRow.current)scroll.current?.scrollIntoView(selectedRow.current);},[index,delayRow,tab,w,h,data,plans,choosingCommand,confirmation]);

  const refresh = useCallback(async () => {
    const [targets, items] = await Promise.all([
      client.callTool("bin.targets", {}),
      client.callTool("deletion.list"),
    ]);
    setData(targets || {});
    setPlans(Array.isArray(items) ? items : []);
  }, [client]);

  useEffect(() => {
    void refresh().catch(error => setStatus(String(error?.message || error)));
    void configGet(client).then((value: any) => setDelays({
      project: Number(value?.safety?.delete_delay_minutes ?? 10),
      process: Number(value?.safety?.process_delete_delay_minutes ?? 10),
      missing: Number(value?.safety?.unavailable_project_archive_delay_minutes ?? 60),
    })).catch(error => setStatus(String(error?.message || error)));
  }, [client, refresh]);

  const targets = useMemo<Target[]>(() => [
    ...(data.projects || []).map((item: any) => ({
      scope: "project" as const, project: item.name, ...item,
    })),
    ...(data.processes || []).map((item: any) => ({
      scope: "process" as const, project: item.project, ...item,
    })),
  ], [data]);
  const rows: any[] = tab === "targets" ? targets : tab === "plans" ? plans : [];
  const commands = tab === "targets"
    ? ["/help", "/restore", "/soft-delete", "/hard-delete"]
    : tab === "plans" ? ["/help", "/cancel", "/retry"] : [];
  const suggestions = useMemo<Suggestion[]>(() => cmdInput.value.startsWith("/")
    ? commands.filter(command => command.slice(1).startsWith(cmdInput.value.slice(1).toLowerCase()))
      .map(label => ({label, description: "", inputMode: "execute"}))
    : [], [cmdInput.value, commands.join("|")]);

  useEffect(() => {
    setIndex(value => Math.max(0, Math.min(value, Math.max(0, rows.length - 1))));
  }, [rows.length]);
  const beginDelay = (index:number) => {
    setDelayRow(index);
    setDelayDraft(delays[DELAY_ROWS[index]!.field]);
    setEditing(true);
  };
  const stepDelay = (delta:-1|1) => setDelayDraft(current => {
    const position = Math.max(0, DELAYS.findIndex(value => value >= current));
    return DELAYS[cycleChoiceIndex(position, delta, DELAYS.length)]!;
  });
  const selectTab = (index: number) => {
    setTab(TABS[index]!.id);
    setIndex(0);
  };
  const tabIndex = TABS.findIndex(item => item.id === tab);
  const moveTab = (delta: number) => selectTab(clampHeaderIndex(tabIndex, delta, TABS.length));

  const prepare = useCallback(async (mode: "soft" | "hard") => {
    const target = targets[index];
    if (!target) { setStatus(t({en:"Nothing selected",zh:"尚未选择任何项目"})); return; }
    const args: any = {project: target.project, scope: target.scope, mode};
    if (target.scope === "process") args.process_id = target.process_id;
    const plan: any = await client.callTool("deletion.preview", args);
    const manifest = plan.manifest;
    const label = target.scope === "project" ? target.project : (target.display_name && target.display_name!==target.process_id ? target.display_name : t({en:"Subprocess",zh:"子进程"})) + " (" + target.project + ")";
    const effect = deletionEffect(String(manifest.effect || ""),t);
    const cascade = target.scope === "project" && manifest.b_process_count
      ? t({en:`\nIncludes ${manifest.b_process_count} subprocess(es); ${manifest.unfinished_b_process_count || 0} unfinished.`,zh:`\n包含 ${manifest.b_process_count} 个子进程，其中 ${manifest.unfinished_b_process_count || 0} 个尚未完成。`})
      : "";
    setConfirmation({
      planId: plan.plan_id,
      message: t({en:`${mode.toUpperCase()} delete ${label}${cascade}\n${effect}\nDelay: ${manifest.delay_minutes} min; worktrees: ${manifest.worktrees.length}`,zh:`${mode === "soft" ? "软" : "永久"}删除 ${label}${cascade}\n${effect}\n延迟 ${manifest.delay_minutes} 分钟；工作树 ${manifest.worktrees.length} 个`}),
    });
    setConfirmNo(true);
  }, [client, index, targets, t, setStatus]);

  const runCommand = useCallback(async (raw: string) => {
    const command = raw.replace(/^[:/]\s*/, "").trim();
    if(command==="help"){cmdInput.setValue("");help?.open("bin");return;}
    setStatus("");
    try {
      // A typed command bypasses the candidate list. Never apply it to a row in a different tab.
      if (!commands.includes("/"+command)) throw new Error(t({en:"Unknown command: ",zh:"未知命令："}) + command);
      const selected = rows[index];
      if (command === "restore") {
        if (selected?.scope === "project") await archiveProject(client, selected.project);
        else if (selected?.scope === "process") await client.callTool("process.archive", {
          project: selected.project, process_id: selected.process_id, archived: false,
        });
        else throw new Error(t({en:"Select an archived item",zh:"请选择已归档的项目"}));
      } else if (command === "soft-delete" || command === "hard-delete") {
        await prepare(command.startsWith("soft") ? "soft" : "hard");
      } else if (command === "cancel" && selected) {
        await client.callTool("deletion.cancel", {plan_id: selected.plan_id});
      } else if (command === "retry" && selected) {
        await client.callTool("deletion.retry", {plan_id: selected.plan_id});
      } else throw new Error(t({en:"Unknown command: ",zh:"未知命令："}) + command);
      if (!command.endsWith("delete")) { await refresh(); onRefresh?.(); }
    } catch (error: any) { setStatus(String(error?.message || error)); }
    cmdInput.setValue("");
  }, [client, cmdInput, index, onRefresh, prepare, refresh, rows, tab, t, setStatus]);

  const choices=useCommandChoices(cmdInput,suggestions,suggestion,setSuggestion,runCommand,tab!=="delay" && !confirmation);
  useEffect(() => {
    if(menuHelp.active)return;
    if (tab === "delay" || confirmation || !cmdInput.value.startsWith("/")) onFooter({hidden: true});
    else onFooter({
      kind: "command", cmdInput,
      statusText: "",
      suggestions, suggestionIdx: choices.index, onSuggestionSelect: setSuggestion, onSuggestionActivate: choices.activate, cmdResult: "",
    });
    return () => onFooter(null);
  }, [cmdInput, cmdInput.value, cmdInput.cursor, onFooter, status, suggestion, suggestions, tab, confirmation, t,menuHelp.active]);

  const decide=(index:number)=>{
    if(!confirmation)return;
    if(index===1){setConfirmation(null);return;}
    const planId = confirmation.planId;
    setConfirmation(null);
    setStatus(t({en:"Scheduling deletion…",zh:"正在安排删除…"}), {retention:{kind:"until-resolved",reason:"operation-pending"}});
    void client.callTool("deletion.confirm", {plan_id: planId}).then(async (plan: any) => {
      const result = plan.not_before * 1000 <= Date.now()
        ? await client.callTool("deletion.run", {plan_id: planId}, 120) : plan;
      setStatus(result.state === "completed" ? t({en:"Deletion completed",zh:"删除完成"})
        : t({en:`Deletion ${stateLabel(result.state,t)}${result.error ? ": " + result.error : ""}`,zh:`删除状态：${stateLabel(result.state,t)}${result.error ? "：" + result.error : ""}`}));
      await refresh();
      onRefresh?.();
    }).catch(error => setStatus(String(error?.message || error)));
  };
  useInput((input: string, key: any) => {
    if(menuHelp.handle(input,key))return;
    if (confirmation) {
      if (matchChord("escape", input, key)) setConfirmation(null);
      else if (matchChord("left", input, key) || matchChord("right", input, key)) {
        setConfirmNo(value => !value);
      } else if (matchChord("enter", input, key)) decide(confirmNo ? 1 : 0);
      return;
    }
    if (tab !== "delay" && isCommandMode(cmdInput.value, input)) {
      if (matchChord("escape", input, key)) {
        cmdInput.setValue(""); setSuggestion(0); return;
      }
      choices.handle(input,key);
      return;
    }
    if (matchChord("escape", input, key)) {
      if (editing) setEditing(false); else onDismiss();
      return;
    }
    if (tab === "delay") {
      if (matchChord("up", input, key) && !editing) setDelayRow(value => Math.max(0, value - 1));
      else if (matchChord("down", input, key) && !editing) setDelayRow(value => Math.min(DELAY_ROWS.length - 1, value + 1));
      else if (matchChord("enter", input, key)) {
        if (delaySaving) return;
        if (!editing) beginDelay(delayRow);
        else {
          const name = DELAY_ROWS[delayRow]!.key;
          const field = DELAY_ROWS[delayRow]!.field;
          const value = delayDraft;
          setDelaySaving(true);
          void configSet(client, "safety." + name, value)
            .then(() => { setDelays(current => ({...current, [field]: value})); setStatus(t({en:"Delay saved",zh:"延迟已保存"})); })
            .catch(error => setStatus(String(error?.message || error)))
            .finally(() => setDelaySaving(false));
          setEditing(false);
        }
      } else if (editing && (matchChord("left", input, key) || matchChord("right", input, key))) {
        stepDelay(matchChord("left", input, key) ? -1 : 1);
      } else if (!editing && (matchChord("left", input, key) || matchChord("right", input, key))) {
        moveTab(matchChord("left", input, key) ? -1 : 1);
      }
      return;
    }
    if (matchChord("left", input, key) || matchChord("right", input, key)) {
      moveTab(matchChord("left", input, key) ? -1 : 1);
    } else if (matchChord("up", input, key)) setIndex(value => Math.max(0, value - 1));
    else if (matchChord("down", input, key)) setIndex(value => Math.min(Math.max(0, rows.length - 1), value + 1));
  });

  if (confirmation) return <Box flexDirection="column">
    <Text bold>{t({en:"Confirm deletion",zh:"确认删除"})}</Text>
    <Text>{confirmation.message}</Text>
    <Box marginTop={1}>
      <PageActions items={[{id:0,enabled:true,label:{en:"Delete",zh:"删除"}},{id:1,enabled:true,label:{en:"Cancel",zh:"取消"}}]}
        selected={confirmNo?1:0} focused onSelect={index=>setConfirmNo(index===1)} onActivate={decide}/>
    </Box>

  </Box>;

  const labelWidth=fieldLabelWidth(DELAY_ROWS.map(item=>t(item.label)), Math.max(1,w-12), "");
  return <Box flexDirection="column" paddingLeft={1} paddingRight={1} flexGrow={1}>
    <HorizontalHeaderStrip items={TABS.map(item=>({id:item.id,label:t(item.label)}))} selected={tabIndex} width={w}
      onSelect={!editing && !delaySaving && !choosingCommand ? selectTab : undefined}/>
    <Text color={colors.divider.color}>{separator(w)}</Text>
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} minHeight={0} paddingTop={1}>
      {tab === "delay" ? <>{DELAY_ROWS.map((item, rowIndex) =>
        <Box key={item.key} ref={rowIndex === delayRow ? selectedRow : undefined} flexShrink={0}><FormFieldRow label={t(item.label)} selected={rowIndex === delayRow} editing={editing && rowIndex === delayRow}
          labelWidth={labelWidth} suffix="" highlight={false} enumField onSelect={!editing && !delaySaving && !choosingCommand ? () => setDelayRow(rowIndex) : undefined}
          onActivate={() => beginDelay(rowIndex)}>
          <EnumValue value={`${editing && rowIndex === delayRow ? delayDraft : delays[item.field]} ${t({en:"min",zh:"分钟"})}`}
            editing={editing && rowIndex === delayRow} onStep={editing && rowIndex===delayRow ? stepDelay : undefined}/>
        </FormFieldRow></Box>)}<Text dimColor>{t({en:"Missing workspaces: from first failed entry; 0 disables archiving. No files are deleted.",zh:"从首次打开工作区失败起计时；0 表示不归档。不会删除文件。"})}</Text></> : rows.length === 0 ? <Text dimColor>{tab==="plans" ? t({en:"No deletion plans.",zh:"暂无删除计划。"}) : t({en:"Nothing archived here.",zh:"此处暂无归档记录。"})}</Text>
        : rows.map((item: any, absolute: number) => {
          const label = tab === "targets"
            ? item.scope === "project" ? t({en:`Project   ${item.project}`,zh:`项目   ${item.project}`}) : t({en:`Subprocess   ${item.display_name && item.display_name!==item.process_id ? item.display_name : "—"} (${item.project})`,zh:`子进程   ${item.display_name && item.display_name!==item.process_id ? item.display_name : "—"} (${item.project})`})
            : `${item.manifest?.project || "?"} / ${item.manifest?.scope==="project" ? t({en:"Project",zh:"项目"}) : item.manifest?.scope==="process" ? t({en:"Subprocess",zh:"子进程"}) : item.manifest?.scope || "?"}   ${stateLabel(item.state,t)}${item.error ? "   " + item.error : ""}`;
          return <SelectionRow key={item.plan_id || item.process_id || item.project} selected={absolute === index} ref={absolute === index ? selectedRow : undefined}
            onSelect={choosingCommand ? undefined : () => setIndex(absolute)}>
            <SelectionText wrap="truncate-end">{label}</SelectionText>
          </SelectionRow>;
        })}
    </ScrollBox>
    {status?<Text dimColor>{status}</Text>:null}
  </Box>;
});
