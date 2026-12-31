import type { BackendClient } from "./client.js";

export const EXPERIENCE_PENDING_LIST = "experience.pending.list";
export const EXPERIENCE_PENDING_OPEN = "experience.pending.open";
export const EXPERIENCE_PENDING_RESOLVE = "experience.pending.resolve";
export const EXPERIENCE_PENDING_REVISE = "experience.pending.revise";
export const EXPERIENCE_PENDING_SOURCE = "experience.pending.source";
export const EXPERIENCE_PENDING_BTW = "experience.pending.btw_context";
export const EXPERIENCE_PENDING_CHANGED = "experience_pending_changed";

export type ExperiencePendingItem = {
  pending_id: string;
  version: string;
  kind: "run_to_instance" | "instance_to_abstract" | "abstract_to_instance";
  summary: string;
};

export type ExperiencePendingAction = "accept" | "discard";
export type ExperiencePendingOutcome = "committed" | "discarded" | "expired";
export type ExperienceShareAccess = "discover" | "excerpt" | "original";
export type ExperienceRecipient = { project: string; project_id: string; access: ExperienceShareAccess };
export type ExperienceIndexHint = { path: string[]; aliases: string[]; relation: string };
export const experienceUseOutcomes = ["adopted", "adapted", "rejected", "idea"] as const;
export type ExperienceUseOutcome = typeof experienceUseOutcomes[number];
export type ExperienceUseDraft = { note: string; outcome: ExperienceUseOutcome };
export type ExperienceWorkingDraft = ExperienceUseDraft
  | { reason: string; first_seq: number; last_seq: number }
  | { title: string; excerpt: string; keywords: string[] };
export type ExperiencePatch = {
  first_seq?: number; last_seq?: number; reason?: string;
  note?: string; outcome?: ExperienceUseOutcome;
  title?: string; excerpt?: string; keywords?: string[]; audience?: ExperienceRecipient[];
  index_hints?: ExperienceIndexHint[];
  originals?: { seq: number; source: number }[]; claim_ids?: string[];
  excerpt_sources?: { seq: number; source: number }[];
};
export type ExperienceBtwScope = {
  project_id: string; pending_id: string; version: string; context_id: string;
  service: string; model: string;
  context: { kind: ExperiencePendingItem["kind"]; draft: ExperiencePatch;
    evidence: { seq: number; tool?: string; source?: number; excerpt: string }[];
    provenance?: { nomination?: { reason: string }; question?: string;
      claims?: { kind: string; text: string; observation?: { seq: number; source: number; conditions: string } }[] } };
};
export type ExperienceBtwRef = Pick<ExperienceBtwScope, "project_id" | "pending_id" | "version" | "context_id">
  & { approved: true; working_draft: ExperienceWorkingDraft };

export type ExperienceEvidenceEvent = { seq: number; label: string; sources: { index: number; kind: string }[] };
type Nomination = { role: "main" | "child"; reason: string; indexHints: ExperienceIndexHint[] };

type CaptureDetails = {
  kind: "run_to_instance";
  first: number;
  last: number;
  integrity: "complete" | "excerpt" | "missing";
  reason: string;
  nomination?: Nomination;
  events: ExperienceEvidenceEvent[];
};
type ShareDetails = {
  kind: "instance_to_abstract";
  title: string;
  excerpt: string;
  audience: ExperienceRecipient[];
  keywords: string[];
  indexHints: ExperienceIndexHint[];
  originals: [number, number][];
  evidence?: [number, number][];
  selectedClaims?: {id:string; text?:string; review:{status:string}}[];
  claims: string[];
  nomination?: Nomination;
  events: ExperienceEvidenceEvent[];
};
type UseDetails = {
  kind: "abstract_to_instance";
  indexHints?: ExperienceIndexHint[];
  question: string;
  note: string;
  outcome: ExperienceUseOutcome;
  parents: { id: string; share_id: string; title?: string; available?: boolean }[];
  claims: { id: string; text: string; evidence: string[]; inspiration: string[];
    observation?: { seq: number; source: number; conditions: string } }[];
  events: ExperienceEvidenceEvent[];
};
export type ExperiencePendingDetails = CaptureDetails | ShareDetails | UseDetails;
type PendingReview = { status: "pending"; details: ExperiencePendingDetails } | { status: ExperiencePendingOutcome };

