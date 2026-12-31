// src/chat/sendChat.ts — transport orchestration for sending a chat message.
// Drives explicit mock mode or the production native host stream.
// and drives the transient streaming row + final assistant message via callbacks.
// `useChat` keeps only state and delegates the actual send to this module.
import type { BackendClient } from "../backend/client.js";
import { NativeHostClient, NativeOperationError } from "../backend/client.js";
import type {
  ChatMessage, PendingDecision, RuntimeNotice, StreamingRow, ToolCallCard,
} from "../types.js";
import type { ToolEvent } from "../hooks/useLoopData.js";
import { agentChat, loopStatus } from "../backend/tools.js";
import { MockMcpClient } from "../mock/MockMcpClient.js";
import { simulateMockStream } from "../mock/mockStream.js";
import { initStreamState, reduceStreamEvent, finalizeTools } from "../daemon/streamReducer.js";
import { publishProcessStreamEvent } from "../daemon/processStreams.js";
import { reduceSupervisorEvent } from "./supervisorProjection.js";

export type DelegationAdmission = "admitted" | "busy" | "rejected" | "unconfirmed";
// Synchronous results are local refusals. A started request resolves on
// Host admission, independently of how the subsequent work ends.
export type SubmitDelegation = (text: string) => "busy" | "waiting" | "rejected" | Promise<DelegationAdmission>;

export type ChatSendCallbacks = {
  onAcknowledged?: (ack: ChatAcknowledgement) => void;
  onStream: (row: StreamingRow) => void;
  onDone: (
    content: string,
    tools?: ToolCallCard[],
    notices?: RuntimeNotice[],
    pendingDecision?: PendingDecision | null,
    round?: CompletedRound,
  ) => void;
  onError: (message: string, round?: CompletedRound, code?: string) => void;
};

export type ChatExecution = {
  requestId: string;
  processId: string;
  taskId: string;
};

export type ChatAcknowledgement = ChatExecution & {
  stage: string;
};

export type CompletedRound = {
  task_id: string;
  status: string;
  duration_ms: number;
  web_search_change?: ChatMessage["web_search_change"];
  trace_id: string;
  process_id: string;
  reasoning?: string;
  activity?: StreamingRow["activity"];
  provider_usage?: StreamingRow["provider_usage"];
};

function completedRound(outcome: any, state = initStreamState()): CompletedRound {
  return {
    task_id: String(outcome?.task_id || ""),
    status: String(outcome?.status || "completed"),
    duration_ms: Number(outcome?.duration_ms || 0),
    web_search_change: outcome?.metadata?.web_search_change,
    trace_id: String(outcome?.metadata?.trace_id || outcome?.task_id || ""),
    process_id: String(outcome?.process_id || ""),
    reasoning: state.reasoning || undefined,
    activity: state.activity.length > 0 ? state.activity.filter(item => item.kind !== "draft") : undefined,
    provider_usage: state.providerUsage,
  };
}

export function outcomeError(outcome: any): string {
  const details = outcome?.error?.details;
  const failure = details?.details?.failure ?? details?.failure;
  // Current task categories remain compatible; show the concrete, backend-
  // supplied cause rather than flattening every provider failure to that category.
  const code = typeof failure?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(failure.code)
    ? failure.code : outcome?.error?.code || "AGENT_TASK_FAILED";
  const message = outcome?.error?.message || `Agent task ended as ${outcome?.status || "unknown"}`;
  return `[${code}] ${message}`;
}

