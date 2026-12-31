import {PageActions} from "../ui/PageActions.js";
import {useCopy} from "../ui/PageFrame.js";
import React, { useLayoutEffect, useRef, useState } from "react";
import { Box, Text } from "@anthropic/ink";
import type { BackendClient } from "../backend/client.js";
import { cancelRequest, stopProcess } from "../backend/tools.js";
import { useManagedInput } from "../input/runtime.js";
import type { ChatExecution } from "../chat/sendChat.js";
import type { ProcessInfo } from "../hooks/useLoopData.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {matchChord} from "../input/bindings.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import type {FooterConfig} from "./CommandBar.js";
const ignoreFooter=(_value:FooterConfig|null)=>{};

export const interruptible = (status?: string) => [
  "running", "waiting", "awaiting_user", "recovering", "cancelling",
].includes(status || "");

export const interruptionAccepted = (result: any): boolean => Boolean(
  result?.cancelled || result?.requested || result?.tree_terminal
  || result?.pending_admission || result?.already_cancelling?.length,
);

export async function requestInterruption(
  client: BackendClient, project: string, processId: string, requestId?: string,
  canStopProcess: () => boolean = () => true,
): Promise<any> {
  let result: any = requestId
    ? await cancelRequest(client, requestId)
    : await stopProcess(client, project, processId);
  // Correlation can disappear before execution settles. Recheck ownership
  // after the await: a process may already have moved to a different task.
  if (requestId && processId && result?.reason === "request_not_active"
      && !interruptionAccepted(result) && canStopProcess()) {
    result = await stopProcess(client, project, processId);
  }
  return result;
}

export function InterruptPanel({ client, project, processId, requestId, subtree, onDismiss,
  activeProject, activeExecution, processes, onFooter=ignoreFooter }: {
  client: BackendClient; project: string; processId: string; requestId?: string;
  subtree: boolean; onDismiss: () => void;
  activeProject: string | null; activeExecution: ChatExecution | null; processes: Record<string, ProcessInfo>;
  onFooter?:(value:FooterConfig|null)=>void;
}) {
  const t=useCopy();
  const [selection, setSelection] = useState(1);
  const [phase, setPhase] = useState<"confirm" | "sending" | "accepted" | "terminal">("confirm");
  const inFlight = useRef(false);
  const feedback = useFeedback({kind:"page",id:"interrupt"}, {tone:"error"});

  // A request may start before admission. A later process snapshot may still
  // belong to the previous turn on that PID. A B-only stop never follows A.
  const execution = requestId && activeExecution?.requestId === requestId ? activeExecution : null;
  const pid = processId || execution?.processId || "";
  const process = processes[pid];
  const initialTask = useRef(requestId ? execution?.taskId : process?.active_task_id).current;
  const taskId = initialTask || execution?.taskId;
  const matched = process && (taskId ? taskId === process.active_task_id : !requestId) ? process : undefined;
  const seenProcess = useRef(false);
  const replaced = seenProcess.current && !matched;
  const changedExecution = !execution || (processId && execution.processId !== processId)
    || (initialTask && initialTask !== execution.taskId);
  const expired = project !== activeProject || phase === "terminal" || (requestId
    ? changedExecution || replaced || Boolean(matched && !interruptible(matched.status))
    : !interruptible(matched?.status));
  const stopping = matched?.status === "cancelling" || phase === "accepted";
  const pending = phase === "sending" || stopping;
  const canFallback = useRef(false);
  const closed = useRef(false);
  const dismiss = () => {
    if (closed.current) return;
    closed.current = true;
    canFallback.current = false;
    onDismiss();
  };
  useLayoutEffect(() => {
    if (matched) seenProcess.current = true;
    canFallback.current = Boolean(!expired && !stopping && matched && taskId);
    if (expired) dismiss();
    return () => { canFallback.current = false; };
  }, [expired, stopping, matched, taskId, onDismiss]);
  const help=useLocalHelpCommand("interrupt",onFooter,!pending && !expired);
  const confirm = async () => {
    if (expired || pending || closed.current || inFlight.current) return;
    inFlight.current = true;
    feedback.clear();
    setPhase("sending");
    try {
      // A request cancellation is stronger than a process-only stop: it also
      // covers recovery/admission before the process exists and asks the Host
      // to stop the whole correlated task tree once admission completes.
      const result = await requestInterruption(
        client, project, pid, requestId, () => canFallback.current,
      );
      if (!interruptionAccepted(result)) {
        throw new Error(result?.reason || result?.status || t({en:"Host did not accept the interruption",zh:"宿主未接收中断请求"}));
      }
      setPhase(result.tree_terminal ? "terminal" : "accepted");
    } catch (error) {
      feedback.show(t({en:"Interruption failed: ",zh:"中断失败："}) + String(error));
      setPhase("confirm");
      inFlight.current = false;
    }
  };
  const activate = (id: number) => {
    if (expired || pending || closed.current || inFlight.current) return;
    setSelection(id);
    if (id === 1) dismiss();
    else void confirm();
  };
  useManagedInput((_input, key) => {
    if(help.handle(_input,key))return;
    if (matchChord("escape",_input,key)) { dismiss(); return; }
    if (expired || pending || closed.current || inFlight.current) return;
    if (matchChord("left",_input,key)||matchChord("right",_input,key)) setSelection(value => 1 - value);
    if (matchChord("enter",_input,key)) activate(selection);
  },{clipboard:false});
  if (expired) return null;
  if (pending) return <Box paddingX={1}>
    <Text>{t(stopping
      ? {en:"Interruption accepted. Waiting for execution to stop…",zh:"已接收中断请求，正在停止…"}
      : {en:"Interrupting… waiting for the host acknowledgement",zh:"正在中断，等待宿主确认…"})}</Text>
  </Box>;
  return <Box flexDirection="column" paddingX={1}>
    <Text bold>{t({en:"Interrupt ",zh:"中断 "})}{subtree ? t({en:"the main process and its active subprocesses",zh:"主进程及其活动子进程"}) : t({en:"this subprocess",zh:"当前子进程"})}?</Text>
    <Text>{t({en:"Stop the current calls; preserve the conversation and completed file changes. No automatic rollback.",zh:"停止当前调用，保留对话和已完成的文件更改，不自动回滚。"})}</Text>
    <PageActions items={[{id:0,enabled:true,label:{en:"Interrupt",zh:"中断"}},{id:1,enabled:true,label:{en:"Keep working",zh:"继续工作"}}]} selected={selection} focused
      onSelect={!inFlight.current && !help.active ? setSelection : undefined} onActivate={activate}/>
    <FeedbackMessage feedback={feedback.message}/>
  </Box>;
}
