import type {Copy} from "../ui/pageContract.js";
import type {PublishItem} from "../backend/publish.js";

type Translate=(value:Copy)=>string;

export const NODE_NAMES: Record<string, Copy> = {
  record: {en: "Record", zh: "记录"}, verify: {en: "Verify", zh: "核对"},
  integrate: {en: "Integrate", zh: "合入"}, push: {en: "Push", zh: "推送"},
  collaborate: {en: "Discussion", zh: "协作"}, distribute: {en: "Version delivery", zh: "版本交付"}, branches: {en: "Branches", zh: "分支"},
};
export const REASONS: Record<string, Copy> = {
  PUBLISH_DISTRIBUTION_PENDING: {en: "Build or delivery has an unconfirmed result. /distribution-reconcile checks the saved operation.", zh: "构建或交付结果待确认，/distribution-reconcile 核对已保存操作。"},
  PUBLISH_BRANCH_RESULT_UNVERIFIED: {en: "Branch change is awaiting observation. /branch-reconcile does not repeat the write.", zh: "分支变更待核对；/branch-reconcile 不会重复写入。"},
  PUBLISH_DISTRIBUTION_RECORDED: {en: "The item records each version, delivery target and verification result separately.", zh: "事项分别保存版本、交付目标与核验结果。"},
  PUBLISH_COLLABORATION_RECORDED: {en: "Saved platform observations and drafts are available. Sending requires an explicit action.", zh: "可查看已保存的平台观察与草稿；发送需明确操作。"},
  PUBLISH_BRANCH_RECORDED: {en: "Retention and lifecycle results are recorded separately from integration.", zh: "分支保留与生命周期结果单独记录。"},
  PUBLISH_LEGACY_HISTORY_OBSERVED: {en: "The historical record is backed up. Its candidate matches the target content; prior checks and remote publication remain unverified.", zh: "历史记录已备份。候选与目标内容相同；旧检查及远端发布结果仍未核实。"},
  PUBLISH_SHARED_RESULT_UNVERIFIED: {en: "Shared metadata result is uncertain. Use /share-reconcile.", zh: "共享元数据结果尚未确认，请 /share-reconcile 核对。"},
  PUBLISH_COLLABORATION_RESULT_UNVERIFIED: {en: "Platform result is uncertain. Use /platform-reconcile followed by the draft ID.", zh: "平台结果尚未确认，请 /platform-reconcile 草稿ID 核对。"},
  PUBLISH_MERGE_CONFLICT: {en: "The combined result has conflicts. /revise after resolving them, or /work to assign repair work.", zh: "组合结果存在冲突。解决后 /revise，或 /work 指定负责人接手修复。"},
  FORMAL_TEST_REQUIRED: {en: "Final tree prepared. /verify runs the selected tests in isolation.", zh: "已准备最终内容树。/verify 在隔离环境运行指定测试。"},
  FORMAL_CHECKS_FAILED: {en: "Formal checks failed. Fix and /revise, then verify again.", zh: "正式检查失败。修复后 /revise 重新准备，再运行检查。"},
  FORMAL_READY: {en: "Selected checks passed. Review the plan before /execute updates the local formal branch.", zh: "指定检查通过。请先核对计划，再用 /execute 更新本地正式分支。"},
  FORMAL_INTEGRATED: {en: "Local Formal result observed. Remote publication is still pending.", zh: "已核对本地 Formal 结果。远端发布仍待完成。"},
  CHECK_OPERATION_INCOMPLETE: {en: "Use /pause to stop this check, or /reconcile to recover an interrupted check.", zh: "可用 /pause 停止检查；检查中断后用 /reconcile 核对并恢复。"},
  PUBLISH_RUN_QUEUED: {en: "Queued. /pause stops the remaining steps.", zh: "已排队。/pause 停止后续步骤。"},
  PUBLISH_RUN_RUNNING: {en: "Running the authorized steps. /pause stops further work.", zh: "正在推进已授权步骤。/pause 停止后续操作。"},
  PUBLISH_RUN_STOPPING: {en: "Stopping after the active operation is retired.", zh: "正在停止，等待当前操作结束和资源清理。"},
  PUBLISH_RUN_RECONCILIATION_REQUIRED: {en: "Interrupted run. /reconcile observes saved effects without replay.", zh: "连续任务中断。/reconcile 核对已记录效果，不重复执行。"},
  LEGACY_IMPORTED: {en: "Handed off to a stable item; retained here as a historical observation.", zh: "已交接到稳定事项，此处保留历史观察。"},
  PUBLISH_REVIEW_REWORK: {en: "Rework requested. Read the review before integration.", zh: "审阅要求返工，请先查看审阅说明。"},
  PUBLISH_REVIEW_DEFER: {en: "Review deferred this candidate. Integration awaits a new decision.", zh: "审阅已暂缓此候选，合入前需要新的决定。"},
  PAUSE_PENDING: {en: "Pause requested. Waiting for the check and sandbox cleanup to finish.", zh: "已请求暂停，正在等待检查退出与沙箱清理。"},
  PUBLISH_PAUSED: {en: "Paused. /resume enables the next explicit action; it does not start tests or integrate.", zh: "已暂停。/resume 恢复操作入口，之后可明确执行检查或合入。"},
  FIXED_CANDIDATE: {en: "Source commit, base and tree are pinned.", zh: "已固定源提交、基点和内容树。"},
  BOUNDED_CHECKS_ONLY: {en: "Git whitespace check only. Full project verification is still required.", zh: "目前仅执行 Git 空白检查，项目完整验证仍待完成。"},
  CANDIDATE_PREPARED: {en: "Review the candidate, target and owner; /adopt creates the new work branch.", zh: "核对候选、目标与负责人后，可用 /adopt 创建新工作分支。"},
  CHECKS_STALE_PREPARE_REQUIRED: {en: "The target changed. Use /revise to prepare fresh evidence before adopting.", zh: "目标已变化，请用 /revise 重新准备证据后再接手。"},
  CHECKS_FAILED_ADOPTION_AVAILABLE: {en: "Checks failed. Record an owner and remaining work before adopting.", zh: "检查失败。记录接手负责人和剩余工作后仍可接手。"},
  ADOPTED_REWORK_REQUIRED: {en: "Work branch observed. Continue the remaining work; Formal has not been accepted.", zh: "已核对工作分支。继续处理剩余工作；尚未正式接纳。"},
  OPERATION_RECONCILIATION_REQUIRED: {en: "The operation needs reconciliation. /reconcile observes the branch without repeating the write.", zh: "操作结果待核对。/reconcile 只观察分支，不重复写入。"},
  FORMAL_NOT_ACCEPTED: {en: "Adoption does not accept Formal, resolve issues or publish externally.", zh: "接手不会标记正式通过、关闭问题或对外发布。"},
  LEGACY_RECORD_ONLY: {en: "Saved metadata; inspect the recorded flags below.", zh: "这是保存的历史记录，可查看下方原有标志。"},
  LEGACY_CANDIDATE_UNBOUND: {en: "Source commit and target ref must be verified before continuing.", zh: "继续前需要核对固定源提交与目标引用。"},
  RESULT_OID_UNRECORDED: {en: "The resulting Git commit was not recorded; integration is unverified.", zh: "未记录实际结果提交，合入结果尚待核对。"},
  REMOTE_RESULT_UNVERIFIED: {en: "The remote result has not been verified.", zh: "远端结果尚待核对。"},
};
export const STATES: Record<string, Copy> = {
  queued:{en:"Queued",zh:"排队中"}, running:{en:"Running",zh:"运行中"}, completed:{en:"Completed",zh:"已完成"},
  observed:{en:"Observed",zh:"已核对"}, unknown:{en:"Unknown",zh:"未知"}, ready:{en:"Ready",zh:"就绪"},
  pending:{en:"Pending",zh:"待处理"}, blocked:{en:"Blocked",zh:"受阻"}, cancelled:{en:"Cancelled",zh:"已取消"},
  committed:{en:"Applied",zh:"已生效"}, not_committed:{en:"Not applied",zh:"未生效"}, ambiguous:{en:"Unconfirmed",zh:"尚未确认"},
  draft:{en:"Draft",zh:"草稿"}, sending:{en:"Sending",zh:"发送中"}, sent:{en:"Sent",zh:"已发送"},
  opened:{en:"Open",zh:"开放中"},closed_by_user:{en:"Closed by author",zh:"作者已关闭"},
  approved:{en:"Approved",zh:"已通过"},commented:{en:"Commented",zh:"已评论"},changes_requested:{en:"Changes requested",zh:"已要求修改"},
  open:{en:"Open",zh:"开放中"}, closed:{en:"Closed",zh:"已关闭"}, merged:{en:"Merged",zh:"已合并"},
  resolved:{en:"Resolved",zh:"已解决"}, clean:{en:"Clean",zh:"无冲突"}, pending_review:{en:"Awaiting review",zh:"待审阅"},
  accept:{en:"Accept",zh:"接纳"}, rework:{en:"Rework",zh:"返工"}, defer:{en:"Defer",zh:"暂缓"},
  recorded: {en: "Recorded", zh: "已记录"}, needs_reconciliation: {en: "Needs verification", zh: "待核对"},
  unverified: {en: "Unverified", zh: "未验证"},
  prepared: {en: "Prepared", zh: "已准备"}, failed: {en: "Failed", zh: "失败"},
  conflicted: {en: "Conflicts", zh: "存在冲突"},
  passed: {en: "Passed", zh: "通过"}, executing: {en: "Awaiting reconciliation", zh: "等待核对"},
  adopted: {en: "Adopted", zh: "已接手"},
  integrated: {en: "Integrated locally", zh: "已本地合入"}, checking: {en: "Checking", zh: "检查中"},
  stale: {en: "Stale", zh: "已失效"},
  pausing: {en: "Pausing", zh: "暂停中"}, paused: {en: "Paused", zh: "已暂停"},
};

