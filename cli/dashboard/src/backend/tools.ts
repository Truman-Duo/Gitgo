// Typed wrappers for transport-neutral native application operations.
export type LessonProposalRef = {proposal_id: string; proposal_version: string; candidate_index: number;
  draft?: {trigger: string; rule: string; qualification: Record<string, string>}};
import type { BackendClient } from "./client.js";
import type { ExperienceBtwRef } from "./experiencePending.js";

export const listProjects = (c: BackendClient) => c.callTool("project.list");
// The Host's internal aggregation deadline remains 1s.  This outer allowance
// also covers cold Python scheduling and IPC on a busy Windows machine; it is
// not permission for any individual project to block the list.
export const projectOverview = (c: BackendClient, deferCold = false) =>
  c.callTool("project.overview", deferCold ? {defer_cold_summaries:true} : {}, 10);
export type CreatedProject = {ok: true; name: string; workspace: string};
export const createProject = (c: BackendClient, p: {
  name: string;
  workspace_path: string;
  workspace_mode: "attach_existing" | "create_new";
  release_url?: string;
  llm_provider?: string;
}): Promise<CreatedProject> => c.callTool("project.create", p);
export const publishGet = (c: BackendClient, project: string) => c.callTool("publish.get", {project});
export const publishSet = (c: BackendClient, project: string, section: string, value: unknown, expectedValue?: unknown) =>
  c.callTool("publish.set", {project, section, value, ...(expectedValue !== undefined ? {expected_value: expectedValue} : {})});
export const listArchivedProjects = (c: BackendClient) => c.callTool("project.list_archived");
export const shareLesson = (c: BackendClient, project: string, lessonId: string, version: string,
  draft: {trigger: string; rule: string; tech_stack: string}) =>
  c.callTool("lesson.share", {project, lesson_id:lessonId, expected_version:version, ...draft});
export const revokeSharedLesson = (c: BackendClient, project: string, lessonId: string) =>
  c.callTool("lesson.share.revoke", {project, lesson_id:lessonId});
export const enterProject = (c: BackendClient, name: string) => c.callTool("project.enter", {name});
export const archiveProject = (c: BackendClient, name: string) => c.callTool("project.archive", { name });
export const deleteProject = (c: BackendClient, name: string, mode: "soft" | "hard") => c.callTool("project.delete", { name, mode });
export const cancelPendingDelete = (c: BackendClient, name: string) => c.callTool("project.cancel_delete", { name });

export const lessonList = (c: BackendClient, project: string) => c.callTool("lesson.list", { project });
export const lessonSearch = (c: BackendClient, project: string, query: string) => c.callTool("lesson.search", { project, query });
export const lessonVerify = (c: BackendClient, project: string, lessonId: string, expectedVersion: string) =>
  c.callTool("lesson.verify", { project, lesson_id: lessonId, expected_version: expectedVersion });
export const lessonHarvestResolve = (
  c: BackendClient, project: string, proposalId: string, action: "accept" | "discard", expectedVersion: string,
  candidateReviews?: any[],
) => c.callTool("lesson.harvest.resolve", { project, proposal_id: proposalId, action, expected_version: expectedVersion,
  ...(candidateReviews ? {candidate_reviews: candidateReviews} : {}) });
export const lessonHarvestList = (c: BackendClient, project: string) => c.callTool("lesson.harvest.list", {project});
export const lessonHarvestContext = (c: BackendClient, project: string, ref: {proposal_id: string; proposal_version: string; candidate_index: number}) =>
  c.callTool("lesson.harvest.context", {project, proposal_id: ref.proposal_id, expected_version: ref.proposal_version, candidate_index: ref.candidate_index});
