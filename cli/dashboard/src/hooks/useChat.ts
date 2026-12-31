// src/hooks/useChat.ts — Chat message state + send to agent.
// Keeps only state (messages + transient streaming row) and re-seeding; the
// actual transport selection + stream parsing lives in src/chat/sendChat.ts.
import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import type { BackendClient } from "../backend/client.js";
import type { ChatMessage, PendingDecision, StreamingRow } from "../types.js";
import { sendChat, type ChatExecution, type DelegationAdmission, type SubmitDelegation } from "../chat/sendChat.js";
import { useCopy } from "../ui/PageFrame.js";
import { lessonHarvestList } from "../backend/tools.js";

// Status and transcript polls can arrive before the live request releases
// its task ID. A routed child still needs an answer while the parent runs.
function awaitsHandoff(request: ChatExecution | null, card?: PendingDecision | null): boolean {
  return Boolean(request?.taskId && request.processId && card
    && card.task_id === request.taskId && card.process_id === request.processId
    && (!card.source_process_id || card.source_process_id === request.processId));
}

function stableMessageKey(message: ChatMessage): string {
  return message.message_id || message.id ||
    `${message.timestamp}:${message.role}:${message.content}`;
}

/** Merge a polled durable transcript with rows still awaiting persistence. */
export function reconcileChatMessages(
  seed: ChatMessage[] | null | undefined,
  current: ChatMessage[],
): ChatMessage[] {
  const canonical: ChatMessage[] = [];
  const canonicalIds = new Set<string>();
  for (const message of seed ?? []) {
    const key = stableMessageKey(message);
    if (canonicalIds.has(key)) continue;
    canonicalIds.add(key);
    canonical.push(message);
  }

  const optimistic = current.filter((message) =>
    message.message_id?.startsWith("optimistic:") || message.awaiting_persistence
    || message.message_id?.startsWith("transport-error:")
    || message.message_id?.startsWith("child-decision-error:")
    || message.kind === "knowledge_notice",
  );
  for (const pending of optimistic) {
    const matchedIndex = canonical.findIndex((message) =>
      stableMessageKey(message) === stableMessageKey(pending) || (
        !pending.decision && !message.decision &&
        message.role === pending.role && message.content === pending.content
        && ((!pending.turn_id || pending.turn_id.startsWith("optimistic:"))
          ? Date.parse(message.timestamp) >= Date.parse(pending.timestamp)
          : message.turn_id === pending.turn_id)
      ),
    );
    if (matchedIndex >= 0) {
      const durable = canonical[matchedIndex];
      // Host acceptance can arrive before the polling snapshot. Decision IDs,
      // not identical question text, identify cards; keep the acknowledged
      // answer until the durable ledger includes it.
      const answerPending = Boolean(pending.decision && pending.decision_answer
        && !durable.decision_answer);
      // Tool cards and compact notices are live decorations. Preserve them on
      // the now-authoritative durable row without creating a second message.
      canonical[matchedIndex] = {
        ...canonical[matchedIndex],
        tools: pending.tools ?? canonical[matchedIndex].tools,
        notices: pending.notices ?? canonical[matchedIndex].notices,
        reasoning: pending.reasoning ?? canonical[matchedIndex].reasoning,
        activity: pending.activity ?? canonical[matchedIndex].activity,
        provider_usage: pending.provider_usage ?? canonical[matchedIndex].provider_usage,
        duration_ms: canonical[matchedIndex].duration_ms ?? pending.duration_ms,
        status: answerPending ? pending.status : canonical[matchedIndex].status ?? pending.status,
        decision_answer: answerPending ? pending.decision_answer : durable.decision_answer,
        trace_id: canonical[matchedIndex].trace_id || pending.trace_id,
        process_id: canonical[matchedIndex].process_id || pending.process_id,
        awaiting_persistence: answerPending,
      };
    } else {
      canonical.push(pending);
    }
  }
  // Once an optimistic outcome becomes durable, its trace decorations remain
  // local UI state. Reconcile them by stable identity on every later poll so
  // the completed capsule does not lose its timeline before/after expansion.
  for (let index = 0; index < canonical.length; index++) {
    const local = current.find(message => stableMessageKey(message) === stableMessageKey(canonical[index]));
    if (!local) continue;
    canonical[index] = {
      ...canonical[index],
      tools: local.tools ?? canonical[index].tools,
      notices: local.notices ?? canonical[index].notices,
      reasoning: local.reasoning ?? canonical[index].reasoning,
      activity: local.activity ?? canonical[index].activity,
      provider_usage: local.provider_usage ?? canonical[index].provider_usage,
    };
  }
  return canonical;
}