export const reviewChoices:Record<string,Copy>={
  COMMENT:{en:"Comment",zh:"评论"},APPROVE:{en:"Approve",zh:"通过"},REQUEST_CHANGES:{en:"Request changes",zh:"要求修改"},
};
const draftTypes:Record<string,Copy>={
  comment:{en:"Comment",zh:"评论"},review:{en:"Review",zh:"审查"},reply:{en:"Reply",zh:"回复"},state:{en:"Status change",zh:"状态变更"},
  edit:{en:"Edit",zh:"修改内容"},comment_edit:{en:"Edit comment",zh:"修改评论"},issue:{en:"Issue",zh:"问题"},pull:{en:"Pull request",zh:"合并请求"},
};
export function draftTitle(t:Translate,draft:{kind:string;decision?:string;state?:string}){
  const name=t(draftTypes[draft.kind]??{en:"Draft",zh:"草稿"});
  if(draft.kind==="review"&&draft.decision&&reviewChoices[draft.decision])return name+" · "+t(reviewChoices[draft.decision]!);
  if(draft.kind==="state"&&draft.state)return name+" · "+publishState(t,draft.state);
  return name;
}
const ROLES:Record<string,Copy>={
  workspace:{en:"Workspace",zh:"工作区"},trial:{en:"Trial",zh:"试验"},formal:{en:"Formal",zh:"正式"},
};
const METHODS:Record<string,Copy>={
  squash:{en:"Squash",zh:"压成一条提交"},ff:{en:"Fast-forward",zh:"快进"},
  merge:{en:"Merge",zh:"合并"},rebase:{en:"Rebase",zh:"变基"},
  cherry_pick:{en:"Cherry-pick",zh:"逐条摘取提交"},partial:{en:"Selected paths",zh:"仅选定文件"},
};
const steps:Record<string,Copy>={
  ...NODE_NAMES, formal:{en:"Local integration",zh:"本地合入"},execute:{en:"Execute",zh:"执行"},
  adopt:{en:"Adopt",zh:"接手"},work:{en:"Work branch",zh:"工作分支"},package:{en:"Package",zh:"打包"},
  plugin_completion:{en:"Completion plugins",zh:"完成插件"},share:{en:"Share",zh:"共享"},
};
const printable=(value:string)=>value.replace(/[\x00-\x1f\x7f-\x9f]/g," ");
const translate=(t:Translate,table:Record<string,Copy>,value:string)=>
  Object.hasOwn(table,value)?t(table[value]!):printable(value);