export async function listExperiencePending(
  client: BackendClient, project: string, projectId: string,
): Promise<ExperiencePendingItem[]> {
  const response = await client.callTool(EXPERIENCE_PENDING_LIST, {
    project, expected_project_id: projectId,
  });
  if (response?.project_id !== projectId || !Array.isArray(response.items)) {
    throw new Error("Invalid experience pending snapshot");
  }
  const ids = new Set<string>();
  return response.items.map((item: Partial<ExperiencePendingItem> | null) => {
    if (typeof item?.pending_id !== "string" || !item.pending_id ||
        typeof item.version !== "string" || !item.version ||
        (item.kind !== "run_to_instance" && item.kind !== "instance_to_abstract" && item.kind !== "abstract_to_instance") ||
        typeof item.summary !== "string" || !item.summary.trim() || ids.has(item.pending_id)) {
      throw new Error("Invalid experience pending item");
    }
    ids.add(item.pending_id);
    return { pending_id: item.pending_id, version: item.version, kind: item.kind, summary: item.summary };
  });
}

async function pendingReply(
  client: BackendClient, operation: string, project: string, projectId: string,
  item: ExperiencePendingItem, action?: ExperiencePendingAction,
) {
  const response = await client.callTool(operation, {
    project, expected_project_id: projectId, pending_id: item.pending_id, version: item.version,
    ...(action ? { action } : {}),
  });
  if (response?.project_id !== projectId || response.pending_id !== item.pending_id ||
      response.kind !== item.kind || response.version !== item.version ||
      !["pending", "committed", "discarded", "expired"].includes(response.status)) {
    throw new Error("Invalid experience pending reply");
  }
  return response;
}

export async function openExperiencePending(
  client: BackendClient, project: string, projectId: string, item: ExperiencePendingItem,
): Promise<PendingReview> {
  const response = await pendingReply(client, EXPERIENCE_PENDING_OPEN, project, projectId, item);
  if (response.status !== "pending") return { status: response.status };
  const candidate = response.candidate;
  const nomination = response.preview?.nomination;
  const attribution = nomination && ["main", "child"].includes(nomination.role) && typeof nomination.reason === "string"
    ? { role: nomination.role, reason: nomination.reason, indexHints: readIndexHints(nomination.index_hints) } : undefined;
  if (item.kind === "run_to_instance") {
    if (!Number.isSafeInteger(candidate?.first_seq) || candidate.first_seq < 1 ||
        !Number.isSafeInteger(candidate.last_seq) || candidate.first_seq > candidate.last_seq ||
        !["complete", "excerpt", "missing"].includes(candidate.integrity) ||
        !Array.isArray(response.preview?.events)) throw new Error("Invalid experience capture preview");
    return { status: "pending", details: {
      kind: item.kind, first: candidate.first_seq, last: candidate.last_seq, integrity: candidate.integrity,
      events: reviewEvents(response.preview.events, candidate.first_seq, candidate.last_seq),
      reason: typeof response.preview.reason === "string" ? response.preview.reason : item.summary,
      nomination: attribution,
    } };
  }
  if (item.kind === "abstract_to_instance") {
    const draft = candidate?.draft;
    const parents = response.parents ?? candidate?.sources;
    if (typeof candidate?.question !== "string" || typeof draft?.note !== "string" ||
        !experienceUseOutcomes.includes(draft.outcome) || !Array.isArray(parents) ||
        !parents.every((parent: any) => typeof parent?.id === "string" && typeof parent.share_id === "string" &&
          (parent.title === undefined || typeof parent.title === "string") &&
          (parent.available === undefined || typeof parent.available === "boolean")) ||
        !Array.isArray(draft.claims) || !draft.claims.every((claim: any) =>
          typeof claim?.id === "string" && typeof claim.text === "string" &&
          stringList(claim.evidence) && stringList(claim.inspiration) &&
          (claim.observation === undefined || (claim.observation &&
            Number.isSafeInteger(claim.observation.seq) && Number.isSafeInteger(claim.observation.source) &&
            typeof claim.observation.conditions === "string")))) {
      throw new Error("Invalid experience use preview");
    }
    return { status: "pending", details: {
      kind: item.kind, question: candidate.question, note: draft.note, outcome: draft.outcome,
      indexHints: readIndexHints(draft.index_hints),
      parents, claims: draft.claims, events: reviewEvents(response.preview?.events),
    } };
  }
  if (typeof candidate?.title !== "string" || typeof candidate.excerpt !== "string" ||
      !Array.isArray(candidate.audience) ||
      !candidate.audience.every((entry: any) => typeof entry?.project === "string" && entry.project &&
        ["discover", "excerpt", "original"].includes(entry.access)) ||
      !stringList(candidate.keywords) || !stringList(candidate.claim_ids ?? []) ||
      !Array.isArray(candidate.originals) || !Array.isArray(candidate.excerpt_sources ?? []) ||
      !Array.isArray(response.selected_claims ?? []) ||
      !(response.selected_claims ?? []).every((claim:any) => typeof claim?.id === "string" &&
        typeof claim.review?.status === "string" && (claim.text === undefined || typeof claim.text === "string")) ||
      ![...candidate.originals,...(candidate.excerpt_sources ?? [])].every((entry: any) =>
        Array.isArray(entry) && entry.length === 2 && Number.isSafeInteger(entry[0]) && entry[0] > 0 &&
        Number.isSafeInteger(entry[1]) && entry[1] >= 0)) throw new Error("Invalid experience sharing preview");
  return { status: "pending", details: {
    kind: item.kind, title: candidate.title, excerpt: candidate.excerpt, audience: candidate.audience,
    keywords: candidate.keywords, indexHints: readIndexHints(candidate.index_hints),
    originals: candidate.originals, claims: candidate.claim_ids ?? [],
    evidence: candidate.excerpt_sources ?? [], selectedClaims:response.selected_claims,
    events: response.preview ? reviewEvents(response.preview.events) : [], nomination: attribution,
  } };
}