export function knowledgeHarvestMessage(
  project: string,
  event: Record<string, any>,
  t: ReturnType<typeof useCopy> = copy => copy.en,
): ChatMessage {
  const count = Math.max(0, Number(event.count || 0));
  const identity = String(event.harvest_id || event.time || `${Date.now()}`);
  return {
    message_id: `knowledge:${project}:${identity}`,
    turn_id: identity,
    role: "system",
    kind: "knowledge_notice",
    content: count > 0
      ? t({en:`Knowledge harvested · ${count} pending lesson${count === 1 ? "" : "s"}. Open /runtime lesson → Legacy lessons.`,zh:`旧经验有 ${count} 条待审，请在 /runtime lesson → 旧经验 中查看。`})
      : t({en:"Knowledge review complete · no new lesson added.",zh:"旧经验审阅完成，没有新增记录。"}),
    timestamp: String(event.time || new Date().toISOString()),
    final: true,
  };
}

export function knowledgeProposalMessage(project: string, proposal: any, t:ReturnType<typeof useCopy> = copy => copy.en): ChatMessage {
  const id = String(proposal.proposal_id);
  return {message_id: `knowledge-proposal:${project}:${id}`, turn_id: id,
    role: "system", kind: "knowledge_notice", final: true,
    content: t({en:`Legacy proposal · ${proposal.candidates?.length || 0} candidate(s) awaiting review. Open /runtime lesson → Legacy lessons → Legacy proposals. Nothing has been saved.`,
      zh:`旧提案有 ${proposal.candidates?.length || 0} 条待审，尚未保存。请打开 /runtime lesson → 旧经验 → 旧提案。`}),
    timestamp: String(proposal.created_at || new Date().toISOString())};
}