export const publishState=(t:Translate,value:string)=>translate(t,STATES,value);
export const publishRole=(t:Translate,value:string)=>translate(t,ROLES,value);
export const publishMethod=(t:Translate,value:string)=>translate(t,METHODS,value);
export const publishStep=(t:Translate,value:string)=>translate(t,steps,value);
export function publishHead(t:Translate,head:string){
  if(head.startsWith("formal_operation:")||head==="formal")return t({en:"Local formal Git",zh:"本地正式 Git"});
  if(head==="workspace")return t({en:"Process Git",zh:"过程 Git"});
  if(/^contribution:\d+$/.test(head))return t({en:"Contribution",zh:"候选来源"})+" "+head.split(":")[1];
  return t({en:"Fixed candidate",zh:"固定候选"});
}
export function summaryCommit(value:string){
  return /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(value)?value.slice(0,12):value;
}
export function sourceLabel(ref:string,oid:string){
  const short=summaryCommit(oid);
  return !ref || ref===oid ? short : printable(ref)+" @ "+short;
}

// Successful verification produces evidence, not a Git object. Only display
// an operation once and never infer an integration from a missing object ID.
export function operationSummary(item:PublishItem,op:NonNullable<PublishItem["operations"]>[number],t:Translate){
  if(!op.result_oid && item.evidence?.some(e=>e.id===op.id))return "";
  const type=op.kind?publishStep(t,op.kind):t({en:"Operation",zh:"操作"});
  const state=op.state==="cleanup_pending" ? t({en:"Cleanup pending",zh:"待清理"})
    :op.state==="intent"?t({en:"Awaiting verification",zh:"等待核对"})
    :publishState(t,op.state);
  const outcome=op.outcome ? publishState(t,op.outcome) : state;
  const suffix=op.binding&&item.binding&&op.binding!==item.binding ? " · "+t(STATES.stale!) : "";
  return type+" · "+outcome+(op.result_oid?" · "+printable(op.result_oid):"")+suffix;
}
