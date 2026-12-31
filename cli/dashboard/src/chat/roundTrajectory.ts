import type { ChatMessage } from "../types.js";
import type { StreamEvent } from "../daemon/streamEvents.js";
import { runtimeNoticeFromEvent } from "../daemon/runtimeNotices.js";
import type { TraceRecord } from "../traceView.js";
import { formatDuration } from "../theme/typography.js";
import {webSearchModeLabel} from "../ui/permissionPresentation.js";
import type {Copy} from "../ui/pageContract.js";
import {label as runtimeLabel} from "../ui/runtimeLabels.js";

// Older and current persisted Host failures contain a localized sentence
// without a separate reason field. Translate only recognized envelope text.
const requestFailures = new Map<string,string>([
  ["连接超时","connection timed out"], ["域名解析失败","DNS lookup failed"],
  ["连接被重置","connection reset"], ["连接被拒绝","connection refused"],
  ["连接提前结束","connection closed early"], ["连接失败","connection failed"],
  ["TLS 证书校验失败","TLS certificate verification failed"], ["TLS 连接失败","TLS connection failed"],
  ["接口返回内容格式无效","invalid response format"], ["传输失败，具体原因未记录","transport failed with no recorded cause"],
  ["当前模型路由不可用","model route unavailable"], ["请求未被正常处理","the request could not be processed"],
  ["未配置可用模型路由","no usable model route configured"], ["模型路由配置不可用","model route configuration unavailable"],
  ["模型接口不支持本次工具调用","the provider does not support this tool call"],
  ["模型路由熔断尚未恢复","the model route circuit breaker is still open"],
  ["多个模型路由因不同原因失败，请分别查看各路由诊断","routes failed for different reasons. Check each route’s diagnostics"],
  ["模型接口明确表示不支持所配置的模型","the provider reported that the configured model is unsupported"],
]);

const delegatedHeadings = {
  acceptance: {en:"Acceptance criteria:", zh:"验收标准："},
  effective_acceptance: {en:"Effective acceptance criteria:", zh:"当前验收标准："},
  retained: {en:"Retained unfinished assignment:", zh:"保留的未完成任务："},
};

/** Project a known Host error header only on a failed reply. Preserve the
 * original code, any following markdown and the underlying conversation. */
const blockedHeader="[Error: [NUDGE_ESCALATION] Completion requirements remained blocked]";
export function roundDisplayContent(message:ChatMessage,t:(value:Copy)=>string) {
  const text=message.content;
  if (message.role === "user" && message.instruction_headings?.length) {
    const lines = text.split("\n");
    for (const {line, kind} of message.instruction_headings) {
      const heading = delegatedHeadings[kind];
      if (heading && Number.isInteger(line) && lines[line] === heading.en) lines[line] = t(heading);
    }
    return lines.join("\n");
  }
  if (message.role!=="assistant" || (message.kind!=="error" && message.status!=="failed")) return text;
  const failure=/^\[Error: \[([A-Z][A-Z0-9_]+)\] (模型请求未完成|需求检查未完成)：([^\r\n\]]+)。\](?=$|\r?\n\r?\n)/.exec(text);
  if (failure) {
    const [,code,stage,cause] = failure;
    const http = /^HTTP_([1-5]\d\d)$/.exec(cause!);
    const status = http && `HTTP ${http[1]}`;
    const stageEn = stage==="模型请求未完成" ? "Model request" : "Requirement check";
    const reason = status || requestFailures.get(cause!);
    if (reason) return t({
      en:`[Error: [${code}] ${stageEn} failed: ${reason}.]`,
      zh:`[错误：[${code}] ${stage}：${status || cause}。]`,
    }) + text.slice(failure[0].length);
  }
  const childReply = "[Error: B question could not resume: ";
  if (text.startsWith(childReply) && text.endsWith("]")) {
    const diagnostic = text.slice(childReply.length,-1);
    return t({en:`[Error: Could not resume the subprocess after its question. ${diagnostic}]`,zh:`[错误：子进程在提问后未能恢复。${diagnostic}]`});
  }
  if (!(text===blockedHeader || text.startsWith(blockedHeader+"\n\n"))) return text;
  return t({en:blockedHeader,zh:"[错误：[NUDGE_ESCALATION] 仍有交付条件未满足，本轮已停止。]"})+text.slice(blockedHeader.length);
}