// Streaming text lives in a separate transient row (never inside `messages`),
// so the authoritative poll snapshot can wholesale-replace `messages` without
// clobbering an in-flight token stream. On complete (or error) the transient
// row is dissolved and the final assistant message is committed to `messages`.
export function useChat(
  client: BackendClient,
  project: string,
  projectIdentity?: {projectId?: string; workspace?: string},
  seed?: ChatMessage[] | null,
  recoveredDecision?: PendingDecision | null,
) {
  const t=useCopy();
  const [messages, setMessages] = useState<ChatMessage[]>(seed ?? []);
  const [streaming, setStreaming] = useState<StreamingRow | null>(null);
  const [reportedDecision, setPendingDecision] = useState<PendingDecision | null>(null);
  const [activeExecution, setActiveExecution] = useState<ChatExecution | null>(null);
  const handingOff = awaitsHandoff(activeExecution, reportedDecision);
  const pendingDecision = handingOff ? null : reportedDecision;
  const visibleMessages = useMemo(() => activeExecution?.taskId
    ? messages.filter(row => row.status !== "awaiting_user" || row.decision_answer
        || !awaitsHandoff(activeExecution, row.decision))
    : messages, [messages, activeExecution]);
  const inFlightRef = useRef(false);
  const decisionInFlightRef = useRef(false);
  const answeredDecisions = useRef(new Set<string>());
  const observedDecision = useRef("");

  // Re-seed when the injected conversation changes (e.g. switching B agent).
  useEffect(() => {
    setMessages((current) => reconcileChatMessages(seed, current));
  }, [seed]);

  useEffect(() => {
    if (!project) return;
    let active = true;
    const resolved = new Set<string>();
    const addProposal = (proposal: any) => {
      if (!active || !proposal?.proposal_id || resolved.has(proposal.proposal_id)) return;
      const notice = knowledgeProposalMessage(project, proposal,t);
      setMessages(current => current.some(row => row.message_id === notice.message_id) ? current : [...current, notice]);
    };
    const unsubscribe = client.subscribeEvents?.((event) => {
      if (String(event.project || "") !== project) return;
      if (event.event === "lesson_harvest_proposed") addProposal(event.proposal);
      else if (event.event === "lesson_harvest_resolved") {
        resolved.add(String(event.proposal_id));
        setMessages(current => current.filter(row => row.message_id !== `knowledge-proposal:${project}:${event.proposal_id}`));
      } else if (event.event === "lessons_harvested") {
        const notice = knowledgeHarvestMessage(project, event,t);
        setMessages(current => current.some(row => row.message_id === notice.message_id) ? current : [...current, notice]);
      }
    });
    // Subscribe before hydration; a late snapshot must not restore a resolved notice.
    void lessonHarvestList(client, project).then((value: any) => {
      for (const proposal of value?.proposals || []) addProposal(proposal);
    }).catch(() => {
      if (!active) return;
      const id = "knowledge-review-unavailable:" + project;
      setMessages(current => current.some(row => row.message_id === id) ? current : [...current, {
        message_id: id, role: "system", kind: "knowledge_notice", final: true,
        content: t({en:"Legacy review list could not be loaded. Retry in /runtime lesson → Legacy lessons.",zh:"未能读取旧经验待审列表。请在 /runtime lesson → 旧经验 中重试。"}),
        timestamp: new Date().toISOString(),
      }]);
    });
    return () => { active = false; unsubscribe?.(); };
  }, [client, project,t]);

  // A decision is daemon-owned state, not a transient Dashboard prompt.  When
  // the Dashboard reconnects, restore the full routing identity so the next
  // NORMAL-bar reply cannot be mistaken for an ordinary root task.
  useEffect(() => {
    if (recoveredDecision === undefined) return; // Poll not available yet.
    if (!recoveredDecision) {
      const previous = observedDecision.current;
      observedDecision.current = "";
      if (!inFlightRef.current && previous) {
        setPendingDecision(current => current?.decision_id === previous ? null : current);
      }
      return;
    }
    if (answeredDecisions.current.has(recoveredDecision.decision_id)) return;
    observedDecision.current = recoveredDecision.decision_id;
    setPendingDecision((current) => {
      if (
        current?.task_id === recoveredDecision.task_id
        && current.process_id === recoveredDecision.process_id
        && current.decision_id === recoveredDecision.decision_id
      ) {
        // A live response may have an older projection of the same card.
        // Reconcile its full payload instead of permanently keeping a heading
        // that lost the question nodes on the transport boundary.
        return JSON.stringify(current) === JSON.stringify(recoveredDecision) ? current : recoveredDecision;
      }
      return recoveredDecision;
    });
  }, [recoveredDecision]);

  const send = useCallback(async (text: string, onAdmission?: (result: DelegationAdmission) => void) => {
    const isDecisionSubmission = Boolean(pendingDecision);
    if (
      handingOff || !text.trim()
      || (isDecisionSubmission ? decisionInFlightRef.current : inFlightRef.current)
    ) return;
    const routedChildDecision = Boolean(
      pendingDecision?.source_process_id
      && pendingDecision?.owner_process_id
      && pendingDecision.source_process_id !== pendingDecision.owner_process_id
    );
    if (isDecisionSubmission) decisionInFlightRef.current = true;
    else inFlightRef.current = true;
    const startTime = new Date().toISOString();
    const optimisticTurn = `optimistic:${startTime}`;
    if (!pendingDecision) setMessages((prev) => [...prev, {
      message_id: `${optimisticTurn}:user`,
      turn_id: optimisticTurn,
      role: "user", content: text, timestamp: startTime, final: true,
    }]);
    if (!routedChildDecision) {
      setStreaming({ text: "", reasoning: "", tools: [], notices: [], timestamp: startTime });
    }

    // The request can finish much later than admission. Resolve the command
    // once, and keep subsequent task events in the main conversation.
    let awaitingAdmission = onAdmission;
    const settle = (state: DelegationAdmission) => {
      if (!awaitingAdmission) return;
      if (state !== "admitted") {
        setMessages(prev => prev.filter(row => row.turn_id !== optimisticTurn));
        setActiveExecution(null);
        setStreaming(null);
      }
      awaitingAdmission(state);
      awaitingAdmission = undefined;
    };
    try {
      await sendChat(client, project, text, startTime, pendingDecision, {
        onAcknowledged: (ack) => {
          if (ack.stage === "admitted") {
            settle("admitted");
            // Group this local prompt with the Host's pending card even if
            // the durable conversation has not caught up with admission yet.
            if (!pendingDecision && ack.taskId) {
              setMessages(rows => rows.map(row => row.message_id === `${optimisticTurn}:user`
                ? {...row, turn_id: ack.taskId} : row));
            }
          }
          // A child decision resumes inside the already-live root request. Do
          // not replace A's interrupt/correlation identity with the child.
          if (!routedChildDecision) {
            setActiveExecution(previous => {
              const prior = ack.requestId && previous?.requestId !== ack.requestId ? null : previous;
              return {
                requestId: ack.requestId || prior?.requestId || "",
                processId: ack.processId || prior?.processId || "",
                taskId: ack.taskId || prior?.taskId || "",
              };
            });
          }
          if (pendingDecision && ack.stage === "admitted") {
            answeredDecisions.current.add(pendingDecision.decision_id);
            setMessages(prev => prev.map(row => row.decision?.decision_id === pendingDecision.decision_id
              ? {...row, decision_answer: text, status: "answered", awaiting_persistence: true} : row));
            // Transport "accepted" is not a decision result. Only Host
            // admission follows durable validation of this exact choice.
            // Collapse the card now;
            // resumed tool/model work continues as later timeline activity.
            setPendingDecision(null);
          }
        },
        onStream: routedChildDecision ? () => undefined : setStreaming,
        onDone: (content, tools, notices, nextDecision, round) => {
          if (awaitingAdmission && !round?.task_id) return settle("unconfirmed");
          settle("admitted");
          if (pendingDecision) answeredDecisions.current.add(pendingDecision.decision_id);
          if (nextDecision) {
            setMessages(prev => [...prev.map(row => row.decision?.decision_id === pendingDecision?.decision_id
              && row.decision ? {...row, decision_answer: text, status: "answered", awaiting_persistence: true} : row)
              .filter(row => row.message_id !== `decision:${nextDecision.decision_id}`), {
                message_id: `decision:${nextDecision.decision_id}`, turn_id: nextDecision.task_id,
                role: "assistant", kind: "decision", content: nextDecision.question,
                decision: nextDecision, status: "awaiting_user", final: true,
                awaiting_persistence: true, timestamp: nextDecision.created_at || new Date().toISOString(),
              }]);
            setPendingDecision(nextDecision); setActiveExecution(null); setStreaming(null);
            return;
          }
          if (pendingDecision) setMessages(prev => prev.map(row => row.decision?.decision_id === pendingDecision.decision_id
            ? {...row, decision_answer: text, status: "answered", awaiting_persistence: true} : row));
          if (routedChildDecision) {
            setPendingDecision(nextDecision ?? null);
            return;
          }
          setMessages((prev) => [...prev.filter(row => !round?.task_id || row.message_id !== `outcome:${round.task_id}`), {
            message_id: round?.task_id ? `outcome:${round.task_id}` : `${optimisticTurn}:assistant`,
            turn_id: round?.task_id || optimisticTurn,
            awaiting_persistence: true,
            role: "assistant",
            content,
            timestamp: new Date().toISOString(),
            tools: tools && tools.length > 0 ? tools : undefined,
            notices: notices && notices.length > 0 ? notices : undefined,
            reasoning: round?.reasoning,
            activity: round?.activity,
            provider_usage: round?.provider_usage,
            duration_ms: Math.max(
              Number(round?.duration_ms || 0),
              Math.max(0, Date.now() - Date.parse(startTime)),
            ),
            status: round?.status || "completed",
            web_search_change: round?.web_search_change,
            trace_id: round?.trace_id,
            process_id: round?.process_id,
            kind: round?.status === "degraded" ? "error" : "outcome",
            final: true,
          }]);
          setPendingDecision(nextDecision ?? null);
          setActiveExecution(null);
          setStreaming(null);
        },
        onError: (message, round, code) => {
          if (awaitingAdmission && !round?.task_id) {
            if (code === "SUPERVISOR_BUSY") return settle("busy");
            if (code === "DELEGATION_UNAVAILABLE" || code === "REQUEST_CANCELLED" || code === "PROJECT_IDENTITY_MISMATCH")
              return settle("rejected");
            return settle("unconfirmed");
          }
          if (round?.task_id) settle("admitted");
          if (routedChildDecision) {
            setMessages(prev => [...prev, {
              message_id: `child-decision-error:${pendingDecision?.decision_id}:${startTime}`,
              turn_id: pendingDecision?.task_id || optimisticTurn,
              kind: "error", role: "assistant",
              status: round?.status,
              content: round?.status === "cancelled" ? message : `[Error: B question could not resume: ${message}]`,
              timestamp: new Date().toISOString(), final: true,
            }]);
            return;
          }
          setMessages((prev) => [...prev.filter(row => !round?.task_id || row.message_id !== `outcome:${round.task_id}`), {
            // A pre-admission transport error has no durable backend twin.  Do
            // not mark it as an optimistic row awaiting persistence forever;
            // Keep it as a local notice across polls so a rejected answer
            // cannot disappear while its unchanged decision still awaits input.
            message_id: round?.task_id ? `outcome:${round.task_id}` : `transport-error:${startTime}`,
            turn_id: round?.task_id || optimisticTurn,
            awaiting_persistence: Boolean(round?.task_id),
            kind: "error",
            role: "assistant",
            content: `[Error: ${message}]`,
            timestamp: new Date().toISOString(),
            duration_ms: Math.max(
              Number(round?.duration_ms || 0),
              Math.max(0, Date.now() - Date.parse(startTime)),
            ),
            status: round?.status || "failed",
            web_search_change: round?.web_search_change,
            trace_id: round?.trace_id,
            process_id: round?.process_id,
            reasoning: round?.reasoning,
            activity: round?.activity,
            provider_usage: round?.provider_usage,
            final: true,
          }]);
          setActiveExecution(null);
          setStreaming(null);
        },
      }, {manualDelegation: Boolean(onAdmission), projectId: projectIdentity?.projectId, workspace: projectIdentity?.workspace});
    } finally {
      settle("unconfirmed");
      if (isDecisionSubmission) decisionInFlightRef.current = false;
      else inFlightRef.current = false;
    }
  }, [client, project, projectIdentity?.projectId, projectIdentity?.workspace, handingOff, pendingDecision]);

  const submitManual = useCallback<SubmitDelegation>((text) => {
    if (!text.trim()) return "rejected";
    if (pendingDecision || recoveredDecision) return "waiting";
    if (inFlightRef.current) return "busy";
    return new Promise<DelegationAdmission>(resolve => {
      void send(text, resolve).catch(() => resolve("unconfirmed"));
    });
  }, [send, pendingDecision, recoveredDecision]);
  return { messages: visibleMessages, streaming, pendingDecision, activeExecution, send, submitManual };
}
