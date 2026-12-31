import type {Copy} from "./pageContract.js";

const labels = {
 governance_snapshot:{en:"Governance snapshot",zh:"治理快照"},
 completion_gate:{en:"Completion check",zh:"交付检查"},
 decision_required:{en:"Decision needed",zh:"等待决定"},
 decision_resumed:{en:"Resumed after decision",zh:"决定后已继续"},
 user_decision_requested:{en:"Asked for a decision",zh:"已请求用户决定"},
 user_decision_received:{en:"Decision received",zh:"已收到用户决定"},
 context_compaction_requested:{en:"Context compaction requested",zh:"已请求压缩上下文"},
 context_compaction_completed:{en:"Context compacted",zh:"上下文已压缩"},
 context_compaction_failed:{en:"Context compaction failed",zh:"上下文压缩失败"},
 context_window_action:{en:"Context window adjustment",zh:"上下文窗口调整"},
 context_window_exceeded:{en:"Context window exceeded",zh:"超出上下文窗口"},
 task_bundle_delegated:{en:"Task group delegated",zh:"已委派一组任务"},
 agent_dag_admitted:{en:"Agent dependencies accepted",zh:"进程依赖检查通过"},
 agent_dag_admission_failed:{en:"Agent dependency check failed",zh:"进程依赖检查未通过"},
 deadline_extended:{en:"Deadline extended",zh:"已延长时限"},
 repository_scope_blocked:{en:"Repository scope blocked",zh:"超出仓库范围，已拦截"},
 repository_scope_warning:{en:"Repository scope warning",zh:"仓库范围提醒"},
 session_recovery_blocked:{en:"Recovery blocked",zh:"会话恢复受阻"},
 session_recovery_resumed:{en:"Session resumed",zh:"会话已恢复"},
 session_recovery_failed:{en:"Recovery failed",zh:"会话恢复失败"},
 session_recovery_discarded:{en:"Recovery discarded",zh:"已放弃恢复会话"},
 storage_health:{en:"Storage health",zh:"存储健康状况"},
 worktree_leased:{en:"Worktree reserved",zh:"已分配工作树"},
 worktree_sealed:{en:"Worktree sealed",zh:"工作树已封存"},
 worktree_promoted:{en:"Worktree changes promoted",zh:"已接收工作树变更"},
 worktree_cleanup_failed:{en:"Worktree cleanup failed",zh:"清理工作树失败"},
 worktree_unavailable:{en:"Worktree unavailable",zh:"工作树不可用"},
 policy_check_result:{en:"Policy check",zh:"策略检查"},
 governance_drift:{en:"Governance drift",zh:"治理偏差"},
 governance_lesson:{en:"Governance lesson",zh:"治理经验"},
 workspace_state_snapshot:{en:"Workspace snapshot",zh:"工作区快照"},
 rejection:{en:"Rejection",zh:"拒绝记录"},
 integrity_warning:{en:"Integrity warning",zh:"完整性提醒"},
 governance_synced:{en:"Governance synchronized",zh:"治理信息已同步"},
 governance_pushed:{en:"Governance pushed",zh:"治理信息已推送"},
 governance_dissolved:{en:"Governance removed",zh:"治理已解除"},
 trace:{en:"Runtime trace",zh:"运行记录"},
 history:{en:"History",zh:"历史记录"},
 provider_phase:{en:"Model request phase",zh:"模型请求阶段"},
 admission:{en:"Admission",zh:"任务准入"},
 turn_boundary:{en:"Turn boundary",zh:"轮次交界"},
 error:{en:"Error",zh:"错误"},
 critical:{en:"Critical",zh:"严重"},
 alert:{en:"Alert",zh:"告警"},
 warn:{en:"Warning",zh:"警告"},
 info:{en:"Info",zh:"信息"},
 success:{en:"Succeeded",zh:"成功"},
 failure:{en:"Failed",zh:"失败"},
 pass:{en:"Passed",zh:"通过"},
 fail:{en:"Failed",zh:"失败"},
 allowed:{en:"Allowed",zh:"允许"},
 denied:{en:"Denied",zh:"拒绝"},
 lesson_triggers:{en:"Lesson triggers",zh:"经验触发"},
 identity_integrity:{en:"Project identity",zh:"项目标识完整性"},
 contract_drift:{en:"Contract drift",zh:"契约偏差"},
 dependency_chain:{en:"Dependency chain",zh:"依赖链"},
 resumed:{en:"Resumed",zh:"已恢复"},
 closing:{en:"Closing",zh:"收尾中"},closeout_failed:{en:"Save failed",zh:"收尾失败"},
 self_execute:{en:"Main process",zh:"主进程执行"},delegate:{en:"Delegate",zh:"委派"},
 continue_worker:{en:"Continue owner",zh:"原负责人续办"},undecided:{en:"Undecided",zh:"待决定"},

 worker:{en:"Worker",zh:"执行子进程"},reviewer:{en:"Reviewer",zh:"审查子进程"},supervisor:{en:"Main process",zh:"主进程"},
 waiting:{en:"Waiting",zh:"等待中"},recovering:{en:"Recovering",zh:"恢复中"},resume_available:{en:"Resume available",zh:"可恢复"},
 timed_out:{en:"Timed out",zh:"超时"},orphaned:{en:"Orphaned",zh:"失去关联"},killed:{en:"Stopped",zh:"已停止"},
 warning:{en:"Warning",zh:"警告"},degraded:{en:"Degraded",zh:"降级"},initializing:{en:"Initializing",zh:"初始化中"},
 shared_workspace:{en:"Shared workspace",zh:"共享工作区"},isolated:{en:"Isolated worktree",zh:"独立工作树"},
 action:{en:"Action",zh:"执行任务"}, answer:{en:"Answer",zh:"问答"}, development:{en:"Development",zh:"开发"},
 review:{en:"Review",zh:"审阅"}, research:{en:"Research",zh:"研究"}, Task:{en:"Task",zh:"任务"},
 scheduled:{en:"Scheduled",zh:"已安排"},executing:{en:"Executing",zh:"执行中"},
 preview:{en:"Preview",zh:"预览"},recovery_required:{en:"Recovery required",zh:"需要恢复"},
 completed:{en:"Completed",zh:"已完成"}, complete:{en:"Complete",zh:"已完成"},
 running:{en:"Running",zh:"运行中"}, pending:{en:"Pending",zh:"待处理"},
 proposed:{en:"Proposed",zh:"提案"},adopted:{en:"Adopted",zh:"已采用"},rejected:{en:"Rejected",zh:"已拒绝"},
 candidate:{en:"Candidate",zh:"候选"},pending_adoption:{en:"Pending adoption",zh:"采用待对账"},merged:{en:"Merged",zh:"已合并"},
 reviewing:{en:"Reviewing",zh:"审阅中"},rework:{en:"Return to execution",zh:"返回执行"},approved:{en:"Approved",zh:"审阅通过"},
 changes_required:{en:"Changes required",zh:"需要修改"},needs_review:{en:"Needs review",zh:"待修订"},inspect_required:{en:"Inspection required",zh:"需要核对"},
 withdrawn:{en:"Withdrawn",zh:"已撤回"},resolved:{en:"Resolved",zh:"已解决"},acknowledged:{en:"Acknowledged",zh:"已解释"},
 processed:{en:"Processed",zh:"已处理"},discarded:{en:"Discarded",zh:"已丢弃"},unknown:{en:"Unknown",zh:"结果不明"},
 saved:{en:"Saved",zh:"已保存"},pending_activation:{en:"Pending activation",zh:"待生效"},activating:{en:"Activating",zh:"生效中"},
 ready:{en:"Ready",zh:"就绪"},suspended:{en:"Suspended",zh:"已暂停"},retiring:{en:"Retiring",zh:"卸载中"},detached:{en:"Detached",zh:"已卸载"},
 awaiting_user:{en:"Awaiting user",zh:"等待用户"}, blocked:{en:"Blocked",zh:"受阻"},
 cancelling:{en:"Cancelling",zh:"正在取消"},
 failed:{en:"Failed",zh:"失败"}, cancelled:{en:"Cancelled",zh:"已取消"},
 incomplete:{en:"Incomplete",zh:"未完成"}, archived:{en:"Archived",zh:"已归档"}, active:{en:"Active",zh:"可用"},
 "no completion record":{en:"No completion record",zh:"未记录结束"},
 "rolled back":{en:"Rolled back",zh:"已回滚"}, "blocked / failed":{en:"Blocked / failed",zh:"被拦截 / 失败"},
 current:{en:"Current",zh:"当前有效"}, stale:{en:"Stale",zh:"可能过时"},
 "Completion protocol":{en:"Completion protocol",zh:"完成与交付规则"},
 "Task mechanism and maintenance":{en:"Task mechanism and maintenance",zh:"任务机制与维护"},
 "Interaction contract":{en:"Interaction contract",zh:"交互约定"},
 "Adaptive routing":{en:"Adaptive routing",zh:"自适应路由"},
 "Base identity":{en:"Base identity",zh:"基本身份"},
 "Behavior and delivery standard":{en:"Behavior and delivery standard",zh:"行为与交付标准"},
 "Role and authority":{en:"Role and authority",zh:"角色与权限"}, Capabilities:{en:"Capabilities",zh:"能力"},
 "Delegation economy":{en:"Delegation economy",zh:"委派预算"},
 "Source authority":{en:"Source authority",zh:"来源权威"},
 "Tool use and feedback":{en:"Tool use and feedback",zh:"工具使用与反馈"},
 "Implementation safety":{en:"Implementation safety",zh:"实施安全"},
 "User collaboration protocol":{en:"User collaboration protocol",zh:"用户协作协议"},
 "Agent relationship and communication protocol":{en:"Agent relationship and communication protocol",zh:"进程关系与通信协议"},
 "Runtime environment":{en:"Runtime environment",zh:"运行环境"},
 "Task contract":{en:"Task contract",zh:"任务契约"},
 "Project governance context":{en:"Project governance context",zh:"项目治理上下文"},
 "Prompt":{en:"Prompt",zh:"提示词"}, "Prompt framing":{en:"Prompt framing",zh:"提示词包装"},
 "Tool results":{en:"Tool results",zh:"工具结果"}, "Tool schemas":{en:"Tool schemas",zh:"工具定义"},
 "Context checkpoints":{en:"Context checkpoints",zh:"上下文检查点"},
 "Host steering":{en:"Host steering",zh:"宿主引导"},
 "User conversation":{en:"User conversation",zh:"用户对话"}, "Assistant conversation":{en:"Assistant conversation",zh:"助手对话"},
 "Other history":{en:"Other history",zh:"其他历史"},
 "Provider continuation":{en:"Provider continuation",zh:"模型接口续接"},
 "Runtime context updates":{en:"Runtime context updates",zh:"运行态上下文"},
 "Pending tool catalog":{en:"Pending tool catalog",zh:"待装配工具目录"},
 "Provider overhead":{en:"Provider overhead",zh:"模型接口额外用量"},
} satisfies Record<string,Copy>;
export function label(value:unknown,t:(value:Copy)=>string):string {
 const key=String(value??"");
 return Object.hasOwn(labels,key)?t(labels[key as keyof typeof labels]):key;
}

