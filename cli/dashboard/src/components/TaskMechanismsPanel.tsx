import {useRuntimePointer} from "./runtimePointer.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import {hasLiveTask,processNames} from "../daemon/agentLabels.js";
import {label} from "../ui/runtimeLabels.js";
import React, {useEffect, useRef, useState} from "react";
import {Box, ScrollBox, Text, type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import type {ProcessInfo} from "../hooks/useLoopData.js";
import {taskMechanism} from "../backend/tools.js";
import {useManagedInput as useInput, useScrollInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {useCopy} from "../ui/PageFrame.js";
import {colors, truncate, usePanelSize} from "../theme/index.js";
import {contextSessions} from "./RuntimeContextPanel.js";
import {InlineChoiceStrip} from "./InlineChoiceStrip.js";
import {PageActions} from "../ui/PageActions.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {cycleChoiceIndex} from "../input/choice.js";

type Props = {client: BackendClient; project: string; processes: Record<string, ProcessInfo>;
  onDismiss: () => void; interactive?: boolean};

export function TaskMechanismsPanel({client, project, processes, onDismiss, interactive = true}: Props) {
  const t = useCopy();
  const names=processNames(processes,t);
  const {w} = usePanelSize({minWidth: 20, widthOffset: 6});
  const rows = contextSessions(Object.values(processes)).filter(p => p.task_maintenance?.revision != null
    || p.harness_mechanisms?.length || p.task_execution_policy || (!p.parent_id && p.active_task_id && hasLiveTask(p)));
  const [selectedId, setSelectedId] = useState("");
  const index = Math.max(0, rows.findIndex(p => p.process_id === selectedId));
  const selected = rows[index];
  const [detailId, setDetailId] = useState<string>();
  const detail = !!detailId && detailId === selected?.process_id;
  const [confirmChoice, setConfirmChoice] = useState(0);
  const feedback = useFeedback({kind:"page",id:`mechanisms:${JSON.stringify([project,selected?.process_id,selected?.active_task_id])}`},{tone:"error"});
  const exported = useFeedback({kind:"page",id:`mechanisms-export:${JSON.stringify([project,selected?.process_id,selected?.active_task_id])}`},{tone:"success"});
  const setError = feedback.show;
  const [loaded, setLoaded] = useState<{view:object; value:any}>();
  const [confirmation, setConfirmation] = useState<{page:typeof loaded; id:string}>();
  const [busy, setBusy] = useState(false);
  const [actionIndex, setActionIndex] = useState(0), [refresh, setRefresh] = useState(0);
  const scroll = useRef<ScrollBoxHandle>(null), mutation = useRef(false);
  const live = selected && hasLiveTask(selected);
  const extensionStamp = JSON.stringify(selected?.harness_mechanisms || []);
  const processId = selected?.process_id, taskId = selected?.active_task_id;
  // A process can be reused, even with the same numeric rule revision. Each
  // visit has its own identity so even a late A → B → A result cannot win.
  const view = React.useMemo(() => ({client, project, processId, taskId}), [
    client, project, processId, taskId, live, selected?.parent_id, selected?.task_maintenance?.epoch,
    selected?.task_maintenance?.revision, selected?.task_execution_policy?.revision, extensionStamp, refresh,
  ]);
  const current = useRef<typeof view | null>(null);
  React.useLayoutEffect(() => {
    current.current = view;
    setConfirmation(undefined);
    setActionIndex(0);
    return () => {current.current = null;};
  }, [view]);
  useEffect(() => {
    if (!view.processId) return;
    let cancelled = false;
    void taskMechanism(view.client, view.project, view.processId).then(value => {
      if (!cancelled && current.current === view) setLoaded({view, value});
    }).catch(reason => {
      if (!cancelled && current.current === view) {
        setLoaded({view, value:null});
        setError(String(reason?.message || reason));
      }
    });
    return () => {cancelled = true;};
  }, [view,setError]);
  const page = loaded?.view === view ? loaded : undefined;
  // Status resolves by process ID. A new task may already own that process
  // even though the list (and this view) still describe the previous task.
  const mismatch = (item?: {project?:string; process_id?:string; task_id?:string}) =>
    (item?.project !== undefined && item.project !== project) ||
    (item?.process_id !== undefined && item.process_id !== processId) ||
    (item?.task_id !== undefined && item.task_id !== (taskId || processId));
  const snapshot = page?.value;
  const ruleOwner = snapshot?.execution_policy?.task_id;
  // A child may inherit the root's policy, but never changes it here.
  const ownerChanged = mismatch(snapshot) || mismatch(snapshot?.state) ||
    (!selected?.parent_id && ruleOwner && ruleOwner !== taskId);
  const data = ownerChanged ? null : snapshot;
  const state = data?.state;
  // Only the detail response can offer actions. A null policy explicitly
  // retires the corresponding entry in an older process-list projection.
  const policy: ProcessInfo["task_execution_policy"] = data?.execution_policy;
  const parameters = policy?.parameters;
  const hasTaskMechanism = state?.task_id && Number.isSafeInteger(state.revision) && state.revision > 0;
  useEffect(() => {
    setDetailId(id => id === processId ? id : undefined);
  }, [processId, taskId, project]);
  const openDetail = (id: string) => {setDetailId(id); scroll.current?.scrollTo(0);};
  const actions: {id:string;label:string;instance?:any; policyStatus?:"enabled"|"disabled"|"deleted"}[] = live && hasTaskMechanism && !state?.detached ? [{id: state?.suspended ? "resume" : "suspend", label: state?.suspended
    ? t({en:"Resume",zh:"恢复"}) : t({en:"Suspend",zh:"暂停"})}, {id:"detach", label:t({en:"Detach",zh:"卸载"})}]
    : [];
  for (const item of data?.extensions || []) {
    if (item.phase === "blocked" && item.error?.effect_state === "unknown") actions.push({id:`reconcile:${item.id}`,
      label:t({en:"Reconcile",zh:"核对恢复"}) + ` · ${item.id}`, instance:item});
  }
  const hasPolicy = !!parameters && parameters.status !== "deleted";
  if (hasPolicy && selected && !selected.parent_id && taskId && policy?.task_id === taskId &&
      policy.phase === "effective" && Number.isSafeInteger(policy.revision) && Number(policy.revision) > 0) {
    if (parameters.status === "disabled") actions.push({id:"execution_policy_enable",policyStatus:"enabled",label:t({en:"Enable rules",zh:"启用规则"})});
    else actions.push({id:"execution_policy_disable",policyStatus:"disabled",label:t({en:"Disable rules",zh:"停用规则"})});
    actions.push({id:"execution_policy_delete",policyStatus:"deleted",label:t({en:"Delete rules",zh:"删除规则"})},
      {id:"execution_policy_export",label:t({en:"Export rules",zh:"导出规则"})});
  }
  const action = actions[Math.min(actionIndex, Math.max(0, actions.length - 1))];
  const confirm = Boolean(data && confirmation && confirmation.page === loaded && confirmation.id === action?.id);
  const change = (target = action) => {
    if (mutation.current || current.current !== view || !data || !target || !selected) return;
    if (confirmation && (!confirm || target.id !== confirmation.id)) {
      setConfirmation(undefined);
      return;
    }
    const policyAction = target.id.startsWith("execution_policy_");
    const exportPolicy = target.id === "execution_policy_export";
    if (!confirm && !exportPolicy) {
      setActionIndex(actions.indexOf(target));
      setConfirmChoice(0);
      setConfirmation({page:loaded, id:target.id});
      return;
    }
    mutation.current = true; setBusy(true); setError("");
    void taskMechanism(client, project, selected.process_id, policyAction
      ? {action:target.id,task_id:policy?.task_id,expected_revision:policy?.revision}
      : target.instance
      ? {action:"reconcile",instance_id:target.instance.id,task_id:selected.active_task_id,expected_revision:target.instance.revision}
      : {action:target.id,task_id:state.task_id,expected_revision:state.revision})
      .then(value => {
        if (current.current !== view) return;
        if (exportPolicy) exported.show(value.path);
        else if (policyAction) {
          const updated: ProcessInfo["task_execution_policy"] = value?.execution_policy;
          if (mismatch(value) || !updated || updated.task_id !== taskId || policy?.revision == null ||
              updated.revision !== policy.revision + 1 || updated.phase !== "effective" ||
              !target.policyStatus || updated.parameters?.status !== target.policyStatus) {
            throw new Error(t({en:"The change could not be verified. Check the refreshed rules.",
              zh:"未能核对变更回执，请查看刷新后的规则。"}));
          }
          setLoaded({view, value:{...data,execution_policy:updated}});
          setActionIndex(0);
        } else if (target.instance) {
          setRefresh(n=>n+1);
          if (!value.reconciled) setError(value.reason || t({en:"Evidence is still unavailable. The instance remains blocked.",zh:"证据仍不充分，实例继续阻塞。"}));
        } else setRefresh(n=>n+1);
      })
      .catch(reason => {
        if (current.current !== view) return;
        setError(String(reason?.message || reason));
        // A missing response does not tell us whether the write committed.
        // Read the authoritative version again. Never resend the action.
        setRefresh(n=>n+1);
      })
      .finally(() => {
        mutation.current = false;
        const here = current.current;
        if (!here) return;
        setBusy(false);
        setConfirmation(undefined);
        if (here !== view && here.project === project && here.processId === processId && here.taskId === taskId)
          setRefresh(n=>n+1);
      });
  };
  const finishConfirmation = (choice: number) => {
    if (busy || !confirm) return;
    if (choice === 1) setConfirmation(undefined);
    else change();
  };
  const menuHelp=useLocalHelpCommand("mechanisms",undefined,interactive);
  const pointer=useRuntimePointer(interactive,busy||menuHelp.active);
  useScrollInput(scroll,interactive&&!menuHelp.active&&!confirm);
  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if (matchChord("escape", input, key)) {
      if (busy) return;
      if (confirm) setConfirmation(undefined);
      else if (detail) {setDetailId(undefined); scroll.current?.scrollTo(0);}
      else onDismiss();
      return;
    }
    if (busy) return;
    if (detail) {
      if (!data && page && input === "r") {setRefresh(n=>n+1); return;}
      if (confirm) {
        if (matchChord("enter",input,key)) finishConfirmation(confirmChoice);
        else if (matchChord("left",input,key) || matchChord("right",input,key)) setConfirmChoice(value=>1-value);
        return;
      }
      if (matchChord("left", input, key)) setActionIndex(cycleChoiceIndex(actionIndex,-1,actions.length));
      else if (matchChord("right", input, key)) setActionIndex(cycleChoiceIndex(actionIndex,1,actions.length));
      else if (matchChord("enter", input, key)) change();
      return;
    }
    const direction = matchChord("up", input, key) ? -1 : matchChord("down", input, key) ? 1 : 0;
    if (direction) {
      const next = Math.max(0, Math.min(rows.length - 1, index + direction));
      setSelectedId(rows[next]?.process_id || "");
      scroll.current?.scrollTo(Math.max(0, next));
    } else if (matchChord("enter", input, key) && selected) openDetail(selected.process_id);
    else if (input === "r") setRefresh(v => v + 1);
  }, {isActive: interactive});
  const phase = state?.suspended ? t({en:"Suspended",zh:"已暂停"}) : state?.phase === "ready"
    ? t({en:"Ready",zh:"就绪"}) : state?.phase === "needs_review" ? t({en:"Needs review",zh:"待修订"})
    : t({en:"Current",zh:"当前"});
  return <Box flexDirection="column" paddingX={1} paddingTop={1} width={w} flexGrow={1} minHeight={0}>
    <Text bold>{t({en:"Task mechanisms —",zh:"任务机制 —"})} {project}</Text>
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} minHeight={0}>
      {!rows.length ? <Text dimColor>{t({en:"No task mechanism has been activated.",zh:"尚无已启用的任务机制。"})}</Text>
        : !detail ? rows.map((p, i) => <SelectionRow selected={i === index} focused={interactive} key={p.process_id}
            alignSelf="flex-start" onSelect={pointer?.(() => setSelectedId(p.process_id))}
            onActivate={() => openDetail(p.process_id)}>
            <SelectionText>
              {truncate(names.get(p.process_id) + " · " +
              (p.task_maintenance?.phase === "needs_review" ? t({en:"Needs review",zh:"待修订"}) : t({en:"Current",zh:"当前"})), w - 4)}
            </SelectionText>
          </SelectionRow>) : !data ? <Text dimColor>{page
          ? t({en:"Current task details are unavailable. Press R to refresh.",zh:"无法核对当前任务，按 R 刷新。"})
          : t({en:"Loading…",zh:"正在读取…"})}</Text> : <>
          <Text bold>{data.contract?.goal || state?.definition?.intent}</Text>
          <Text>{t({en:"State: ",zh:"状态："})}{phase} · {String(data.advancement?.mode || "").toUpperCase()}</Text>
          <Text dimColor>{t({en:"Contract / plan revisions: ",zh:"契约 / 计划版本："})}{data.contract?.revision ?? 0} / {state?.plan?.revision ?? 0}</Text>
          <Text dimColor>{t({en:"Consumers: ",zh:"消费者："})}{data.consumer_projection?.epoch === state?.epoch
            ? t({en:"Synchronized",zh:"已同步"}) : t({en:"Refresh at the next execution boundary",zh:"在下一执行边界同步"})}</Text>
          <Text>{state?.plan?.summary}</Text>
          {policy?.phase === "blocked" ? <Text color={colors.danger}>{policy.error}</Text> : null}
          {hasPolicy ? <Box flexDirection="column">
            <Text bold>{t({en:"Execution rules",zh:"执行规则"})} · {t({en:"Version",zh:"版本"})} {policy?.revision}</Text>
            {parameters.status === "disabled" ? <Text dimColor>{t({en:"Disabled",zh:"已停用"})}</Text> : null}
            <Text dimColor>{parameters.include_children ? t({en:"Includes child tasks",zh:"包含子任务"})
              : t({en:"This task only",zh:"仅此任务"})}</Text>
            {parameters.allow_only !== null ? <Text dimColor>{t({en:"Allowed tools",zh:"允许工具"})} · {parameters.allow_only.join(", ") || t({en:"None",zh:"无"})}</Text> : null}
            {!parameters.rules.length && parameters.allow_only === null ? <Text dimColor>{t({en:"No active restriction",zh:"当前无限制"})}</Text> : null}
            {parameters.rules.map((rule, index)=><Text key={index}>{rule.tool} · {t({
              en:{deny:"Deny",ask:"Ask",manual_exempt:"Skip MANUAL confirmation"}[rule.action],
              zh:{deny:"拒绝",ask:"执行前确认",manual_exempt:"免 MANUAL 推进确认"}[rule.action]})}
              {rule.arguments && Object.keys(rule.arguments).length ? ` · ${JSON.stringify(rule.arguments)}` : ""}</Text>)}
          </Box> : null}
          {parameters?.status === "deleted" ? <Text dimColor>{t({en:"Execution rules deleted",zh:"执行规则已删除"})}</Text> : null}
          {(data.extensions || []).length ? <Text bold>{t({en:"Harness extensions",zh:"Harness 扩展"})}</Text> : null}
          {(data.extensions || []).map((item:any) => <Box key={item.id} flexDirection="column" marginTop={1}>
            <Text>{item.id} · {label(item.phase,t)} · {t({en:"Generation",zh:"代际"})} {item.epoch}</Text>
            <Text dimColor>{t({en:"Definition / instance revisions: ",zh:"定义 / 实例版本："})}{item.definition_revision} / {item.revision}</Text>
            <Text dimColor>{item.version_policy === "pinned" ? t({en:"Pinned version",zh:"固定版本"}) : t({en:"Follow compatible updates",zh:"跟随兼容更新"})}</Text>
            {item.error ? <Text color={colors.danger}>{item.error.code} · {label(item.error.effect_state,t)}</Text> : null}
            {(item.maintenance || []).map((event:any) => <Text dimColor key={event.id}>{label(event.status,t)}</Text>)}
            {Object.keys(item.completion?.return_counters || {}).length ? <Text dimColor>
              {t({en:"Returns to execution: ",zh:"返回执行次数："})}{Object.values(item.completion.return_counters as Record<string,number>).reduce((sum,value)=>sum+value,0)}
            </Text> : null}
            {(item.completion?.reviews || []).map((review:any,i:number) => <Text key={review.reviewer_process_id}>
              {names.get(review.reviewer_process_id) ?? t({en:`Reviewer ${i+1}`,zh:`审阅进程 ${i+1}`})} · {label(review.phase,t)} · {t({en:"Generation",zh:"代际"})} {review.epoch}
              {review.verdict ? ` · ${label(review.verdict,t)}` : ""}
            </Text>)}
            {(item.inbox || []).map((candidate:any) => <Box key={candidate.id} flexDirection="column" marginTop={1}>
              <Text>{label(candidate.status,t)} · {candidate.text}</Text>
              {candidate.processing_scope ? <Text dimColor>{t({en:"Reconciled with the original task plan; execution is tracked by that task.",zh:"已与原任务计划对齐；执行结果仍由原任务跟踪。"})}</Text> : null}
              {candidate.adoption_error ? <Text color={colors.danger}>{candidate.adoption_error}</Text> : null}
            </Box>)}
          </Box>)}
          {(state?.plan?.steps || []).map((step: any) => <Box key={step.id} flexDirection="column" marginTop={1}>
            <Text>{step.goal}</Text><Text dimColor>{t({en:"Verify: ",zh:"验证："})}{step.verification}</Text>
          </Box>)}
          <Text bold>{t({en:"Adopted requests and maintenance",zh:"增量需求与维护"})}</Text>
          {Object.values(state?.changes || {}).map((item: any) => <Box key={item.id} flexDirection="column" marginTop={1}>
            <Text color={item.status === "pending" ? colors.warning : undefined}>{label(item.status,t)}</Text>
            <Text>{item.content}</Text>
            {item.resolution?.reason ? <Text dimColor>{item.resolution.reason}</Text> : null}
          </Box>)}
          {Object.values(state?.maintenance_items || {}).map((item: any) => <Text key={item.id}>
            {label(item.status,t)} · {item.source}
          </Text>)}
          <Text bold>{t({en:"Necessary related work",zh:"必要关联工作"})}</Text>
          <Text>{state?.related?.summary}</Text>
          {Object.values(state?.related?.candidates || {}).map((item: any) => <Box key={item.id} flexDirection="column" marginTop={1}>
            <Text>{item.work} · {label(item.status,t)}</Text>
            <Text dimColor>{item.reason}</Text><Text dimColor>{item.owner} · {item.verification}</Text>
          </Box>)}
          {state?.detached ? <Text dimColor>{t({en:"Detached; accepted obligations and evidence are retained.",zh:"已卸载；已接受的义务与证据仍保留。"})}</Text> : null}
        </>}
    </ScrollBox>
    <FeedbackMessage feedback={feedback.message}/>
    <FeedbackMessage feedback={exported.message}/>
    {detail && confirm && action ? <>
      <Text color={colors.warning}>{action.label}{action.id==="detach" || action.id==="suspend"
        ? " · "+t({en:"Accepted obligations remain",zh:"已接受的义务仍保留"}) : ""}</Text>
      <PageActions items={[{id:0,label:{en:"Confirm",zh:"确认"},enabled:!busy},{id:1,label:{en:"Cancel",zh:"取消"},enabled:!busy}]}
        selected={confirmChoice} focused={interactive&&!busy&&!menuHelp.active} onSelect={pointer?.(setConfirmChoice)}
        onActivate={pointer ? finishConfirmation : undefined}/>
    </> : detail && actions.length ? <InlineChoiceStrip items={actions} selected={Math.min(actionIndex,actions.length-1)} width={w} interactive={!!pointer} focused={interactive&&!busy&&!menuHelp.active}
      onSelect={pointer?.(setActionIndex)} onActivate={index => change(actions[index])}/> : null}
    {busy?<Text dimColor>{t({en:"Working…",zh:"正在处理…"})}</Text>:null}
  </Box>;
}
