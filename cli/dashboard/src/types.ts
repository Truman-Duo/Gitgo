// src/types.ts — Shared types consumed by hooks, components, and mock data.
import type {TraceBodyRef} from "./chat/traceSource.js";
import type {Copy} from "./ui/pageContract.js";

// ── Diff (OpenCode-style side-by-side / unified) ────────────

export type DiffLine = {
  type: "add" | "remove" | "context";
  text: string;
};

export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
};

export type FileDiff = {
  file: string;
  additions: number;
  deletions: number;
  status: "added" | "modified" | "deleted";
  hunks: DiffHunk[];
};

// ── Tool call lifecycle ─────────────────────────────────────

export type ToolState = "pending" | "running" | "completed" | "error" | "unresolved" | "cancelled" | "blocked";
export type ToolDisplaySection = {kind: string; text: string};

export type ToolCallCard = {
  tool_name: string;
  tool_call_id?: string;
  composite_tool?: string;
  execution_id?: string;
  step_id?: string;
  target: string;
  allowed: boolean;
  status_label: string;
  duration_ms: number;
  timestamp: string;
  blocked_reason?: string;
  approval?: "approved" | "denied" | "blocked" | "approved_then_blocked";
  recovery?: Record<string, unknown>;
  result_text?: string;
  source_text?: string;
  display_preview?: ToolDisplaySection[];
  /** The same snapshot caveat may also have a public progress row. */
  workbenchRun?: string;
  snapshotReported?: boolean;
  /** Runtime-provided interface information, not an executed business call. */
  context_only?: boolean;
  /** Deterministic Host projection available before the saved result is opened. */
  compact_summary?: string;
  is_running?: boolean;
  state?: ToolState;
  diff?: string;
  /** Human-facing source used when A projects work performed by a B. */
  actor_label?: "A" | "B" | string;
  process_id?: string;
  detail_ref?: string;
  trace_refs?: TraceBodyRef[];
  arguments?: unknown;
    argument_preview?: Record<string,unknown>;
};

export type RuntimeNoticeSeverity = "info" | "success" | "warning" | "error";

/** Compact, deterministic projection of Host runtime events for the main chat. */
export type RuntimeNotice = {
  key: string;
  kind: string;
  label: string;
  label_copy?: Copy;
  detail?: string;
  detail_copy?: Copy;
  severity: RuntimeNoticeSeverity;
  timestamp?: string;
  process_id?: string;
  detail_ref?: string;
  actor_label?: "A" | "B" | string;
  trace_refs?: TraceBodyRef[];
  decision_id?: string;
  decision?: PendingDecision;
  decision_answer?: string | null;
};

export type ProviderUsageSummary = {
  input_tokens: number;
  output_tokens: number;
};

/** Public request metadata plus a reference to its saved, access-controlled input. */
export type RequestInputEvent = {
  event:string;seq?:number;time?:string;process_id?:string;detail_ref?:string;[key:string]:unknown;
};

export type StreamActivity = (
  | { kind: "draft"; text: string; visibility: "public" | "verbose"; process_id?: string; actor_label?: string }
  | { kind: "reasoning"; text: string; process_id?: string; actor_label?: string }
  | { kind: "progress"; text: string; visibility: "public" | "verbose"; process_id?: string; actor_label?: string; update_id?: string; turn_id?: string; progress_status?: string; snapshotRun?: string }
  | { kind: "tool"; toolIndex: number; detail_ref?: string }
  | { kind: "notice"; noticeIndex: number; detail_ref?: string }
  | { kind: "context"; request: RequestInputEvent; process_id?: string; actor_label?: string }
) & {trace_refs?: TraceBodyRef[]; record_id?: string; stage_id?:string};

/** Transient presentation of one actual provider cycle, never task authority. */
export type LiveStageDetail = {id:string;process_id:string;reasoning:string};

export type DecisionOption = {
  label: string;
  description?: string;
  principle: string;
  immediate_effect: string;
  downstream_effect: string;
  risks: string;
  reversibility: string;
  recommended: boolean;
  action?: string;
};