function reviewEvents(raw: unknown, first = 1, last = Number.MAX_SAFE_INTEGER): ExperienceEvidenceEvent[] {
  if (!Array.isArray(raw)) throw new Error("Invalid experience evidence");
  return raw.map((event: { seq: number; tool_name?: string; event: string;
    sources?: { kind: string; state: string }[] }) => {
    if (!Number.isSafeInteger(event?.seq) || event.seq < first || event.seq > last ||
        typeof event.event !== "string" || (event.sources !== undefined && !Array.isArray(event.sources))) {
      throw new Error("Invalid experience event");
    }
    return { seq: event.seq, label: typeof event.tool_name === "string" && event.tool_name ? event.tool_name : event.event,
      sources: (event.sources ?? []).flatMap((source, index) =>
        source?.state === "available" && typeof source.kind === "string" ? [{ index, kind: source.kind }] : []) };
  });
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

function readIndexHints(value: unknown): ExperienceIndexHint[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(hint => stringList(hint?.path) &&
      stringList(hint.aliases) && typeof hint.relation === "string")) {
    throw new Error("Invalid experience index hints");
  }
  return value;
}

export function formatExperienceIndexHint(hint: ExperienceIndexHint): string {
  return [hint.path.join(" › "), hint.aliases.join(", "), hint.relation].filter(Boolean).join(" · ");
}

export async function resolveExperiencePending(
  client: BackendClient, project: string, projectId: string, item: ExperiencePendingItem, action: ExperiencePendingAction,
): Promise<ExperiencePendingOutcome> {
  const response = await pendingReply(client, EXPERIENCE_PENDING_RESOLVE, project, projectId, item, action);
  if (response.status === "pending") throw new Error("Experience decision was not recorded");
  return response.status;
}

export async function reviseExperiencePending(
  client: BackendClient, project: string, projectId: string, item: ExperiencePendingItem, patch: ExperiencePatch,
): Promise<ExperiencePendingItem> {
  const response = await client.callTool(EXPERIENCE_PENDING_REVISE, {
    project, expected_project_id: projectId, pending_id: item.pending_id, version: item.version, patch,
  });
  if (response?.project_id !== projectId || response.pending_id !== item.pending_id ||
      response.kind !== item.kind || response.status !== "pending" ||
      typeof response.version !== "string" || !response.version || typeof response.summary !== "string") {
    throw new Error("Invalid experience revision");
  }
  return { pending_id: item.pending_id, kind: item.kind, version: response.version, summary: response.summary };
}

export async function readExperiencePendingSource(
  client: BackendClient, project: string, projectId: string, item: ExperiencePendingItem,
  seq: number, source: number, offset: number,
): Promise<{ text: string; next_offset: number; has_more: boolean }> {
  const reply = await client.callTool(EXPERIENCE_PENDING_SOURCE, {
    project, expected_project_id: projectId, pending_id: item.pending_id, version: item.version, seq, source, offset,
  });
  if (typeof reply?.text !== "string" || typeof reply.has_more !== "boolean" ||
      !Number.isSafeInteger(reply.next_offset) || reply.next_offset < offset ||
      (reply.has_more && reply.next_offset === offset)) {
    throw new Error("Invalid experience source");
  }
  return reply;
}

export async function prepareExperienceBtw(
  client: BackendClient, project: string, projectId: string, item: ExperiencePendingItem, workingDraft: ExperienceWorkingDraft,
): Promise<ExperienceBtwScope> {
  const scope = await client.callTool(EXPERIENCE_PENDING_BTW, {
    project, expected_project_id: projectId, pending_id: item.pending_id, version: item.version,
    working_draft: workingDraft,
  });
  if (scope?.project_id !== projectId || scope.pending_id !== item.pending_id || scope.version !== item.version ||
      typeof scope.context_id !== "string" || !scope.context_id || typeof scope.model !== "string" ||
      typeof scope.service !== "string" || scope.context?.kind !== item.kind || !scope.context.draft ||
      !Array.isArray(scope.context.evidence)) {
    throw new Error("Invalid experience review context");
  }
  return scope;
}
