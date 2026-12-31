import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {label} from "../ui/runtimeLabels.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages,standardKey,moveSelection,reconcileSelection} from "../ui/pageContract.js";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Box, ScrollBox, Text, type ScrollBoxHandle } from "@anthropic/ink";
import {
  useManagedInput as useInput,
  useScrollInput,
} from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import { runtimeTrace, runtimeUsage } from "../backend/tools.js";
import {
  colors,
  formatDuration,
  truncate,
  padEndWidth,
} from "../theme/index.js";
import { recordedRequests } from "../chat/requestInputs.js";
import { recordedTaskDuration } from "../chat/roundTrajectory.js";
import { waterfallRows, waterfallBar, usageProcessLabels, usageTime, checkProjectUsage } from "./usagePresentation.js";
import {PageActions} from "../ui/PageActions.js";
import {RequestInputsPanel} from "./RequestInputsPanel.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";

type Props = {
  client: BackendClient;
  project: string;
  initialTaskId?: string;
  cols: number;
  onDismiss: () => void;
};
export function StatsPanel({ client, project, initialTaskId, cols, onDismiss }: Props) {
  const t=useCopy();
  const [actionFocus,setActionFocus]=useState(false),[action,setAction]=useState(0);
  const [inputs, setInputs] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [tasks, setTasks] = useState<any[]>([]);
  // Only project-level entry means "latest". A specific task must never
  // silently resolve to a different turn after pagination or a refresh.
  const [selectedId, setSelectedId] = useState(initialTaskId);
  const selected = selectedId ? tasks.findIndex(row=>row.task_id===selectedId) : 0;
  const [events, setEvents] = useState<any[]>([]);
  const [usageFailed, setUsageFailed] = useState(false);
  const [traceFailed, setTraceFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [traceLoading, setTraceLoading] = useState(false);
  const [page, setPage] = useState<any>({});
  const [tracePage, setTracePage] = useState<any>({});
  const generation = useRef(0);
  const usageGeneration = useRef(0);
  const scroll = useRef<ScrollBoxHandle>(null);
  const task = tasks[selected];
  const sameTime=useMemo(()=>{
    if(!task || tasks.length<2)return [];
    const time=usageTime(task.created_at,t);
    return tasks.filter(other=>other.task_kind===task.task_kind && usageTime(other.created_at,t)===time);
  },[tasks,task,t]);
  const ordinal=sameTime.length>1 ? sameTime.indexOf(task)+1 : undefined;
  const feedback = useFeedback({kind: "page", id: `trace:${project}/${task?.task_id ?? ""}/${inputs ? "inputs" : "rounds"}`});
  useScrollInput(scroll,!actionFocus&&!inputs);
  useEffect(() => {
    let alive = true;
    ++usageGeneration.current;
    setLoading(true);
    setUsageFailed(false);
    feedback.clear();
    runtimeUsage(client, project, initialTaskId ? 100 : 50, "")
      .then((data: any) => {
        if (!alive) return;
        checkProjectUsage(data, project, t);
        setTasks(data.tasks || []);
        setPage(data.page || {});
      })
      .catch((e) => {
        if (alive) {setUsageFailed(true); feedback.show(String(e.message || e), {tone: "error"});}
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      ++usageGeneration.current;
    };
  }, [client, project, initialTaskId, refresh]);
  useEffect(() => {
    const seq = ++generation.current;
    setEvents([]);
    setTracePage({});
    setTraceFailed(false);
    feedback.clear();
    scroll.current?.scrollTo(0);
    if (!task) {setTraceLoading(false); return;}
    setTraceLoading(true);
    runtimeTrace(client, project, {
      action: "read",
      trace_id: task.task_id,
      limit: 1000,
      include_deltas: false,
    })
      .then((data: any) => {
        if (seq !== generation.current) return;
        setEvents(data.events || []);
        setTracePage({...data, forTask:task.task_id});
      })
      .catch((e) => {
        if (seq === generation.current) {
          setTraceFailed(true);
          feedback.show(t({en:"Trace unavailable: ",zh:"执行记录不可用："}) + String(e.message || e), {tone: "error"});
        }
      })
      .finally(() => {
        if (seq === generation.current) setTraceLoading(false);
      });
    return () => {
      generation.current++;
    };
  }, [client, project, task?.task_id, refresh]);
  const loadMore = useCallback(() => {
    if (loading || traceLoading) return;
    const seq = generation.current;
    feedback.clear();
    if (task && tracePage.has_more) {
      setTraceLoading(true);
      setTraceFailed(false);
      runtimeTrace(client, project, {
        action: "read",
        trace_id: task.task_id,
        after_seq: tracePage.next_seq,
        limit: 1000,
        include_deltas: false,
      })
        .then((data: any) => {
          if (seq !== generation.current) return;
          setEvents((current) => {
            const seen = new Set(current.map((event) => event.seq));
            return [
              ...current,
              ...(data.events || []).filter(
                (event: any) => !seen.has(event.seq),
              ),
            ];
          });
          setTracePage({...data, forTask:task.task_id});
        })
        .catch((e) => {
          if (seq === generation.current) {
            setTraceFailed(true);
            feedback.show(t({en:"Trace unavailable: ",zh:"执行记录不可用："}) + String(e.message || e), {tone: "error"});
          }
        })
        .finally(() => {
          if (seq === generation.current) setTraceLoading(false);
        });
    } else if (page.has_more && page.next_cursor) {
      const usageSeq = usageGeneration.current;
      setLoading(true);
      setUsageFailed(false);
      runtimeUsage(client, project, 50, page.next_cursor)
        .then((data: any) => {
          if (usageSeq !== usageGeneration.current) return;
          checkProjectUsage(data, project, t);
          setTasks((current) => [...current, ...(data.tasks || [])]);
          setPage(data.page || {});
        })
        .catch((e) => {if (usageSeq === usageGeneration.current) {setUsageFailed(true); feedback.show(String(e.message || e), {tone: "error"});}})
        .finally(() => {if (usageSeq === usageGeneration.current) setLoading(false);});
    }
  }, [client, project, task, tracePage, page, traceLoading, loading, feedback.clear, feedback.show, t]);
  const actions=[{id:0,enabled:!loading&&!traceLoading&&Boolean(tracePage.has_more||page.has_more),label:{en:"Load more",zh:"加载更多"}},
    {id:1,enabled:!loading&&!traceLoading,label:{en:"Refresh",zh:"刷新"}},
    {id:2,enabled:!loading&&!traceLoading&&Boolean(task)&&(!traceFailed||events.length>0),label:{en:"Request inputs",zh:"请求输入"}}];
  const activeAction=reconcileSelection(actions,action);
  const menuHelp=useLocalHelpCommand("trace",undefined,!inputs);
  const selectAction = (id: number) => { setAction(id); setActionFocus(true); };
  const activate = (id: number) => {
    if (!actions.some(item => item.id === id && item.enabled)) return;
    selectAction(id);
    if (id === 0) loadMore();
    else if (id === 1) {
      if (!initialTaskId) setSelectedId(undefined);
      setRefresh(value => value + 1);
    }
    else if (id === 2) setInputs(true);
  };
  useInput((input,key)=>{
    if(menuHelp.handle(input,key))return;
    const command=standardKey(input,key);
    if(command==="back"){if(actionFocus)setActionFocus(false);else onDismiss();return;}
    if((command==="next"||command==="previous")){setActionFocus(v=>!v);return;}
    if(actionFocus){
      if(command==="left"||command==="right")setAction(moveSelection(actions,activeAction??action,command==="left"?-1:1)??action);
      else if(command==="up")setActionFocus(false);
      else if(command==="activate" && activeAction !== undefined) activate(activeAction);
      return;
    }
    if(command==="left" || command==="right"){
      const next=task && tasks[selected+(command==="left"?-1:1)];
      if(next?.task_id)setSelectedId(next.task_id);
    }
    else if(command==="up")scroll.current?.scrollBy(-1);
    else if(command==="down")scroll.current?.scrollBy(1);
  }, {isActive: !inputs});
  const rows = useMemo(() => waterfallRows(events, t), [events, t]);
  // Usage can include a non-streaming fallback with no request event.
  // Never adjust the authoritative total or invent an input for that call.
  const traced = useMemo(() => recordedRequests(events).length,[events]);
  const coverage = !loading && !traceLoading && !traceFailed && !tracePage.has_more
    && tracePage.forTask === task?.task_id && Number.isInteger(task?.provider_calls) && task.provider_calls !== traced
    ? t({en:`${traced} request record${traced===1?"":"s"} in trace`,zh:`执行记录中可查 ${traced} 次请求`})
    : "";
  const processLabels = useMemo(() => usageProcessLabels(events,t), [events,t]);
  const multipleProcesses = processLabels.size > 1;
  const showProcess = multipleProcesses && cols >= 88;
  const callWidth = cols < 72 ? 16 : 20;
  const tokenWidth = cols < 72 ? 13 : 19;
  const prefixWidth =
    5 + 1 + (showProcess ? 8 : 0) + callWidth + 1 + tokenWidth + 1 + 8 + 2;
  const chartWidth = Math.max(4, Math.min(28, cols - 2 - prefixWidth));
  const timed = rows.filter(
    (row) => row.start !== null && row.duration !== null,
  );
  const timelineMs = timed.length
    ? Math.max(...timed.map((row) => row.start! + row.duration!)) -
      Math.min(...timed.map((row) => row.start!))
    : null;
  const field = (value: string, width: number) =>
    padEndWidth(truncate(value, width), width);
  if (inputs) return <RequestInputsPanel key={`${project}/${task?.task_id}`} client={client} project={project} events={events}
    coverage={coverage ? t({en:`Usage: ${task.provider_calls} request${task.provider_calls===1?"":"s"} · ${coverage}`,
      zh:`用量汇总 ${task.provider_calls} 次请求 · ${coverage}`}) : undefined}
    partial={Boolean(tracePage.has_more)} onDismiss={() => setInputs(false)}/>;
  return (
    <PageFrame page={pages.trace} header={<>
      <Text bold>{t({en:"Stats",zh:"用量"})} · {project} · {t({en:"Turn waterfall",zh:"逐轮瀑布图"})}</Text>
      <FeedbackMessage feedback={feedback.message}/>
      {loading ? (
        <Text dimColor>{t({en:"Loading task usage…",zh:"正在读取任务用量…"})}</Text>
      ) : !task ? (
        <Text dimColor>{usageFailed?t({en:"Task usage not loaded. Refresh to retry.",zh:"任务用量尚未读取，可刷新重试。"}):selectedId
          ? page.has_more ? t({en:"Load more to find the selected task.",zh:"所选任务尚未载入，请加载更多。"})
            : t({en:"The selected task is no longer in the usage records.",zh:"用量记录中已找不到所选任务。"})
          : t({en:"No recorded task usage yet.",zh:"尚无任务用量记录。"})}</Text>
      ) : (
        <>
          <Text>
            {label(task.task_kind || "Task",t)} · {label(task.status,t)} ·{" "}
            {recordedTaskDuration(task.status, task.duration_ms, task.duration_recorded) ?? "—"} ·{" "}
            {Number(task.input_tokens || 0).toLocaleString()} {t({en:"in",zh:"输入"})} /{" "}
            {Number(task.output_tokens || 0).toLocaleString()} {t({en:"out",zh:"输出"})} ·{" "}
            {task.provider_calls} {t({en:task.provider_calls === 1 ? "request" : "requests",zh:"次请求"})} · {task.tool_calls} {t({en:task.tool_calls === 1 ? "tool call" : "tool calls",zh:"次工具调用"})}
          </Text>
          <Text dimColor>
            {usageFailed ? t({en:"Last read · ",zh:"上次读取 · "}) : ""}{ordinal ? `${t({en:"Task",zh:"任务"})} ${ordinal} · ` : ""}{usageTime(task.created_at,t)}{coverage ? ` · ${coverage}` : ""}
          </Text>
        </>
      )}
    </>} footer={<>
      <Text dimColor>{t({en:"▰ model · ▪ tool · — unrecorded · shared timeline per turn",zh:"▰ 模型 · ▪ 工具 · — 未记录 · 同轮共用时间轴"})}</Text>
      <Text dimColor>{events.length} {t({en:"retained events",zh:"条保留事件"})}{tracePage.has_more?t({en:" · partial trace",zh:" · 执行记录尚未载全"}):""} · {tasks.length} {t({en:"loaded tasks",zh:"项已载入任务"})}{page.has_more?t({en:" · older tasks available",zh:" · 还有更早任务"}):""}</Text>
      <PageActions items={actions} selected={activeAction} focused={actionFocus}
        onSelect={!inputs && !menuHelp.active ? selectAction : undefined} onActivate={activate}/>
    </>}>
      <ScrollBox
        ref={scroll}
        flexDirection="column"
        flexGrow={1}
        minHeight={0}
        marginTop={1}
      >
        {traceLoading ? <Text dimColor>{t({en:"Loading recorded rounds…",zh:"正在读取各轮记录…"})}</Text> : null}
        {!rows.length && !traceLoading && task ? (
          <Text dimColor>
            {traceFailed?t({en:"Round records not loaded. Refresh to retry.",zh:"各轮记录尚未读取，可刷新重试。"}):t({en:"No per-round timing retained for this task. Aggregate usage above remains available.",zh:"此任务未保留逐轮时间记录，仍可查看上方汇总用量。"})}
          </Text>
        ) : null}
        {rows.length ? (
          <>
            <Text dimColor>
              {field(t({en:"Round",zh:"轮次"}), 5)} {showProcess ? field(t({en:"Process",zh:"进程"}), 7) + " " : ""}
              {field(t({en:"Call",zh:"调用"}), callWidth)} {field(t({en:"Tokens in/out",zh:"输入/输出词元"}), tokenWidth)}{" "}
              {field(t({en:"Time",zh:"用时"}), 8)} {t({en:"Timeline",zh:"时间线"})}
            </Text>
            <Text dimColor>
              {" ".repeat(prefixWidth)}
              {field("0", Math.max(1, chartWidth - 7))}
              {timelineMs === null ? "—" : formatDuration(timelineMs)}
            </Text>
          </>
        ) : null}
        {rows.map((row) => {
          const bar = waterfallBar(row, rows, chartWidth);
          const tokens =
            row.kind === "model"
              ? `${row.input === null ? "—" : row.input.toLocaleString()} / ${row.output === null ? "—" : row.output.toLocaleString()}`
              : "—";
          return (
            <Box key={row.id} flexDirection="column" flexShrink={0}>
              <Text wrap="truncate-end">
                <Text
                  color={
                    row.kind === "model"
                      ? colors.usage.model
                      : colors.usage.tool
                  }
                >
                  {field(row.kind === "model" ? `R${row.round}` : "  ↳", 5)}
                </Text>{" "}
                {showProcess ? (
                  <Text dimColor>{field(processLabels.get(row.process) ?? "—", 7)} </Text>
                ) : null}
                {field(row.kind === "model" ? t({en:"Model",zh:"模型"}) + (!showProcess && multipleProcesses ? " "+(processLabels.get(row.process) ?? "—") : "") : row.label, callWidth)}{" "}
                <Text dimColor>{field(tokens, tokenWidth)}</Text>{" "}
                {field(
                  row.duration === null ? "—" : formatDuration(row.duration),
                  8,
                )}
                {"  "}
                <Text
                  color={
                    row.kind === "model"
                      ? colors.usage.model
                      : colors.usage.tool
                  }
                >
                  {bar
                    ? " ".repeat(bar.offset) +
                      (row.kind === "model" ? "▰" : "▪").repeat(bar.size)
                    : "—"}
                </Text>
              </Text>
              {row.status !== "complete" ? (
                <Text
                  color={
                    row.status.includes("failed") ||
                    row.status === "rolled back"
                      ? colors.danger
                      : colors.warning
                  }
                >
                  {" "}
                  {label(row.status,t)}
                </Text>
              ) : null}
            </Box>
          );
        })}
      </ScrollBox>
    </PageFrame>
  );
}
