import {permissionPresentation,searchChange} from "./permissionPresentation.js";
import type {PendingDecision} from "../types.js";
import type {Copy} from "./pageContract.js";

type TextField = "label" | "description" | "principle" | "immediate_effect" | "downstream_effect" | "risks" | "reversibility";
type Fields = Partial<Record<TextField, Copy>>;
type Translate = (copy: Copy) => string;

// Match the Host owner across hydration, worker navigation and project switches.
export function decisionKey(decision?: PendingDecision | null) {
  return decision ? "decision:" + JSON.stringify([decision.task_id, decision.process_id, decision.decision_id]) : "";
}

// The Host supplies the absolute deadline. A client may disable an option
// early, but it can never re-enable a grant rejected by the Host.
export function approvalTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(value)) return;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function unavailableApproval(decision?: PendingDecision | null, now?: number) {
  if (decision?.kind !== "permission") return undefined;
  const reason = decision.display_context?.approval_unavailable;
  if (reason === "read_binding_lost" || reason === "expired") return reason;
  // Only live views and input handlers supply a clock. History retains the
  // facts known at the time of the decision.
  if (now === undefined) return undefined;
  const end = approvalTime(decision.permission_request?.expires_at);
  return end !== undefined && end <= now ? "expired" : undefined;
}

function approvalDeadline(value: unknown): string | undefined {
  const ms = approvalTime(value);
  if (ms === undefined) return;
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const local = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(":");
  const zone = two(Math.floor(Math.abs(offset) / 60)) + ":" + two(Math.abs(offset) % 60);
  return local + " " + time + " UTC" + (offset >= 0 ? "+" : "-") + zone;
}

function canCompose(decision?: PendingDecision | null) {
  return Boolean(decision?.allow_free_form
    && !["permission", "manual_execution", "execution_policy"].includes(decision.kind ?? ""));
}

// Preserve Host option numbers. Disabling a stale grant must never turn
// Enter on a previously selected Allow into a different answer.
export function decisionInputOptions(decision?: PendingDecision | null, now = Date.now()) {
  const unavailable = unavailableApproval(decision, now);
  return {
    decisionOptionLabels: decision?.options.map(item => unavailable && item.action !== "deny" ? null : item.label) ?? [],
    decisionAllowFreeForm: canCompose(decision),
  };
}

// Use the Host's effect, never a tool name or wording from the model.
function operationRisk(effect: string, message: string): Copy {
  switch (effect) {
    case "read":
      return {en:"The result may be shared with the current model.",zh:"读取结果可能会提供给当前模型。"};
    case "workspace_write":
      return {en:"This may change files in the workspace.",zh:"工作区中的文件可能被修改。"};
    case "process":
      return {en:"Stopping the program may leave partial results.",zh:"程序中途停止时可能留下部分结果。"};
    case "external_read":
      return {en:"The site may log the request, including the URL and query.",zh:"站点可能记录请求的网址和查询内容。"};
    case "external":
      return {en:"Changes to an external service may be hard to undo.",zh:"外部服务上的更改可能难以撤销。"};
    default:
      return effect
        ? {en:`Unrecognized effect (${effect}). ${message}`,zh:`未识别的操作类型（${effect}）。${message}`}
        : {en:message || "The consequences are unspecified.",zh:message || "原请求没有说明影响。"};
  }
}

const permissionReasons: Record<string, Copy> = {
  task_rule: {en:"The current task execution rules require approval for this call.",zh:"当前任务的执行规则要求对本次调用作出授权决定。"},
  file_read: {en:"This tool requires approval for the displayed file read.",zh:"该工具读取所示文件需要你的授权。"},
  resource_scope: {en:"The target is outside the current project scope and requires explicit approval.",zh:"所示目标超出当前项目范围，需要你的明确授权。"},
  tool_contract: {en:"The tool contract requires approval for the displayed operation.",zh:"该工具要求你对所示操作作出授权决定。"},
  explicit_request: {en:"Gitgo is asking for your approval for the displayed operation.",zh:"Gitgo 请求你授权所示操作。"},
};
const genericPermissionReason: Copy = {
  en:"This operation requires your explicit approval for the displayed tool, resource and scope.",
  zh:"此操作需要你对所示工具、资源和访问范围作出明确授权。",
};

