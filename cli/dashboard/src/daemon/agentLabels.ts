import type { ProcessInfo } from "../hooks/useLoopData.js";
import type { Copy } from "../ui/pageContract.js";

type ExecutionIdentity = {process_id?: string; role?: unknown; temporary_subagent?: unknown};

export function isTemporarySubagent(event: ExecutionIdentity): boolean {
  return event.role === "subagent" || event.temporary_subagent === true;
}

export function childActorLabel(event: ExecutionIdentity, rootProcessId: string): string | undefined {
  if (isTemporarySubagent(event)) return "Subagent";
  if (rootProcessId && event.process_id && event.process_id !== rootProcessId) return "Subprocess";
  return undefined;
}

export function actorLabelCopy(label: string): Copy {
  if (label === "Subagent") return {en:label,zh:"子代理"};
  if (label === "Subprocess") return {en:label,zh:"子进程"};
  return {en:label,zh:label};
}

export function promotionSource(event: {promotion?: unknown; promotion_source?: unknown},
  knownSubagents?: ReadonlySet<string>,
): "subagent" | "subprocess" | "mixed" | "unknown" {
  const source = event.promotion_source;
  if (source === "subagent" || source === "subprocess" || source === "mixed") return source;
  // Older captures carry the helper identity on each child event. A promotion
  // event itself belongs to the parent, so use its actual contributing IDs.
  const promotion = event.promotion as {process_ids?: unknown} | undefined;
  const ids = promotion?.process_ids;
  if (knownSubagents && Array.isArray(ids)) {
    const helpers = ids.filter(id => typeof id === "string" && knownSubagents.has(id)).length;
    if (helpers > 0) return helpers === ids.length ? "subagent" : "mixed";
    if (ids.length) return "subprocess";
  }
  return "unknown";
}

/** Human label is presentation only; routing always uses full backend identity. */
export function agentLabel(process: ProcessInfo, t:(copy:Copy)=>string=copy=>copy.en): string {
  if (process.display_name && process.display_name !== process.process_id) return process.display_name;
  if (process.actor_kind === "supervisor") return t({en:"Main process",zh:"主进程"});
  if (process.actor_kind === "reviewer" || process.role === "reviewer") return t({en:"Reviewer",zh:"审查子进程"});
  if (process.role && !["worker","executor","subagent"].includes(process.role)) return process.role;
  return t({en:"Subprocess",zh:"子进程"});
}
/** Human names on project views. Number only collisions, including names
 * assigned by a user. References and actions still use full process IDs. */
export function processNames(processes:Record<string,ProcessInfo>,t:(copy:Copy)=>string) {
  const entries=Object.values(processes).map(process=>({
    id:process.process_id,name:agentLabel(process,t),at:process.created_at || "",
  })).sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id));
  const totals=new Map<string,number>(),seen=new Map<string,number>();
  for(const {name} of entries) totals.set(name,(totals.get(name) || 0)+1);
  return new Map(entries.map(({id,name})=>{
    const n=(seen.get(name)||0)+1;
    seen.set(name,n);
    return [id,totals.get(name)!>1 ? `${name} (${n})` : name];
  }));
}

/** Matches task maintenance: ended or recovering tasks cannot take a new change. */
export function hasLiveTask(p: ProcessInfo): boolean {
  return ["running", "waiting", "awaiting_user"].includes(p.status);
}

export function runningWorkers(processes: Record<string, ProcessInfo>): ProcessInfo[] {
  return Object.values(processes).filter(p => Boolean(p.parent_id)
    && p.actor_kind !== "supervisor" && ["running", "waiting"].includes(p.status))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}