export const contractShow = (c: BackendClient, project: string) => c.callTool("contract.show", { project });
export const governanceQuality = (c: BackendClient, project: string) => c.callTool("governance.quality", { project });
export const governancePatterns = (c: BackendClient, project: string) => c.callTool("governance.patterns", { project });
export const governanceFeed = (
  c: BackendClient, project: string, limit = 20, cursor = "",
) => c.callTool("governance.feed", { project, limit, cursor });
export const governanceReleases = (c: BackendClient, project: string) => c.callTool("governance.releases", { project });
export const memorySnapshot = (c: BackendClient, project: string) => c.callTool("memory.snapshot", { project });
export const memoryList = (c: BackendClient, project: string) => c.callTool("memory.list", { project });
export const memoryRestore = (c: BackendClient, project: string, ts: string) => c.callTool("memory.restore", { project, ts });
export const historyList = (c: BackendClient, project: string, limit = 20) => c.callTool("history.list", { project, limit });
export const customToolList = (c: BackendClient, project: string, includeArchived = true) =>
  c.callTool("runtime.tools.list", { project, include_archived: includeArchived });
export const customToolArchive = (c: BackendClient, project: string, name: string) =>
  c.callTool("runtime.tools.archive", { project, name });
export const customToolRestore = (c: BackendClient, project: string, name: string) =>
  c.callTool("runtime.tools.restore", { project, name });
// A slash command can follow a closed panel. Retain only the last displayed
// revisions for each list and client. A confirmation carries its own row and
// must never fall back to a later refresh.
type LegacyKind = "formal" | "trial";
type ReviewedRows = {project: string; revisions: Map<number, string>};
const reviewed = new WeakMap<BackendClient, Partial<Record<LegacyKind, ReviewedRows>>>();
export function rememberLegacyRows(c: BackendClient, project: string, kind: LegacyKind,
    rows: {index:number; revision?:string}[]) {
  const lists = reviewed.get(c) ?? {};
  const revisions = new Map<number, string>();
  for (const row of rows) if (typeof row.revision === "string") revisions.set(row.index, row.revision);
  lists[kind] = {project, revisions};
  reviewed.set(c, lists);
}
function legacyTarget(c: BackendClient, project: string, kind: LegacyKind, index: number, revision?: string) {
  const list = reviewed.get(c)?.[kind];
  const displayed = list?.project === project ? list.revisions.get(index) : undefined;
  return {project, index, expected_revision: revision ?? displayed ?? ""};
}

export const trialList = (c: BackendClient, project: string) => c.callTool("trial.list", { project });
export const trialTriage = (c: BackendClient, project: string, index: number, action: string, revision?: string) =>
  c.callTool("trial.triage", { ...legacyTarget(c, project, "trial", index, revision), action });
export const formalList = (c: BackendClient, project: string) => c.callTool("formal.list", { project });
export const formalEditMessage = (c: BackendClient, project: string, index: number, message: string) =>
  c.callTool("formal.edit_message", { ...legacyTarget(c, project, "formal", index), message });
export const formalDelete = (c: BackendClient, project: string, index: number, revision?: string) =>
  c.callTool("formal.delete", legacyTarget(c, project, "formal", index, revision));
export const formalDissolve = (c: BackendClient, project: string, index: number, revision?: string) =>
  c.callTool("formal.dissolve", legacyTarget(c, project, "formal", index, revision));
export const loopStatus = (c: BackendClient, project: string) => c.callTool("runtime.status", { project });
export const taskMechanism = (c: BackendClient, project: string, processId: string, args: Record<string, unknown> = {}) =>
  c.callTool("runtime.mechanism", {project, process_id: processId, ...args});