/** Runtime explicitly identifies its fixed templates. A legacy permission
 * contract has a typed request plus its complete known action set. Other
 * ordinary model/user text and unknown evidence remain verbatim. This projection
 * never leaves the renderer or changes the canonical answer/action binding.
 */
export function projectRuntimeDecision(source: PendingDecision, t: Translate, now?: number): PendingDecision {
  // Older Hosts also offered free text on permission cards, but their
  // numbered choices could silently discard any conditions after the label.
  if (source.allow_free_form && !canCompose(source)) source = {...source, allow_free_form: false};
  const legacyPermission = !source.display_template && source.kind === "permission" && source.permission_request
    && source.options.length >= 2 && source.options.length <= 3
    && new Set(source.options.map(option=>option.action)).size === source.options.length
    && source.options.some(option => option.action === "allow_once")
    && source.options.some(option => option.action === "deny")
    && source.options.every(option => ["allow_once", "allow_task", "deny"].includes(option.action || ""));
  const options = (copies: Record<string, Fields>) => source.options.map(option => {
    const fields = copies[option.action || ""];
    if (!fields) return option;
    const result = {...option};
    for (const field of Object.keys(fields) as TextField[]) result[field] = t(fields[field]!);
    return result;
  });
  // Only translate a known Host step. Preserve custom questions and labels.
  if (source.kind === "manual_execution" && !source.display_template && source.question === "Run the next work unit?"
    && source.options.length === 2
    && source.options.some(option => option.action === "run_once" && (option.label === "Run once" || option.label === "run_once"))
    && source.options.some(option => option.action === "skip" && (option.label === "Skip" || option.label === "skip"))) {
    const step=searchChange(source.manual_unit?.tool_name,source.manual_unit?.arguments,t);
    return {...source,
      question:step ? t({en:`Run this step? ${step}`,zh:`是否执行这一步？${step}`})
        : t({en:"Run the next work unit?",zh:"执行下一步工作？"}),
      why_user_must_decide:t({en:"This step is paused. Tool and sandbox permissions still apply.",zh:"工作已暂停，等待你确认这一步。工具权限和沙箱限制仍然生效。"}),
      options:options({run_once:{label:{en:"Run once",zh:"执行这一步"}},skip:{label:{en:"Skip this invocation",zh:"跳过本次调用"}}}),
    };
  }
  if (source.display_template === "task_execution_policy" && source.display_context?.parameters) {
    const summarize = (policy: any) => {
      if (!policy || policy.status === "disabled" || policy.status === "deleted") return t({en:"No active rules",zh:"没有生效规则"});
      const scope = policy.include_children ? t({en:"This task and subtasks",zh:"当前任务及子任务"}) : t({en:"This task only",zh:"仅当前任务"});
      const tools = policy.allow_only === null ? t({en:"Default tool range",zh:"默认工具范围"})
        : policy.allow_only.join(", ") || t({en:"No business tools",zh:"无业务工具"});
      const actions: Record<string, Copy> = {deny:{en:"Deny",zh:"拒绝"},ask:{en:"Ask first",zh:"执行前确认"},manual_exempt:{en:"Skip MANUAL advancement",zh:"免 MANUAL 推进确认"}};
      const range = policy.allow_only !== null && policy.rules.length
        ? [t({en:"Rules are evaluated within the allowed tool range.",zh:"以下规则在允许的工具范围内匹配。"})] : [];
      return [scope, tools, ...range, ...policy.rules.map((rule: any) => `${rule.tool} · ${t(actions[rule.action])}`
        + (rule.arguments && Object.keys(rule.arguments).length ? ` · ${JSON.stringify(rule.arguments)}` : ""))].join("\n");
    };
    const before = summarize(source.display_context.previous_parameters), next = summarize(source.display_context.parameters);
    const example = source.display_context.match_example as {tool: string; arguments: Record<string, unknown> | null} | undefined;
    const match = !example ? "" : example.arguments ? `${example.tool} ${JSON.stringify(example.arguments)}`
      : `${example.tool} ${t({en:"(any arguments)",zh:"（任意参数）"})}`;
    const unavailable = (source.display_context.not_mounted_tools as string[] | undefined)?.join(", ");
    const exampleLine = match ? t({en:`\nMatching example · ${match}`,zh:`\n匹配示例 · ${match}`}) : "";
    const namedRead = source.display_context.has_named_read_rule ?? (example?.tool === "read_file" && typeof example.arguments?.path === "string");
    const matchScope = namedRead ? t({
      en:"\nA path rule for read_file covers only this tool with the exact path spelling and other listed values. Other tools and other spellings for the same file follow their own permissions. Apply the displayed scope?",
      zh:"\n这条文件路径规则只匹配 read_file，路径写法和列出的其他参数值都须相同。通过其他工具或用另一种路径写法读取同一文件时，仍按各自的权限处理。是否接受所示范围？",
    }) : example?.arguments && Object.keys(example.arguments).length ? t({
      en:"\nThis rule matches calls to the named tool when every listed argument has the exact value shown. Other calls follow their own rules and permissions.",
      zh:"\n调用所示工具时，列出的每个参数值都相同就匹配这条规则。其他调用按各自的规则和权限处理。",
    }) : "";
    const availabilityLine = unavailable ? t({
      en:`\nUnavailable on the current process · ${unavailable}. Applies if mounted in the selected task scope.`,
      zh:`\n当前进程未挂载 · ${unavailable}。在所选任务范围内挂载后适用。`,
    }) : "";
    const preview = next + exampleLine + matchScope + availabilityLine;
    return {...source, question:t({en:`Apply these execution rules?\n\nCurrent\n${before}\n\nProposed\n${preview}`,
      zh:`是否应用这组执行规则？\n\n当前\n${before}\n\n拟生效\n${preview}`}),
      why_user_must_decide:t({en:"Confirm how your request applies to these tools.",zh:"确认对话里的要求如何落实到这些工具。"}),
      options:options({apply:{label:{en:"Apply rules",zh:"应用规则"}},cancel:{label:{en:"Keep current rules",zh:"保留当前规则"}}})};
  }
  if ((source.display_template === "permission" || legacyPermission) && source.permission_request) {
    const permission = source.permission_request;
    const tool = permission.tool_name || "", target = permission.resource || "";
    const originalPurpose = permission.purpose || "";
    const context = source.display_context;
    let purpose = originalPurpose;
    let branchRisk: Copy | undefined;
    let configuredSearch = false;
    if (context?.purpose_template === "use_tool") {
      purpose = t({en:originalPurpose, zh:`使用 ${tool} 继续当前任务`});
    } else if (context?.purpose_template === "web_search" && typeof context.purpose_query === "string") {
      purpose = t({en:originalPurpose, zh:`在公开网络中搜索“${context.purpose_query}”以继续当前任务`});
    } else if (context?.purpose_template === "configure_web_search" && typeof context.setting_mode === "string") {
      const mode = context.setting_mode;
      configuredSearch = true;
      purpose = t({en:originalPurpose, zh:"将此 Gitgo 配置下所有项目的网页搜索模式设为 " + mode});
    } else if (tool === "publish_branch_apply" && context?.purpose_template === "publish_branch") {
      const {branch_action: action, branch_oid: commit, branch_source: sourceRef,
        branch_remote: remote, branch_ref: destination} = context;
      if (typeof commit === "string" && typeof sourceRef === "string") {
        if (action === "archive" || action === "delete") {
          branchRisk = action === "delete"
            ? {en:"Only the local branch is deleted. Its commit is archived locally.",zh:"只删除本地分支，提交会在本地归档。"}
            : {en:"The archive keeps a local reference to this commit. The branch stays in place.",zh:"本地会保留指向此提交的归档，原分支不变。"};
          purpose = t({en: originalPurpose, zh: (action === "delete" ? "归档并删除" : "归档") + "本地分支 " + sourceRef + "，提交为 " + commit});
        } else if (typeof remote === "string" && typeof destination === "string") {
          if (action === "publish") {
            branchRisk = {en:"People with access to this remote may see the commit and its history.",
              zh:"有权访问该远端的人可能看到此提交及其历史。"};
            purpose = t({en: originalPurpose, zh: "将 " + sourceRef + " 的提交 " + commit + " 发布到远端 " + remote + " 的 " + destination});
          } else if (action === "remote_delete") {
            branchRisk = {en:"Others will lose this remote branch. The archive is local only.",
              zh:"其他协作者将无法再从该远端取得这个分支，归档只保存在本地。"};
            purpose = t({en: originalPurpose, zh: "在本地归档提交 " + commit + " 并删除远端 " + remote + " 的 " + destination});
          }
        }
      }
    } else if (context?.purpose_template === "publish_changes") {
      purpose = t({en:originalPurpose, zh:"将选定的子任务更改发布到你的项目"});
    }
    const unavailable = unavailableApproval(source, now);
    if (unavailable) {
      return {...source, allow_free_form:false,
        permission_request: {...permission, purpose},
        question: t({en:"Approval unavailable",zh:"本次授权请求已失效"}),
        why_user_must_decide: unavailable === "expired"
          ? t({en:"The approval window expired. Deny this request, then request a new one if needed.",
              zh:"授权时间已过。请拒绝本次请求，如需继续请重新申请。"})
          : t({en:"The original file handle is no longer available. Deny this request and request another read if needed.",
              zh:"原文件已解除绑定。请拒绝本次请求，如需读取请重新申请。"}),
        options: source.options.map(option => ({...option, recommended:false,
          label: option.action === "deny" ? t({en:"Deny this request",zh:"拒绝本次请求"})
            : t({en:"Unavailable",zh:"已失效，无法授权"}),
          immediate_effect: option.action === "deny" ? t({en:"This call will not run.",zh:"本次调用不会执行。"}) : "",
          principle:"", risks:"", reversibility:"", downstream_effect:""})),
      };
    }
    const view=permissionPresentation(permission,t);
    const pinned = permission.approval_scope === "exact_read_object_and_arguments";
    const deadline = approvalDeadline(permission.expires_at);
    const until = deadline
      ? {en:" Ends when the task ends or at " + deadline + ", whichever comes first.",
         zh:"任务结束或到 " + deadline + " 时失效，以较早者为准。"}
      : {en:" Ends when the task or the original approval window ends, whichever comes first.",
         zh:"任务结束或原请求到期时失效，以较早者为准。"};
    const reason = permission.task_approval ? "task_rule"
      : String(source.display_context?.approval_reason ?? (source.display_context?.read_approval ? "file_read" : ""));
    return {...source,
      permission_request: view.workbench || view.setting || purpose === originalPurpose ? permission : {...permission, purpose},
      question: view.workbench || view.setting ? view.question : t({en:`Allow Gitgo to ${purpose}?`,zh:`是否允许 Gitgo ${purpose}？`}),
      why_user_must_decide: view.workbench ? view.workbench.scope : view.setting
        ? t({en:"This changes a saved Gitgo preference. If it succeeds, the setting stays in effect after this task.",zh:"这会修改 Gitgo 的工作偏好。设置成功后，任务结束时仍会保留。"})
        : t(Object.hasOwn(permissionReasons, reason) ? permissionReasons[reason]! : genericPermissionReason),
      options: options({
        allow_once: {
          label:{en:"Allow once",zh:"仅允许一次"},
          principle:{en:"Grant only this exact invocation.",zh:"仅授权本次明确的调用。"},
          immediate_effect:branchRisk
            ? {en:"Allow one attempt at this exact saved branch action. A changed plan requires new approval.",
              zh:"只允许尝试一次所示的分支操作。计划改变后须重新授权。"}
            : view.workbench ? view.workbench.effect
            : view.setting ? {en:"Try the change once. The tool will report whether it was saved.",zh:"尝试修改一次，是否保存成功以工具结果为准。"}
            : {en:`Gitgo may use ${tool} once on the target shown above.`,zh:`仅允许 Gitgo 对上述目标调用一次 ${tool}。`},
          downstream_effect:{en:"A later invocation must ask again.",zh:"后续调用仍须重新申请。"},
          risks:branchRisk ?? view.workbench?.risk ?? ((configuredSearch || view.setting)
            ? {en:"Subsequent searches in all projects using this configuration are affected.",
              zh:"使用此配置的所有项目都会受影响，后续搜索将沿用新设置。"}
            : operationRisk(permission.effect ?? "",
              source.options.find(option => option.action === "allow_once")?.risks ?? "")),
          reversibility:deadline
            ? {en:"Valid for one attempt, no later than " + deadline + ".",
              zh:"仅限一次尝试，最迟于 " + deadline + " 失效。"}
            : {en:"Valid for one attempt within the original approval window.",zh:"原请求有效期内仅限一次尝试。"},
        },
        allow_task: {
          label:{en:"Allow for this task",zh:"在本任务内允许"},
          principle:pinned
            ? {en:"Repeat this file read with the same arguments." + until.en,
               zh:"仅允许以相同参数重复读取同一文件。" + until.zh}
            : {en:"Grant the same tool and exact resource." + until.en,
               zh:"仅授权同一工具访问明确的同一资源。" + until.zh},
          immediate_effect:pinned
            ? {en:"The same file object may be read again; replacement requires a new approval.",zh:"可再次读取同一文件对象；文件被替换后须重新授权。"}
            : {en:`Repeated ${tool} calls may use ${target}.`,zh:`本任务可重复使用 ${tool} 访问 ${target}。`},
          downstream_effect:{en:"The grant is not inherited by other tasks or processes.",zh:"其他任务或进程不会继承此授权。"},
          risks:pinned
            ? {en:"Normal edits to the same file can change the contents returned by later reads.",zh:"同一文件的正常编辑可能改变后续读取返回的内容。"}
            : {en:"Repeated access within the displayed scope is possible.",zh:"可能在所示范围内重复访问。"},
          reversibility:{en:"Stop the task to revoke the remaining grant.",zh:"停止任务即可撤销剩余授权。"},
        },
        deny: {
          label:{en:"Deny",zh:"拒绝"},
          principle:{en:"Keep the current project boundary unchanged.",zh:"保持当前项目访问边界。"},
          immediate_effect:{en:"This operation will not run. A fallback you requested can proceed within its existing permissions.",
            zh:"本次操作不会执行。你指定的备用方案可在已有权限内继续。"},
          downstream_effect:{en:"Gitgo must adjust the plan or report the limitation.",zh:"Gitgo 需要调整方案或说明限制。"},
          risks:{en:"Work that depends on this operation may remain incomplete.",zh:"依赖这次操作的工作可能无法完成。"},
          reversibility:{en:"A new, narrower permission can be requested later.",zh:"之后仍可申请范围更小的新授权。"},
        },
      }),
    };
  }
  if (source.display_template === "context_force_compaction" || source.display_template === "context_compaction_maintenance") {
    const maintenance = source.display_template === "context_compaction_maintenance";
    return {...source,
      question:t({en:"Ordinary compaction failed three times. Force a lossy compaction?",zh:"常规压缩已失败三次，是否强制进行有损压缩？"}),
      why_user_must_decide:t({en:"The Host can preserve the full prior epoch in the local audit archive, but must delete part of the provider-visible history to continue.",zh:"完整旧上下文仍会保留在本地审计归档中，但继续运行需要删去部分模型可见历史。"}),
      options:options({
        force_compact:{
          label:{en:"Force compact",zh:"强制压缩"},
          principle:{en:"Keep immutable policy/task prefixes and a bounded host checkpoint.",zh:"保留不可变的规则、任务前缀和有界运行时检查点。"},
          immediate_effect:{en:"Delete older provider-visible history and retry in a new epoch.",zh:"删去较早的模型可见历史，并在新上下文中重试。"},
          downstream_effect:{en:"The Agent continues with less conversational detail; the audit archive remains intact.",zh:"Agent 将基于较少的对话细节继续；审计归档保持完整。"},
          risks:{en:"Fine-grained details not captured by the checkpoint may need to be reopened from durable records.",zh:"未被检查点保留的细节可能需要重新读取持久记录。"},
          reversibility:{en:"The provider context cannot be expanded in place, but the archived epoch remains inspectable.",zh:"无法原地扩回已压缩的模型上下文，但仍可检查旧上下文归档。"},
        },
        stop:{
          label:{en:"Stop safely",zh:"安全停止"},
          principle:{en:"Do not discard model-visible history without approval.",zh:"未经授权不丢弃模型可见历史。"},
          immediate_effect:maintenance
            ? {en:"Cancel compaction and leave the conversation unchanged.",zh:"取消本次压缩，保持会话不变。"}
            : {en:"Stop the current task before another provider request.",zh:"在下一次模型请求前停止当前任务。"},
          downstream_effect:maintenance
            ? {en:"You can correct provider limits or retry /compact later.",zh:"之后可修正模型容量配置，或重新执行 /compact。"}
            : {en:"The task can be resumed after correcting the configured limit or reviewing the archive.",zh:"修正容量配置或检查归档后，可继续此任务。"},
          risks:maintenance
            ? {en:"The existing context may still exceed the provider limit.",zh:"现有上下文仍可能超过模型容量限制。"}
            : {en:"Current work remains incomplete.",zh:"当前工作仍未完成。"},
          reversibility:{en:"A later task can continue from durable state.",zh:"后续任务可从持久状态继续。"},
        },
      }),
    };
  }
  if (source.display_template === "completion_exception") {
    const partial = source.options.some(option => option.action === "accept_partial");
    const change: Fields = {
      label:partial?{en:"Accept partial result",zh:"接受部分结果"}:{en:"Change scope",zh:"调整范围"},
      principle:partial?{en:"Preserve the failed facts and accept an explicitly degraded delivery.",zh:"保留失败事实，并明确接受降级交付。"}:{en:"Change the requested scope instead of pretending a required fact exists.",zh:"明确调整任务范围，保留必需证据尚未满足的事实。"},
      immediate_effect:partial?{en:"Finish this task as degraded with every unresolved gate recorded.",zh:"以降级结果结束任务，并保留所有未满足的检查。"}:{en:"Stop this execution and return the preserved work for a new scope request.",zh:"停止本次执行，保留工作结果，等待新的范围要求。"},
      downstream_effect:partial?{en:"History and reports distinguish it from a verified completion.",zh:"历史与报告会明确区分降级交付和验证完成。"}:{en:"Submit a concrete new task scope; this decision does not waive a safety requirement.",zh:"需要明确提出新任务范围；此选择不会免除安全要求。"},
      risks:{en:"Some requested verification or deliverables remain incomplete.",zh:"部分要求的验证或交付物仍未完成。"},
      reversibility:{en:"A later task can satisfy the preserved gates.",zh:"后续任务仍可补齐保留的检查。"},
    };
    return {...source,
      question:t({en:"The task still cannot pass the same completion checks. How should Gitgo proceed?",zh:"任务仍无法通过相同的完成检查，接下来应如何处理？"}),
      why_user_must_decide:t({en:"The Host supplied the exact checklist and one bounded recovery attempt did not change it. Continuing automatically would waste model work.",zh:"运行时已提供具体检查清单，一次有界恢复仍未解决问题；继续自动运行会重复消耗模型工作。"}),
      options:options({
        continue:{
          label:{en:"Continue and fix",zh:"继续修复"},
          principle:{en:"Keep the current scope and satisfy the Host facts.",zh:"保留当前范围，补齐实际所需的证据。"},
          immediate_effect:{en:"Resume the same process with the checklist attached.",zh:"向原进程提供检查清单并继续执行。"},
          downstream_effect:{en:"Completion remains fully verified if all gates pass.",zh:"全部检查通过后仍可交付完整验证结果。"},
          risks:{en:"This may consume more time and provider budget.",zh:"可能消耗更多时间和模型预算。"},
          reversibility:{en:"You can stop or accept a partial result later.",zh:"之后仍可停止，或在允许时接受部分结果。"},
        },
        accept_partial:change,amend_scope:change,
        stop:{
          label:{en:"Stop safely",zh:"安全停止"},
          principle:{en:"Do not spend more work on an unsatisfied contract.",zh:"停止继续消耗未满足要求的任务。"},
          immediate_effect:{en:"The Host stops this task without another model call and preserves its incomplete result.",zh:"运行时停止任务，保留未完成结果，不再调用模型。"},
          downstream_effect:{en:"Durable evidence remains available for a later continuation.",zh:"持久证据仍可用于后续继续处理。"},
          risks:{en:"The requested task is not delivered in this run.",zh:"本次执行未交付所请求的完整任务。"},
          reversibility:{en:"A future task can continue from the saved state.",zh:"后续任务可从保存的状态继续。"},
        },
      }),
    };
  }
  if (source.display_template === "engineering_amendment" && source.display_context) {
    return {...source,
      question:String(source.display_context.reason || "") + "\n" + t({en:"Exact changes (before / after):",zh:"具体变更（before 为原要求，after 为新要求）："})
        + "\n" + JSON.stringify(source.display_context.changes, null, 2) + "\n" + t({en:"Adopt this adjustment?",zh:"是否采用此调整？"}),
      why_user_must_decide:t({en:"Existing engineering requirements would change; missing evidence cannot be silently waived.",zh:"现有工程要求将被修改，不能静默免除缺失证据。"}),
      options:options({
        accept_engineering_amendment:{
          label:{en:"Adopt adjustment",zh:"采用调整"},principle:{en:"Explicitly amend engineering requirements and preserve original facts.",zh:"明确修改工程要求，保留原始事实。"},
          immediate_effect:{en:"Adopt the displayed step changes.",zh:"采用当前展示的步骤调整。"},
          downstream_effect:{en:"Runtime checks the new dependencies and evidence; old evidence is not marked as passed.",zh:"运行时按新的依赖与证据检查；旧证据不会被标为通过。"},
          risks:{en:"Removed checks no longer provide their previous assurance.",zh:"移除的检查不再保证交付质量。"},reversibility:{en:"You can explicitly request another adjustment.",zh:"可以明确申请再次调整。"},
        },
        keep_engineering_workflow:{
          label:{en:"Keep requirements",zh:"保留原要求"},principle:{en:"Continue satisfying existing engineering requirements.",zh:"继续满足原来的工程条件。"},
          immediate_effect:{en:"Leave the current workflow unchanged.",zh:"不修改当前工作流。"},downstream_effect:{en:"Existing missing evidence is still required.",zh:"仍需补齐现有缺失证据。"},
          risks:{en:"This may require more time or verification unavailable in the current environment.",zh:"可能需要额外时间或当前环境无法提供的验证。"},reversibility:{en:"You can propose a new adjustment later.",zh:"稍后仍可提出新调整。"},
        },
      }),
    };
  }
  return source;
}
