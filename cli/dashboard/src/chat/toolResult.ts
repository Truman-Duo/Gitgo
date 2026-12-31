import type {ToolCallCard, ToolDisplaySection, ToolState} from "../types.js";
import type {Copy} from "../ui/pageContract.js";

/** Keep an explicit call distinct from other invocations of the same tool.
 * Legacy name-only events can still find other name-only events. */
export function toolCallKey(owner: unknown, id: unknown, name: unknown): string {
  return JSON.stringify([owner || "host", id || null, id ? null : name || ""]);
}

/** Only Host evidence can link approval to a later refusal. Never parse preview text. */
export function permissionStop(event: {
  is_error?: unknown; rolled_back?: unknown; task_id?: unknown; tool_name?: unknown;
  tool_call_id?: unknown; receipt?: unknown;
}): "approved_then_blocked" | "denied" | undefined {
  if (event.is_error !== true || event.rolled_back || !event.receipt || typeof event.receipt !== "object") return;
  const receipt = event.receipt as Record<string,unknown>;
  if (receipt.succeeded !== false || receipt.execution_state !== "not_started"
    || !event.tool_name || receipt.tool_name !== event.tool_name
    || (receipt.task_id && receipt.task_id !== event.task_id)
    || (receipt.launch_state && receipt.launch_state !== "not_started")
    || (receipt.native_invocations && (!Array.isArray(receipt.native_invocations) || receipt.native_invocations.length))) return;
  if (receipt.error_code === "TOOL_PERMISSION_DENIED") return "denied";
  const proof = receipt.approval_before_policy_denial;
  if (receipt.error_code !== "TASK_EXECUTION_POLICY_DENIED" || !proof || typeof proof !== "object") return;
  const facts = proof as Record<string,unknown>;
  if (facts.execution_state !== "not_started" || typeof facts.decision_id !== "string" || !facts.decision_id
    || typeof facts.tool_call_id !== "string" || !facts.tool_call_id || facts.tool_call_id !== event.tool_call_id
    || typeof facts.task_id !== "string" || !facts.task_id || facts.task_id !== event.task_id
    || (facts.user_action !== "allow_once" && facts.user_action !== "allow_task")) return;
  return "approved_then_blocked";
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const legacyPaths = new Set(["search_text","list_files","read_file","write_file","edit_file","delete_file"]);

export function displaySections(value:unknown):ToolDisplaySection[]|undefined {
  return Array.isArray(value) ? value.filter((item):item is ToolDisplaySection =>
    typeof item?.kind === "string" && typeof item?.text === "string") : undefined;
}

/** A notice can precede its result. Correlate immutable call identity only. */
export function workbenchRun(event: {tool_name?: unknown; process_id?: unknown; task_id?: unknown; execution_id?: unknown}) {
  const parts = [event.task_id, event.process_id, event.execution_id];
  if (event.tool_name === "workbench" && parts.every(part => typeof part === "string" && part))
    return JSON.stringify(parts);
}

export function visibleSections<T extends {kind:string}>(tool: ToolCallCard, sections: T[]): T[] {
  return tool.snapshotReported ? sections.filter(item => item.kind !== "snapshot_only") : sections;
}

const sectionLabels:Record<string,Copy> = {
  static_header:{en:"Static inspection",zh:"静态检查"}, named_exports:{en:"Named exports",zh:"具名导出数"},
  incomplete_exports:{en:"Could not verify the full export table",zh:"导出表未完整核实"},
  external_symbols:{en:"Defined external symbols",zh:"已定义的外部符号数"},
  incomplete_symbols:{en:"Could not verify the full symbol table",zh:"符号表未完整核实"},
  header_unreadable:{en:"Could not verify the file header",zh:"无法核实文件头"},
  different_build:{en:"The file differs from the requested version",zh:"文件与指定版本不一致"},
  sheet_created:{en:"Created worksheet",zh:"已创建工作表"}, result_imported:{en:"Imported into",zh:"已导入工作表"},
  snapshot_count:{en:"Rows counted",zh:"行数"}, snapshot_key_count:{en:"Keys counted",zh:"键数"},
  snapshot_distinct_count:{en:"Distinct values",zh:"不同值的数量"},
  snapshot_min:{en:"Minimum",zh:"最小值"}, snapshot_max:{en:"Maximum",zh:"最大值"},
  snapshot_sum:{en:"Sum",zh:"合计"}, used_rows:{en:"Rows used",zh:"采用行数"},
  snapshot_only:{en:"Snapshot only. Recheck the source before relying on its current state.",
    zh:"结果仅反映当时的快照。确认现状前，请重新核对来源。"},
  goal:{en:"Goal",zh:"目标"}, deliverables:{en:"Deliverables",zh:"交付物"},
  self_authorized:{en:"Authorized to proceed",zh:"已获准执行"}, self_denied:{en:"Not authorized",zh:"未获准执行"},
  assignment:{en:"Task",zh:"分派任务"}, requested_assignment:{en:"Requested task",zh:"拟委派的任务"},
  assignee:{en:"Assigned to",zh:"接手者"}, scope:{en:"Files",zh:"负责文件"},
  agent_started:{en:"Started",zh:"已启动"}, agent_prepared:{en:"Prepared",zh:"已准备"},
  agent_running:{en:"Running",zh:"执行中"}, agent_waiting:{en:"Waiting",zh:"等待中"},
  agent_completed:{en:"Completed",zh:"已完成"}, agent_failed:{en:"Failed",zh:"失败"},
  agent_cancelled:{en:"Cancelled",zh:"已取消"}, agent_timed_out:{en:"Timed out",zh:"已超时"},
  agent_pending:{en:"Pending",zh:"待处理"}, no_agents:{en:"No agents returned",zh:"未返回 Agent"},
  agent_awaiting_user:{en:"Awaiting your input",zh:"等待你回复"}, agent_cancelling:{en:"Cancelling",zh:"正在取消"},
  agent_killed:{en:"Stopped",zh:"已终止"}, agent_orphaned:{en:"Disconnected",zh:"连接已中断"},
  agent_recovering:{en:"Recovering",zh:"正在恢复"}, agent_resume_available:{en:"Ready to resume",zh:"可继续执行"},
  agent_recovery_review_required:{en:"Recovery needs review",zh:"恢复前需审阅"},
  agent_not_found:{en:"Agent unavailable",zh:"Agent 不可用"},
  agent_not_found_or_not_owned:{en:"Agent unavailable to this task",zh:"当前任务无法访问此 Agent"},
  changed_files:{en:"Changed files",zh:"已修改文件"}, review:{en:"Review",zh:"审阅意见"},
  review_approved:{en:"Review approved",zh:"审阅通过"}, review_changes_required:{en:"Changes requested",zh:"需要修改"},
  delivered_files:{en:"Delivered files",zh:"已交付文件"},
  dossier_files:{en:"Files indexed in dossier",zh:"代码概览文件数"}, requested_files:{en:"Requested files",zh:"请求范围"},
  dependency_target:{en:"Checked file",zh:"查询文件"}, reference_candidates:{en:"Possible references",zh:"引用线索"},
  cochanged_only:{en:"Changed together only",zh:"仅共同变更"}, related_candidates:{en:"Possible links",zh:"其他关联线索"},
  dismissed_links:{en:"Dismissed links",zh:"已忽略的关联"},
  no_files:{en:"No files returned",zh:"未返回文件"}, no_matches:{en:"No matches returned",zh:"未返回匹配项"},
  read_range:{en:"Lines",zh:"行号"}, empty_read:{en:"Read returned no text",zh:"此次读取未返回正文"},
  missing_path:{en:"Path does not exist",zh:"路径不存在"}, deleted:{en:"Deleted",zh:"已删除"},
  clean:{en:"Working tree clean",zh:"工作树干净"}, no_diff:{en:"No changes",zh:"没有差异"},
  pending_review:{en:"Awaiting review",zh:"等待审阅"}, search_requested:{en:"Search requested",zh:"已请求查找"},
  partial:{en:"Partial result",zh:"仅记录了部分结果"}, error:{en:"Error",zh:"错误"},
  warning:{en:"Warning",zh:"提示"}, stderr:{en:"Standard error",zh:"标准错误"},
  exit:{en:"Exit code",zh:"退出码"}, seed:{en:"Test seed",zh:"测试种子"},
};

export function toolSectionPrefix(kind:string, hasText:boolean, t:(value:Copy)=>string):string {
  const label=Object.hasOwn(sectionLabels,kind) ? sectionLabels[kind] : undefined;
  return label ? t(label)+(hasText ? " · " : "") : "";
}

/** Only match complete built-in diagnostics. A tool's source, stdout, or
 * any user-supplied explanation is evidence and must not be rewritten. */
const searchErrors = new Map<string,string>([
  ["Auto search needs either provider-hosted search or a configured SearXNG endpoint.",
   "自动搜索需要服务商支持网页搜索，或在工作偏好中配置 SearXNG 端点。"],
  ["SearXNG mode requires an endpoint supplied by the user.", "请先在工作偏好中配置 SearXNG 端点。"],
  ["The SearXNG endpoint must be an absolute HTTP(S) URL.", "SearXNG 端点须为完整的 HTTP 或 HTTPS 地址。"],
  ["The selected SearXNG engine is not supported.", "不支持所选的 SearXNG 搜索引擎。"],
  ["Choose auto, provider, searxng, or disabled for web search.", "网页搜索可选自动、服务商、SearXNG 或禁用。"],
]);

export function toolDiagnostic(name:string, text:string, t:(value:Copy)=>string):string {
  const zh=name==="configure_capability" ? searchErrors.get(text) : undefined;
  return zh ? t({en:text,zh}) : text;
}

export function toolDisplayText(tool:ToolCallCard,t:(value:Copy)=>string):string|undefined {
  if(tool.source_text)return tool.source_text;
  if(tool.display_preview)return visibleSections(tool,tool.display_preview).map(({kind,text})=>toolSectionPrefix(kind,Boolean(text),t)+
    (kind==="error" ? toolDiagnostic(tool.tool_name,text,t) : text)).join("\n");
  return legacyToolText(tool);
}

export function legacyToolText(tool:ToolCallCard):string|undefined {
  if(tool.source_text !== undefined)return tool.source_text;
  const text=tool.result_text;
  if(!text || /^\s*(?:\{|\[\s*(?:[\[{"\]\d]|true|false|null|-\d)|\[工具\s)/u.test(text))return undefined;
  return text;
}

/** Live and replay share the same receipt interpretation and call identity. */
export function toolResultFacts(event: {is_error?: unknown; error?: unknown; compact_summary?: unknown; receipt?: unknown;
  diagnostics?: unknown; tool_call_id?: unknown; task_id?: unknown; tool_name?:unknown; process_id?:unknown;
  rolled_back?:unknown}): Pick<ToolCallCard, "state" | "blocked_reason" | "approval" | "recovery" | "workbenchRun"> {
  const receipt = record(event.receipt), diagnostics = record(event.diagnostics);
  const details = record(diagnostics.details), info = record(diagnostics.error_info);
  const recovery = record(diagnostics.native_recovery ?? receipt.native_recovery);
  const code = String(receipt.error_code ?? diagnostics.code ?? "");
  const ruleBlocked = code === "TASK_EXECUTION_POLICY_DENIED" || code === "TOOL_DENIED";
  const approval = record(receipt.tool_approval);
  const exactAuto = Boolean(event.tool_call_id && event.tool_call_id === approval.tool_call_id
    && (!approval.task_id || approval.task_id === event.task_id) && !event.rolled_back
    && approval.mode === "auto" && approval.decision_id);
  const declined = code === "TOOL_PERMISSION_DENIED";
  const cancelled = code === "TOOL_CANCELLED";
  const unresolved = code === "NATIVE_OUTCOME_UNCONFIRMED" || code === "NATIVE_LAUNCH_UNCONFIRMED"
    || code === "NATIVE_CLEANUP_UNCONFIRMED" || code === "INVOCATION_EVIDENCE_UNAVAILABLE"
    || ["ambiguous", "partial"].includes(String(recovery.effect_state ?? recovery.formal_effect_state ?? receipt.effect_state ?? ""));
  const blocked = ruleBlocked || declined || code === "TOOL_NOT_STARTED";
  const state: ToolState = !event.is_error ? "completed"
    : unresolved ? "unresolved" : cancelled ? "cancelled" : blocked ? "blocked" : "error";
  const approved = exactAuto && (approval.user_action === "allow_once" || approval.user_action === "allow_task");
  const note = approved ? (ruleBlocked && receipt.execution_state === "not_started" ? "approved_then_blocked" : "approved")
    : exactAuto && approval.user_action === "deny" && declined ? "denied"
    : ruleBlocked && details.advancement_mode === "auto" ? "blocked" : undefined;
  const reason = event.is_error ? String(info.message || event.error || event.compact_summary || code || "").split(/[\r\n]/u)[0]
    ?.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 240) : undefined;
  // Compare envelope task IDs to each other. A worker receipt can carry an
  // execution-local task ID. Only its execution ID joins these two UI events.
  const run = !event.rolled_back && receipt.tool_name === event.tool_name && receipt.process_id === event.process_id
    ? workbenchRun({...event, execution_id:receipt.execution_id}) : undefined;
  return {state, ...(run ? {workbenchRun:run} : {}), blocked_reason: reason || undefined, approval: permissionStop(event) ?? note,
    recovery: Object.keys(recovery).length ? recovery : undefined};
}

export function materializeToolDetail(tool: ToolCallCard, saved: unknown): ToolCallCard {
  if (!saved || typeof saved !== "object") return tool;
  const outer=saved as Record<string,unknown>;
  const detail=(outer.legacy_detail && typeof outer.legacy_detail === "object" ? outer.legacy_detail : outer) as Record<string,unknown>;
  const data=detail.data && typeof detail.data === "object" ? detail.data as Record<string,unknown> : {};
  const args=record(detail.arguments);
  return {...tool,
    ...(detail.arguments !== undefined ? {arguments:detail.arguments} : {}),
    ...(tool.argument_preview === undefined && typeof args.path === "string"
      ? {argument_preview:{path:args.path,offset:args.offset,limit:args.limit}} : {}),
    ...(typeof detail.formatted_result === "string" ? {result_text:detail.formatted_result} : {}),
    ...(typeof data.content === "string" ? {source_text:data.content} : {}),
    ...(typeof data.diff === "string" ? {diff:data.diff} : {}),
  };
}

/** Short source-derived parameters beside the tool name. Long payloads stay
 * in the original record; never serialize them merely to paint a header. */
export function toolArgumentSummary(tool:ToolCallCard,maximum=120):string {
  const args=tool.argument_preview;
  const brief=(value:unknown)=>typeof value==="string"
    ? value.slice(0,maximum*3).replace(/[\x00-\x1f\x7f-\x9f]/g," ").replace(/\s+/g," ").trim()
    : typeof value==="number"||typeof value==="boolean" ? String(value) : "";
  if(!args)return "";
  const projected=args.version===1;
  const legacyPath=!projected && legacyPaths.has(tool.tool_name) && typeof args.path==="string"
    && /^[\p{L}\p{N}_.@() -]+(?:[\\/][\p{L}\p{N}_.@() -]+)*$/u.test(args.path)
    && !/sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/u.test(args.path);
  if(!projected&&!legacyPath)return "";
  const parts: string[] = [];
  if(typeof args.path==="string"){
    let path=brief(args.path);
    if(tool.tool_name==="read_file" && projected && Array.isArray(args.ranges)){
      const ranges=args.ranges.map(entry=>{
        const {offset,limit}=record(entry);
        if(typeof offset!=="number" || typeof limit!=="number" || !Number.isSafeInteger(offset)
          || !Number.isSafeInteger(limit) || offset<0 || limit<=0 || !Number.isSafeInteger(offset+limit))return "";
        return String(offset+1)+"–"+(offset+limit);
      });
      if(ranges.length && ranges.every(Boolean))path+=":"+ranges.join(", ");
    }else if(tool.tool_name==="read_file" && (Number.isSafeInteger(args.offset)||Number.isSafeInteger(args.limit))){
      const start=typeof args.offset==="number"?Math.max(0,args.offset)+1:1;
      path+=":"+start+(typeof args.limit==="number"?"–"+(start+Math.max(1,args.limit)-1):"…");
    }
    if(path)parts.push(path);
  }
  if(projected)for(const key of ["query","program","origin"]){const value=brief(args[key]);if(value)parts.push(value);}
  return parts.join(" · ");
}