export function pendingDecisionFromOutcome(outcome: any): PendingDecision | null {
  const raw = outcome?.metadata?.pending_decision;
  if (!raw || !raw.decision_id || !raw.process_id) return null;
  const options = Array.isArray(raw.options) ? raw.options : [];
  return {
    task_id: String(raw.task_id || outcome.task_id || ""),
    process_id: String(raw.process_id || outcome.process_id || ""),
    decision_id: String(raw.decision_id),
    kind: String(raw.kind || "choice"),
    state_topic: raw.state_topic ? String(raw.state_topic) : undefined,
    supersedes_decision_id: raw.supersedes_decision_id ? String(raw.supersedes_decision_id) : undefined,
    display_template: typeof raw.display_template === "string" ? raw.display_template : undefined,
    display_context: raw.display_context && typeof raw.display_context === "object" ? raw.display_context : undefined,
    manual_unit: raw.kind === "manual_execution" && typeof raw.manual_unit?.tool_name === "string"
      && typeof raw.manual_unit?.unit_id === "string" && typeof raw.manual_unit?.scope_id === "string"
      && Number.isSafeInteger(raw.manual_unit?.revision) && raw.manual_unit.arguments
      && typeof raw.manual_unit.arguments === "object" && !Array.isArray(raw.manual_unit.arguments)
      ? {unit_id: raw.manual_unit.unit_id, scope_id: raw.manual_unit.scope_id,
          revision: raw.manual_unit.revision, tool_name: raw.manual_unit.tool_name, arguments: raw.manual_unit.arguments}
      : undefined,
    permission_request: raw.permission_request && typeof raw.permission_request === "object"
      ? {
          purpose: String(raw.permission_request.purpose || ""),
          tool_name: String(raw.permission_request.tool_name || ""),
          effect: String(raw.permission_request.effect || ""),
          resource: String(raw.permission_request.resource || ""),
          api_details: String(raw.permission_request.api_details || ""),
          arguments_preview: String(raw.permission_request.arguments_preview || ""),
          approval_scope: String(raw.permission_request.approval_scope || ""),
          expires_at: typeof raw.permission_request.expires_at === "string"
            ? raw.permission_request.expires_at : undefined,
          task_approval: typeof raw.permission_request.task_approval === "string"
            ? raw.permission_request.task_approval : undefined,
        }
      : undefined,
    question: String(raw.question || ""),
    why_user_must_decide: String(raw.why_user_must_decide || ""),
    recommendation:typeof raw.recommendation==="string"?raw.recommendation:undefined,
    answer_mode:raw.answer_mode==="incremental"?"incremental":undefined,
    options: options.map((option: any) => ({
      label: String(option?.label || ""),
      description:typeof option?.description==="string"?option.description:undefined,
      principle: String(option?.principle || ""),
      immediate_effect: String(option?.immediate_effect || ""),
      downstream_effect: String(option?.downstream_effect || ""),
      risks: String(option?.risks || ""),
      reversibility: String(option?.reversibility || ""),
      recommended: Boolean(option?.recommended),
      action: option?.action ? String(option.action) : undefined,
    })),
    allow_free_form: Boolean(raw.allow_free_form),
    created_at: raw.created_at ? String(raw.created_at) : undefined,
    source_process_id: raw.source_process_id ? String(raw.source_process_id) : undefined,
    source_actor_kind: raw.source_actor_kind ? String(raw.source_actor_kind) : undefined,
    source_display_name: raw.source_display_name ? String(raw.source_display_name) : undefined,
    owner_process_id: raw.owner_process_id ? String(raw.owner_process_id) : undefined,
    // Preserve the Host round identity on the live transport, just as polling
    // does. Dropping these nodes strands the UI on a generic round heading.
    questions: Array.isArray(raw.questions) ? raw.questions.map((q: any) => ({
      ...q, node_id: String(q.node_id), question: String(q.question || ""),
      options: Array.isArray(q.options) ? q.options : [],
    })) : undefined,
  };
}