/** A completed model response remains provisional until Host closeout succeeds. */
export function processDisplayStatus(process: {status: string; closeout_state?: string}): string {
 if (process.closeout_state === "failed") return "closeout_failed";
 if (process.closeout_state === "pending") return "closing";
 return process.status;
}
import type {MaintainedAsset} from "../hooks/useLoopData.js";

export function assetMaintenanceLabel(asset: MaintainedAsset, t: (value: {en:string;zh:string})=>string): string {
 const owner=asset.owner==="project"?t({en:"Main process",zh:"主进程"})
  :asset.owner_name && asset.owner_name!==asset.owner && asset.owner_name!==asset.process_id
    ?asset.owner_name:t({en:"Subprocess",zh:"子进程"});
 const execution=asset.execution_active?t({en:"Executing",zh:"执行中"}):t({en:"Dormant",zh:"休眠"});
 const work=asset.work_state==="offered"?t({en:"Work offered",zh:"待接单"})
  :asset.work_state==="unaccepted"?t({en:"Work unaccepted",zh:"未接单"})
  :asset.work_state==="accepted"?t({en:"Work accepted",zh:"已接单"})
  :asset.work_state==="delivered"?t({en:"Work delivered",zh:"已交付"})
  :asset.work_state==="needs_reassignment"?t({en:"Work awaiting reassignment",zh:"待重新派工"}):"";
 return [owner,execution,work,
  asset.queued_notices?t({en:`${asset.queued_notices} queued`,zh:`${asset.queued_notices} 条待投递` }):"",
  asset.delivered_notices?t({en:`${asset.delivered_notices} delivered`,zh:`${asset.delivered_notices} 条已送达` }):"",
  asset.transfer_pending?t({en:"Transfer awaiting acceptance",zh:"移交待接任"}):"",
 ].filter(Boolean).join(" · ");
}