/** Full identity is mandatory: a decision is never inferred from project alone. */
export type PendingDecision = {
  task_id: string;
  process_id: string;
  decision_id: string;
  kind?: "clarification" | "preference" | "direction" | "verification" | "choice" | "permission" | "recovery" | "checkpoint" | string;
  state_topic?: string;
  supersedes_decision_id?: string;
  /** Runtime-owned presentation only; never used for answer or authorization binding. */
  display_template?: string;
  display_context?: Record<string, unknown>;
  permission_request?: {
    purpose?: string;
    tool_name?: string;
    effect?: string;
    resource?: string;
    api_details?: string;
    arguments_preview?: string;
    approval_scope?: string;
    expires_at?: string;
    task_approval?: string;
  };
  manual_unit?: {unit_id: string; revision: number; scope_id: string; tool_name: string; arguments: Record<string, unknown>};
  question: string;
  why_user_must_decide: string;
  recommendation?: string;
  options: DecisionOption[];
  allow_free_form: boolean;
  created_at?: string;
  source_process_id?: string;
  source_actor_kind?: string;
  source_display_name?: string;
  owner_process_id?: string;
  questions?: Array<Pick<PendingDecision, "question" | "why_user_must_decide" | "recommendation" | "options" | "allow_free_form" | "kind" | "state_topic"> & {node_id: string}>;
  answer_mode?: "incremental";
  active_question_id?: string;
  round_position?: string;
  materials?: Array<{reference: string; summary: string; source: string; authority_granted: false}>;
};

export type ChatMessage = {
  instruction_headings?: {line: number; kind: "acceptance" | "effective_acceptance" | "retained"}[];
  decision?: PendingDecision;
  decision_answer?: string | null;
  /** Display only. Projected from the saved call and its recorded approval. */
  decision_stop?: {
    decision_id: string; task_id: string; process_id: string; tool_call_id: string; tool_name: string;
    user_action: "allow_once" | "allow_task"; execution_state: "not_started"; policy_revision: number;
  };
  role: "system" | "user" | "assistant";
  content: string;
  timestamp: string;
  /** Stable backend identity. Optimistic rows use an `optimistic:` prefix. */
  message_id?: string;
  turn_id?: string;
  kind?: "conversation" | "outcome" | "error" | string;
  visibility?: "public" | "verbose" | string;
  pending?: boolean;
  awaiting_persistence?: boolean;
  final?: boolean;
  /** Canonical terminal status of this submitted turn. */
  status?: "completed" | "awaiting_user" | "degraded" | "failed" |
    "cancelled" | "timed_out" | string;
  /** One observed settings action in this task, independent of reply delivery. */
  web_search_change?: {
    mode: "auto" | "provider" | "searxng" | "disabled";
    state: "saved" | "not_saved" | "declined" | "unconfirmed";
    reason?: "search_source_required" | "endpoint_required" | "invalid_endpoint"
      | "unsupported_engine" | "hosted_search_unavailable";
  };
  /** End-to-end turn duration reported by the Host, not a UI stopwatch. */
  duration_ms?: number;
  /** Distinguish an observed zero from the legacy placeholder on cancellation. */
  duration_recorded?: boolean;
  /** Task trace identity used for lazy trajectory materialization. */
  trace_id?: string;
  /** Process identity used to exclude sibling-subprocess events from a task-tree trace. */
  process_id?: string;
  /** Plaintext provider reasoning retained by the explicit product policy. */
  reasoning?: string;
  /** Ordered live projection retained while the SQLite trace becomes authoritative. */
  activity?: StreamActivity[];
  /** Explicit progress already projected as independent public messages. */
  public_progress_keys?: string[];
  update_id?: string;
  progress_status?: string;
  id?: string;
  tools?: ToolCallCard[];
  notices?: RuntimeNotice[];
  provider_usage?: ProviderUsageSummary;
  /** Read-only UI grouping of existing journal records; never written back. */
  process_messages?: ChatMessage[];
};

// Transient streaming row — kept OUT of the persisted message list so it is
// never clobbered by the authoritative poll snapshot.
export type StreamingRow = {
  stage?:LiveStageDetail;
  stageSequence?:number;
  text: string;
  reasoning: string;
  /** Current provider thinking only; never a completed-history display record. */
  thinking?: boolean;
  thinkingText?: string;
  thinkingStartedAt?:string;
  tools: ToolCallCard[];
  notices: RuntimeNotice[];
  activity?: StreamActivity[];
  timestamp: string;
  visibility?: "public" | "verbose";
  providerStep?: number;
  provider_usage?: ProviderUsageSummary;
};

// Imperative scroll handle exposed by the chat ScrollBox, registered upward
// (mirrors sendChatRef) so the keymap can drive scroll without React state.
/** View-only controls for the active option in this conversation viewport. */
export type DecisionFocus = {
  key: string;
  index: number;
  visible: () => boolean;
  reveal: () => void;
  detailsOpen: boolean;
  showDetails: (open: boolean) => void;
};

export type ChatScrollHandle = {
  decision?: () => DecisionFocus | null;
  /** Return the unconsumed delta so an inline discussion can share scrolling. */
  scrollBy: (dy: number) => number;
  scrollToBottom: () => void;
};

/** Presentation only; does not change the tool patch or commit. */
export type DiffLayout = "split" | "unified";