export const runtimeSummaries = (c: BackendClient) => c.callTool("runtime.summaries");
export const runtimeUsage = (
  c: BackendClient, project = "", limit = 100, cursor = "",
) => c.callTool("runtime.usage", { project, limit, cursor, day_offset_minutes: -new Date().getTimezoneOffset() });
export const runtimeTrace = (
  c: BackendClient, project: string, args: Record<string, any>,
) => c.callTool("runtime.trace", { project, ...args });
export const manualCompact = (
  c: BackendClient, project: string, processId = "",
  decision?: { decision_id: string; choice: "force_compact" | "stop" },
) => c.callTool("runtime.compact", { project, process_id: processId, ...decision }, 140);
export const previewUndo = (
  c: BackendClient, project: string, processId = "",
) => c.callTool("runtime.undo.preview", {project, process_id: processId}, 35);
export const commitUndo = (
  c: BackendClient, project: string, processId: string, checkpointId: string,
) => c.callTool("runtime.undo", {
  project, process_id: processId, checkpoint_id: checkpointId,
}, 35);
export const btwAsk = (
  c: BackendClient, project: string, question: string,
  sidecarId = "", history: Array<{ role: "user" | "assistant"; content: string }> = [],
  processIds: string[] = [], onEvent?: (event: Record<string, any>) => void,
  lessonProposal?: LessonProposalRef, experienceReview?: ExperienceBtwRef,
) => c.callTool("runtime.btw", {
  project, question, sidecar_id: sidecarId, history,
  process_ids: processIds, process_id: processIds[0] || "",
  ...(lessonProposal ? {lesson_proposal: lessonProposal} : {}),
  ...(experienceReview ? {experience_review: experienceReview} : {}),
}, 140, onEvent);
export const cancelBtw = (
  c: BackendClient, project: string, sidecarId: string,
) => c.callTool("runtime.btw.cancel", { project, sidecar_id: sidecarId }, 15);
export const saveBtwNote = (
  c: BackendClient, project: string, sidecarId: string, note: string,
) => c.callTool("runtime.btw.note", { project, sidecar_id: sidecarId, note });
export const adoptBtw = (
  c: BackendClient, project: string, processId: string, taskId: string, expectedRevision: number,
  sidecarId: string, discussionRef: string, mode: "boundary" | "interrupt",
) => c.callTool("runtime.btw.adopt", { project, process_id: processId, task_id: taskId,
  expected_revision: expectedRevision, sidecar_id: sidecarId, discussion_ref: discussionRef, mode }, 330);
export const sendRuntimeFeedback = (
  c: BackendClient, project: string, processId: string, message: string,
  onEvent?: (event: Record<string, any>) => void,
) => c.callTool("runtime.feedback", { project, process_id: processId, message }, 330, onEvent);
export const agentChat = (c: BackendClient, project: string, message: string) => c.callTool("runtime.chat", { project, message }, 330);
export const stopProcess = (c: BackendClient, project: string, processId: string) => c.callTool("runtime.stop", { project, process_id: processId });
export const cancelRequest = (c: BackendClient, requestId: string) =>
  c.callTool("host.cancel", { request_id: requestId }, 15);
export const resumeRecovery = (
  c: BackendClient, project: string, processId: string,
  options: { manuallyVerified?: boolean; verificationNote?: string } = {},
) => c.callTool("runtime.recovery.resume", {
  project,
  process_id: processId,
  manually_verified: options.manuallyVerified || false,
  verification_note: options.verificationNote || "",
}, 330);
export const discardRecovery = (
  c: BackendClient, project: string, processId: string, reason = "",
) => c.callTool("runtime.recovery.discard", { project, process_id: processId, reason });
export const configGet = (c: BackendClient) => c.callTool("config.get");
export const detectTerminals = (c: BackendClient) => c.callTool("config.terminals", {}, 15);
export const startupTerminals = (c: BackendClient, attached: boolean) =>
  c.callTool("config.terminals", {startup: true, attached}, 15);