export async function sendChat(
  client: BackendClient,
  project: string,
  text: string,
  startTime: string,
  pendingDecision: PendingDecision | null,
  cb: ChatSendCallbacks,
  options: {manualDelegation?: boolean; projectId?: string; workspace?: string} = {},
): Promise<void> {
  // A manual delegation needs native admission. The fallback chat operation
  // cannot carry this request and would silently start a different task.
  if (options.manualDelegation && (!(client instanceof NativeHostClient) || !client.ready)) {
    cb.onError("Manual delegation unavailable", undefined, "DELEGATION_UNAVAILABLE");
    return;
  }
  // --mock mode: simulate a token stream so the live dashboard is demoed.
  if ((client as unknown) instanceof MockMcpClient) {
    await simulateMockStream({ onStream: cb.onStream, onDone: cb.onDone });
    return;
  }

  if (client instanceof NativeHostClient && client.ready) {
      let state = initStreamState();
      let rootProcessId = "";
      await client.sendTaskStreaming(
        {
          project,
          message: text,
          expected_project_id: options.projectId || undefined,
          expected_workspace: options.workspace || undefined,
          decision: pendingDecision || undefined,
          ...(options.manualDelegation ? {manual_delegation: true} : {}),
        },
        {
          onAcknowledged: (ack) => {
            const processId = String(ack?.process_id || "");
            if (processId) rootProcessId = processId;
            // "accepted" deliberately precedes daemon admission. Preserve the
            // native request identity so Esc can cancel recovery/admission even
            // before a process id exists.
            cb.onAcknowledged?.({
              requestId: String(ack?.request_id || ""),
              processId,
              taskId: String(ack?.task_id || ""),
              stage: String(ack?.stage || ""),
            });
            // Admission updates correlation and the existing running container.
            // It is not an Agent explanation and must not invent public prose.
            if (ack?.stage === "accepted" || ack?.stage === "admitted") {
              cb.onStream({
                text: state.text,
                reasoning: state.reasoning,
                thinking: state.thinking,
                thinkingText: state.thinkingText,
                thinkingStartedAt:state.thinkingStartedAt,
                stage:state.stage,stageSequence:state.stageSequence,
                tools: state.tools,
                notices: state.notices,
                activity: state.activity,
                timestamp: startTime,
                visibility: state.visibility,
                providerStep: state.providerStep,
                provider_usage: state.providerUsage,
              });
            }
          },
          onChunk: (event) => {
            publishProcessStreamEvent(project, event, startTime);
            const eventProcessId = String(event.process_id || "");
            const declaredRoot = String(
              "root_process_id" in event ? event.root_process_id || "" : "",
            );
            const parentProcessId = String(
              "parent_process_id" in event ? event.parent_process_id || "" : "",
            );
            if (!rootProcessId) {
              rootProcessId = declaredRoot || (!parentProcessId ? eventProcessId : "");
            }
            // A sees child lifecycle/tool evidence (including diffs), while
            // each B retains its own full reasoning/text stream.
            state = reduceSupervisorEvent(state, event, rootProcessId);
            cb.onStream({
              text: state.text,
              reasoning: state.reasoning,
              thinking: state.thinking,
              thinkingText: state.thinkingText,
              thinkingStartedAt:state.thinkingStartedAt,
              stage:state.stage,stageSequence:state.stageSequence,
              tools: state.tools,
              notices: state.notices,
              activity: state.activity,
              timestamp: startTime,
              visibility: state.visibility,
              providerStep: state.providerStep,
              provider_usage: state.providerUsage,
            });
          },
          onComplete: (result: any) => {
            const outcome = result?.outcome;
            if (!outcome) {
              cb.onError("agent_complete missing TaskOutcome");
              return;
            }
            if (outcome.status === "completed") {
              cb.onDone(
                outcome.response || state.text || "(no reply)",
                finalizeTools(state.tools), state.notices, null,
                completedRound(outcome, state),
              );
              return;
            }
            if (outcome.status === "awaiting_user") {
              const decision = pendingDecisionFromOutcome(outcome);
              if (!decision) {
                cb.onError("awaiting_user outcome omitted structured decision identity");
                return;
              }
              cb.onDone(
                outcome.response || "任务需要你的选择；请回复选项或补充条件。",
                finalizeTools(state.tools),
                state.notices,
                decision,
                completedRound(outcome, state),
              );
              return;
            }
            if (outcome.status === "degraded" && outcome.response) {
              cb.onDone(
                `[Error: ${outcomeError(outcome)}]\n\n${outcome.response}`,
                finalizeTools(state.tools), state.notices, null,
                completedRound(outcome, state),
              );
              return;
            }
            cb.onError(outcomeError(outcome), completedRound(outcome, state));
          },
          // Cancellation before admission has no persisted TaskOutcome or trace.
          onError: (err: Error) => cb.onError(err.message,
            err instanceof NativeOperationError && err.code === "REQUEST_CANCELLED"
              ? completedRound({status: "cancelled"}, state) : undefined,
            err instanceof NativeOperationError ? err.code : undefined),
        },
      );
      return;
  }

  // Non-streaming BackendClient path (primarily test doubles).
  try {
    const result: any = await agentChat(client, project, text);
    if (!["completed", "degraded", "awaiting_user"].includes(result?.status)) {
      cb.onError(outcomeError(result), result?.status === "cancelled" ? completedRound(result) : undefined);
      return;
    }
    const responseText = result?.status === "degraded"
      ? `[Error: ${outcomeError(result)}]\n\n${result?.response || ""}`
      : result?.response || "(no reply)";
    const processId = result?.process_id || "";

    let tools: ToolCallCard[] | undefined;
    try {
      const loopData: any = await loopStatus(client, project);
      const events: ToolEvent[] = (loopData?.recent_tool_executed || []) as ToolEvent[];
      tools = events
        .filter((e) => {
          if (processId && e.process_id !== processId) return false;
          if (e.timestamp < startTime) return false;
          return true;
        })
        .map((e) => ({
          tool_name: e.tool_name,
          target: "",
          allowed: e.allowed,
          status_label: e.allowed ? "OK" : "DENIED",
          duration_ms: e.duration_ms,
          timestamp: e.timestamp,
          blocked_reason: e.blocked_reason,
          diff: e.diff,
          state: e.allowed ? ("completed" as const) : ("error" as const),
        }));
      if (tools.length === 0) tools = undefined;
    } catch {
      // loop_status unavailable — set message without tools.
    }

    cb.onDone(
      responseText,
      tools,
      undefined,
      pendingDecisionFromOutcome(result),
      completedRound(result),
    );
  } catch {
    cb.onError("call failed");
  }
}