/** A cancelled task without a duration is projected as zero by older Hosts.
 * Leave that ambiguous figure out, including after reloading the same task. */
export function recordedTaskDuration(status: unknown, ms: unknown, recorded?: boolean): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || (status === "cancelled" && ms === 0 && recorded !== true)) return null;
  return formatDuration(ms);
}

function searchChangeLabel(change: ChatMessage["web_search_change"], t: (copy: Copy) => string) {
  if (!change || !["auto", "provider", "searxng", "disabled"].includes(change.mode)) return "";
  switch (change.state) {
    case "declined": return t({en:"Web search change declined",zh:"已拒绝更改网页搜索"});
    case "unconfirmed": return t({en:"Check web search in /preferences work",zh:"网页搜索写入待核实 · /preferences work"});
    case "not_saved": {
      const label = t({en:"Web search setting not saved",zh:"网页搜索设置未保存"});
      const reasons: Record<NonNullable<typeof change.reason>, Copy> = {
        search_source_required:{en:"Needs hosted search or a SearXNG endpoint",zh:"需搜索服务或 SearXNG 端点"},
        endpoint_required:{en:"SearXNG endpoint required",zh:"需要 SearXNG 端点"},
        invalid_endpoint:{en:"Invalid SearXNG endpoint",zh:"SearXNG 端点格式错误"},
        unsupported_engine:{en:"Unsupported search engine",zh:"不支持所选搜索引擎"},
        hosted_search_unavailable:{en:"Hosted search unavailable",zh:"当前模型未提供托管搜索"},
      };
      return change.reason && Object.hasOwn(reasons,change.reason) ? label + " · " + t(reasons[change.reason]) : label;
    }
    case "saved": {
      if (change.mode === "disabled") return t({en:"Web search disabled",zh:"网页搜索已关闭"});
      const mode = webSearchModeLabel(change.mode, t);
      return t({en:"Web search set to ",zh:"网页搜索已设为"}) + mode;
    }
    default: return "";
  }
}

/** Saved failures expose the same trace without hiding or relabeling their error. */
export function roundLabel(message: ChatMessage, t: (copy: Copy) => string = copy => copy.en): string | null {
  if (message.role !== "assistant") return null;
  // Both live and persisted outcomes use the error envelope for cancellation.
  // Only the structured outcome can distinguish it from an execution failure.
  const change = searchChangeLabel(message.web_search_change, t);
  const detail = change ? " · " + change : "";
  if (message.status === "cancelled") return runtimeLabel(message.status, t) + detail;
  if (message.kind === "error" || ["failed", "degraded", "timed_out"].includes(message.status || "")) {
    return change ? t({en:"Turn incomplete",zh:"本轮未完成"}) + detail : t({en:"Failed",zh:"失败"});
  }
  if (message.status === "awaiting_user") return t({en:"Awaiting input",zh:"等待回复"}) + detail;
  if (message.status === "completed") {
    return change ? t({en:"Replied",zh:"已回复"}) + detail : t({en:"Completed",zh:"已完成"});
  }
  return t({en:"Process",zh:"过程记录"});
}

export function roundTraceEvents(events: TraceRecord[], processId?: string): TraceRecord[] {
  return events.filter(event => !processId || event.process_id === processId);
}

/** Compact and full mode consume the same persisted events as the live UI. */
export function compactEventLine(event: TraceRecord): string | null {
  if (event.event === "tool_result" || event.event === "composite_step_result") {
    return `${event.is_error ? "Tool failed" : "Used"} · ${event.tool_name || "tool"}`
      + ` · ${formatDuration(Number(event.duration_ms || 0))}`
      + (event.is_error && event.error ? ` · ${event.error}` : "");
  }
  if (event.event === "provider_response_completed") {
    return `Model response received · ${formatDuration(Number(event.duration_ms || 0))}`;
  }
  const notice = runtimeNoticeFromEvent(event as StreamEvent);
  return notice ? notice.label + (notice.detail ? ` · ${notice.detail}` : "") : null;
}