export const configSet = (c: BackendClient, key: string, value: any) => c.callTool("config.set", { key, value });
export const testWebSearchConfig = (c: BackendClient) => c.callTool("config.web_search.test", {}, 35);
export const templateList = (c: BackendClient) => c.callTool("template.list");
export const templateAdd = (c: BackendClient, p: { name: string; description: string; header_format?: string; body_format?: string }) => c.callTool("template.add", p);
export const templateEdit = (c: BackendClient, name: string, description: string) => c.callTool("template.edit", { name, description });
export const templateDelete = (c: BackendClient, name: string) => c.callTool("template.delete", { name });
export const llmStatus = (c: BackendClient) => c.callTool("provider.status");
export type ProviderSave = {id?: string; name: string; base_url: string; api_key: string; model_id: string; protocol: string; context_window: number; max_output_tokens: number; retain_api_key?: boolean; kind?: "local" | "remote"; auth_mode?: "none" | "api_key"; expected_revision?: string; preset_id?: string; model_receipt?: string; probe_receipt?: string; context_source?: string; output_source?: string; creation_id?:string; request_preferences?:{reasoning_effort?:string;body?:Record<string,unknown>}; models?:Record<string,unknown>[]};
export const llmSave = (c: BackendClient, p: ProviderSave) => {const {id, ...draft} = p; return c.callTool("provider.save", {...draft, provider_id: id || "", retain_api_key: p.retain_api_key || false, kind: p.kind || "remote", auth_mode: p.auth_mode || "api_key"});};
export const llmPresets = (c: BackendClient) => c.callTool("provider.presets");
export const llmModels = (c: BackendClient, draft: Record<string, unknown>, requestId: string) => c.callTool("provider.models", {draft, request_id: requestId}, 35);
export const llmProbe = (c: BackendClient, draft: Record<string, unknown>, requestId: string) => c.callTool("provider.probe", {draft, request_id: requestId}, 65);
export const llmConnection = (c: BackendClient, draft: Record<string, unknown>, requestId: string) => c.callTool("provider.connection", {draft, request_id: requestId}, 40);
export const llmCancel = (c: BackendClient, requestId: string) => c.callTool("provider.cancel", {request_id: requestId});
export type ModelEffort = {
  model_id: string;
  levels: string[];
  state: string;
  effort: string;
  default_effort?: string;
  effective_effort?: string;
};
export type EffortOptions = ModelEffort & {provider_id: string; revision: string};
export type RouteProvider = {
  provider_id: string;
  provider_name: string;
  model_id: string;
  revision: string;
  models: ModelEffort[];
};
export type RouteOptions = {active_provider: string; providers: RouteProvider[]};
export const llmModelOptions = (c: BackendClient): Promise<Omit<RouteProvider, "models"> & {models: {model_id: string}[]}> =>
  c.callTool("provider.model.options");
export const llmRouteOptions = (c: BackendClient): Promise<RouteOptions> => c.callTool("provider.route.options");
export const llmRouteSelect = (c: BackendClient, p: {
  provider_id: string; model_id: string; expected_revision: string; expected_active_provider: string; effort?: string;
}): Promise<{effective_from: "next_task" | "next_model_request"}> => c.callTool("provider.route.select", p);
export const llmEffortOptions = (c: BackendClient): Promise<EffortOptions> => c.callTool("provider.effort.options");
export const llmEffortSelect = (c: BackendClient, providerId:string, modelId:string, effort:string, revision:string) => c.callTool("provider.effort.select", {provider_id:providerId,model_id:modelId,effort,expected_revision:revision});
export const llmModelSelect = (c: BackendClient, providerId:string, modelId:string, revision:string) => c.callTool("provider.model.select", {provider_id:providerId,model_id:modelId,expected_revision:revision});
export const llmFailoverConfigure = (c: BackendClient, enabled: boolean, order?: string[], providerId?:string, revision?:string) => c.callTool("provider.failover.configure", {enabled,...(order!==undefined?{order}:{}),...(providerId?{provider_id:providerId}:{}),...(revision?{expected_revision:revision}:{})});
export const llmSwitch = (c: BackendClient, providerId: string) => c.callTool("provider.switch", { provider_id: providerId });
export const llmDelete = (c: BackendClient, providerId: string) => c.callTool("provider.delete", { provider_id: providerId });
export const llmTest = (c: BackendClient, providerId: string) => c.callTool("provider.test", { provider_id: providerId }, 70);
export const exportData = (
  c: BackendClient, project: string,
  options: { minimal: boolean; output_path: string; output_format: "json" | "yaml" | "markdown" },
) => c.callTool("project.export", {
  project,
  minimal: options.minimal,
  include_identity: !options.minimal,
  output_path: options.output_path,
  output_format: options.output_format,
});
