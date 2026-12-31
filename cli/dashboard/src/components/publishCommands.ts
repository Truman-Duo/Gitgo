import type {PublishItem} from "../backend/publish.js";
import type {Suggestion} from "./CommandBar.js";
import type {Copy} from "../ui/pageContract.js";

type Definition = {name: string; title: Copy; action?: string; stable?: boolean};
const definitions: Definition[] = [
  {name:"help",title:{en:"Help",zh:"帮助"}},
  {name: "prepare", title: {en: "Prepare a fixed candidate", zh: "准备固定候选"}},
  {name: "formal", title: {en: "Prepare Formal integration", zh: "准备正式整理"}},
  {name: "combine", title: {en: "Combine candidates", zh: "组合多个候选"}},
  {name: "settings", title: {en: "Publish settings", zh: "发布设置"}},
  {name: "refresh", title: {en: "Read current state", zh: "刷新实际状态"}},
  {name: "account", title: {en: "Manage platform accounts", zh: "管理平台账户"}},
  ...([ ["plan", "Edit the handoff plan", "调整接手计划"], ["revise", "Revise the formal plan", "修订正式计划"], ["adopt", "Take over for rework", "接手继续完善"],
    ["reconcile", "Check the previous result", "核对未知结果"], ["verify", "Run checks", "运行检查"], ["execute", "Execute the prepared plan", "执行已准备计划"],
    ["pause", "Request a pause", "请求暂停"], ["resume", "Resume workflow", "恢复流程"], ["migrate", "Migrate legacy record", "迁移旧记录"],
    ["decide", "Review the fixed candidate", "审阅固定候选"], ["work", "Return for rework", "返回加工"], ["package", "Prepare a version package", "准备版本包"],
    ["export", "Export assets", "导出产物"], ["release", "Prepare distribution", "准备分发"], ["tag", "Prepare a version tag", "准备版本标签"],
    ["download", "Download and verify", "下载并校验"], ["branch", "Manage branches", "分支生命周期"] ] as const)
    .map(([name, en, zh]) => ({name, action: name, title: {en,zh}})),
  ...([ ["remote", "Read from the platform", "查看平台对象"], ["search", "Search the platform", "搜索平台对象"], ["edit", "Draft an edit", "准备对象编辑草稿"],
    ["state", "Draft a status change", "准备状态变更草稿"], ["comment-edit", "Draft a comment edit", "准备评论编辑草稿"], ["reply", "Draft a reply", "准备回复草稿"],
    ["followup", "Record follow-up", "记录后续处理"], ["comment", "Draft a comment", "准备评论草稿"], ["review", "Draft a review", "准备审查草稿"],
    ["issue", "Draft an issue", "准备问题草稿"], ["pull", "Draft a pull request", "准备合并请求草稿"], ["platform-more", "Next platform page", "下一页平台对象"] ] as const)
    .map(([name, en, zh]) => ({name, action: "collaborate", title: {en,zh}})),
  ...([ ["link", "link_task", "Link an existing task", "关联现有任务"], ["import", "import_package", "Import a package", "导入版本包"],
    ["share", "share", "Prepare a snapshot with /share remote", "准备共享快照：/share 远端名"], ["share-refresh", "share", "Refresh a snapshot with /share-refresh remote", "刷新共享观察：/share-refresh 远端名"],
    ["share-send", "share_publish", "Send the prepared snapshot", "发送已准备共享快照"], ["share-reconcile", "share_reconcile", "Check snapshot delivery", "核对共享发送结果"],
    ["send", "collaborate_send", "Send a draft with /send draft-id", "发送指定草稿：/send 草稿ID"],
    ["platform-reconcile", "collaborate_reconcile", "Check delivery with /platform-reconcile draft-id", "核对草稿发送：/platform-reconcile 草稿ID"],
    ["distribution-reconcile", "distribution_reconcile", "Check distribution results", "核对版本分发结果"],
    ["branch-apply", "branch_apply", "Apply the reviewed branch plan", "执行已审阅的分支计划"], ["branch-reconcile", "branch_reconcile", "Check branch changes", "核对分支操作结果"],
    ["run", "run", "Run a sequence, e.g. /run verify execute", "指定连续步骤，例如 /run verify execute"] ] as const)
    .map(([name, action, en, zh]) => ({name, action, title: {en,zh}})),
  {name: "history", stable: true, title: {en: "Git branch graph and diff", zh: "Git 分支图与差异"}},
  {name: "preview", stable: true, title: {en: "Combined changes in the prepared plan", zh: "查看已准备的组合变更"}},
  {name: "flow", stable: true, title: {en: "Role flow and processing steps", zh: "三角色流转与处理步骤"}},
  {name: "task", stable: true, title: {en: "Open linked task", zh: "查看关联任务"}},
  {name: "shared", stable: true, title: {en: "Read saved shared facts", zh: "查看共享事实"}},
  {name: "shared-more", stable: true, title: {en: "Next shared page", zh: "下一页共享事实"}},
];

export function publishOperationTitle(mode:string):Copy{
  if(mode==="release_plan")return {en:"Release plan",zh:"发布计划"};
  if(mode==="signing")return {en:"Signing key",zh:"签名密钥"};
  return definitions.find(d=>d.name===mode.replaceAll("_","-"))?.title??{en:"Publish",zh:"发布"};
}

export type PublishCommandContext = {item?: PublishItem; busy?: boolean; more?: boolean; retry?: boolean};
/** Discovery and dispatch admission share the same live backend action projection.
 * This is an interaction guard; the backend remains the authorization authority. */
export function publishCommands(context: PublishCommandContext): Definition[] {
  if (context.busy) return definitions.filter(row => ["help","pause", "refresh"].includes(row.name));
  const rows = definitions.filter(row => (!row.stable || context.item?.identity_kind === "stable_item")
    && (!row.action || context.item?.allowed_actions?.includes(row.action))
    && (row.name !== "task" || Boolean(context.item?.task_links?.length)));
  if (context.more) rows.push({name: "more", title: {en: "Next item page", zh: "下一页事项"}});
  const preview = rows.findIndex(row => row.name === "preview");
  if (preview >= 0 && !(context.item?.plan?.tree_oid || context.item?.plan?.conflict_preview_tree)) rows.splice(preview, 1);
  if (context.retry) rows.push({name: "retry", title: {en: "Retry saved request", zh: "复用原请求重试"}});
  return rows;
}

export function publishSuggestions(context: PublishCommandContext, query: string, t: (copy: Copy) => string): Suggestion[] {
  if (!query.startsWith("/")) return [];
  return publishCommands(context).filter(row => ("/" + row.name).startsWith(query.trim()))
    .sort((a, b) => Number("/" + b.name === query.trim()) - Number("/" + a.name === query.trim()))
    .map(row => ({label: "/" + row.name, description: t(row.title), inputMode: "fill"}));
}
