// src/daemon/streamEvents.ts — typed streaming events emitted by the native daemon.
// These replace the untyped `any` payloads that useChat previously matched on
// string literals. Keep the union in one place so the transport and the reducer
// agree on the shape of each event.

export type TextDeltaEvent = {
  event: "text_delta";
  delta: string;
  process_id: string;
  step?: number;
  visibility?: "public" | "verbose";
};

export type ReasoningDeltaEvent = {
  event: "reasoning_delta";
  delta: string;
  process_id: string;
  step?: number;
};

export type ProgressSummaryEvent = {
  event: "progress_summary";
  message: string;
  tool_name?: string;
  code?: string;
  execution_id?: string;
  phase?: string;
  process_id: string;
  step?: number;
  update_id?: string;
  progress_status?: string;
  task_id?: string;
};

export type ProgressDeltaEvent = {
  event: "progress_delta";
  delta: string;
  update_id: string;
  process_id: string;
  phase?: string;
  task_id?: string;
};

export type ToolcallStartEvent = {
  event: "toolcall_start";
  tool_name: string;
  tool_call_id?: string;
  target?: string;
  process_id: string;
  time?: string;
  detail_ref?: string;
};

export type ToolcallDeltaEvent = {
  event: "toolcall_delta";
  tool_call_id?: string;
  tool_name?: string;
  delta?: string;
  process_id: string;
};

export type ToolProgressEvent = {
  event: "tool_progress";
  tool_call_id?: string;
  tool_name?: string;
  status: string;
  reason?: string;
  time?: string;
  process_id: string;
};

export type StreamRecoveryEvent = {
  event: "stream_recovery";
  attempt: number;
  max: number;
  process_id: string;
};

export type ToolResultEvent = {
  event: "tool_result";
  task_id?: string;
  rolled_back?: boolean;
  tool_call_id?: string;
  tool_name: string;
  is_error: boolean;
  error?: string;
  result_preview?: string;
  display_preview?: import("../types.js").ToolDisplaySection[];
  compact_summary?: string;
  argument_preview?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  diagnostics?: Record<string, unknown>;
  diff?: string;
  duration_ms?: number;
  process_id: string;
  time?: string;
  detail_ref?: string;
};

export type CompositeStepResultEvent = {
  event: "composite_step_result";
  execution_id: string;
  composite_tool: string;
  step_id: string;
  tool_name: string;
  is_error: boolean;
  error?: string;
  duration_ms?: number;
  receipt?: { receipt_id?: string; committed?: boolean };
  process_id: string;
  time?: string;
};

export type TraceLifecycleEvent = {
  event: "provider_request_started" | "provider_request_parameters" | "provider_response_completed" |
    "provider_response_incomplete" | "provider_usage" |
    "provider_capability_fallback" |
    "provider_route_activated" | "provider_route_selected" | "provider_route_failed" | "provider_route_skipped" |
    "provider_configuration_changed" | "provider_request_preferences_changed" |
    "governance_snapshot" | "context_window_action" |
    "context_compaction_completed" | "completion_gate" | "agent_started" |
    "agent_terminal" | "agent_complete" | "task_bundle_delegated" |
    "worktree_leased" | "worktree_sealed" | "worktree_promoted" |
    "worktree_cleanup_failed" | "worktree_unavailable" |
    "multi_agent_routed_to_supervisor" | "agent_dag_admitted" | "agent_dag_admission_failed" |
    "tool_context_prepared" | "toolcall_done" | "decision_required" | "sessions_recovery_available" |
    "session_recovery_resumed" | "session_recovery_discarded" |
    "session_recovery_blocked" |
    "deadline_extended" |
    "coordination_event" | "coordination_event_resolved" |
    "coordination_observation_failed" |
    "storage_health" | "repository_scope_blocked" | "repository_scope_warning" |
    "task_admitted" | "mailbox_applied" | "user_decision_received" |
    "decision_resumed" | "context_compaction_requested" |
    "context_compaction_failed" | "stream_recovery" |
    "lessons_harvested" | "lesson_harvest_proposed" | "lesson_harvest_completed" | "lesson_harvest_resolved" | "lesson_harvest_failed" | "lessons_verified" | "lessons_discarded" |
    "provider_switched" | "architecture_warning" | "runtime_fact" | "runtime_projection_failed";
  process_id?: string;
  step?: number;
  task_kind?: string;
  time?: string;
  promotion?: unknown;
  promotion_source?: "subagent" | "subprocess" | "mixed" | "unknown";
  [key: string]: unknown;
};

export type StreamEvent = (
  | TextDeltaEvent
  | ReasoningDeltaEvent
  | ProgressSummaryEvent
  | ProgressDeltaEvent
  | ToolcallStartEvent
  | ToolcallDeltaEvent
  | ToolProgressEvent
  | StreamRecoveryEvent
  | ToolResultEvent
  | CompositeStepResultEvent
  | TraceLifecycleEvent
) & {role?: string; temporary_subagent?: boolean; actor_label?: string};
