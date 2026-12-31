import type { RuntimeNotice, RuntimeNoticeSeverity } from "../types.js";
import type { StreamEvent, TraceLifecycleEvent } from "./streamEvents.js";
import type { Copy } from "../ui/pageContract.js";
import {isTemporarySubagent,promotionSource} from "./agentLabels.js";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function percent(value: unknown): string {
  const number = Number(value);
  return Number.isFinite(number) ? `${Math.round(number * 100)}%` : "?";
}

function shortText(value: unknown, maximum = 120): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > maximum ? `${text.slice(0, Math.max(0, maximum - 1))}…` : text;
}

function noticeKey(event: TraceLifecycleEvent, label: string, detail: string): string {
  const seq = event.seq;
  if (typeof seq === "number" || typeof seq === "string") return `trace:${seq}`;
  const identity = event.proposal_id || asRecord(event.proposal).proposal_id || event.harvest_id
    || event.decision_id || event.detail_ref || event.dossier_ref ||
    event.context_epoch || event.governance_version || event.step || event.status || detail;
  return [event.event, event.process_id || "host", identity || label].join(":");
}

function makeNotice(
  event: TraceLifecycleEvent,
  copy: Copy,
  content: string | Copy = "",
  severity: RuntimeNoticeSeverity = "info",
): RuntimeNotice {
  const label=copy.en;
  const detail=typeof content==="string" ? content : content.en;
  return {
    key: noticeKey(event, label, detail),
    kind: event.event,
    label,
    label_copy:copy,
    ...(typeof content==="string" ? {} : {detail_copy:content}),
    detail: detail || undefined,
    severity,
    timestamp: typeof event.time === "string" ? event.time : undefined,
    process_id: event.process_id,
    detail_ref: typeof event.detail_ref === "string" ? event.detail_ref : undefined,
    actor_label: typeof event.actor_label === "string" ? event.actor_label : undefined,
    ...(typeof event.decision_id === "string" ? {decision_id:event.decision_id} : {}),
  };
}

function usageAction(action:unknown) {
  switch(action) {
    case "hard_truncate":return "已截断";
    case "compact":return "已压缩";
    case "none":return "无需调整";
    case "warn":return "接近上限";
    case "updated":case undefined:return "已更新";
    default:return String(action);
  }
}

function endCopy(status:string, actor:Copy={en:"Subagent",zh:"子代理"}): Copy {
  const suffix = (en:string, zh:string) => ({en:actor.en+" "+en,zh:actor.zh+zh});
  switch(status){
    case "completed": return suffix("completed","已完成");
    case "failed": return suffix("failed","失败");
    case "cancelled": case "killed": return suffix("cancelled","已取消");
    case "timed_out": return suffix("timed out","超时");
    case "waiting": case "awaiting_user": return suffix("waiting","等待中");
    case "degraded": return suffix("partially delivered","已部分交付");
    default: return suffix("· status unavailable"," · 状态未知");
  }
}

/** Project a verbose Host event into one compact, user-auditable trajectory row. */
export function runtimeNoticeFromEvent(event: StreamEvent, fullDetail = false): RuntimeNotice | null {
  if (!("event" in event)) return null;
  const ev = event as TraceLifecycleEvent;
  const short = fullDetail === true ? (value:unknown,_maximum?:number)=>String(value ?? "") : shortText;
  switch (ev.event) {
    case "architecture_warning":
      return makeNotice(ev, {en:"Maintenance warning",zh:"维护提醒"}, short(ev.message), "warning");
    case "runtime_projection_failed":
      return makeNotice(ev, {en:"State refresh delayed",zh:"状态刷新延迟"}, short(ev.message), "warning");
    case "stream_recovery":
      return makeNotice(
        ev, {en:"Stream recovery",zh:"正在恢复连接"},
        {en:`attempt ${ev.attempt ?? "?"}/${ev.max ?? "?"}`,zh:`第 ${ev.attempt ?? "?"}/${ev.max ?? "?"} 次尝试`}, "warning",
      );
    // Routine control-plane churn remains available in the trace/stats view.
    // It is not user work and must not crowd the conversational trajectory.
    case "task_admitted": return null;
    case "mailbox_applied":
      return makeNotice(ev, {en:"Feedback applied",zh:"反馈已应用"}, short(ev.summary || ev.kind || "safe boundary"), "success");
    case "deadline_extended": return null;
    case "provider_request_started": return null;
    case "provider_route_selected": return null;
    case "provider_route_activated":
      return ev.route_changed === true
        ? makeNotice(ev, {en:"Provider switched",zh:"已切换模型服务"}, short(ev.message || ev.model || ""), "warning") : null;
    case "provider_route_failed":
      return makeNotice(ev, {en:"Provider failed",zh:"模型服务调用失败"}, short(ev.message || ev.reason), "warning");
    case "provider_route_skipped": return null;
    case "provider_response_completed": return null;
    case "provider_response_incomplete":
      return makeNotice(ev, {en:"Provider response incomplete",zh:"模型回复不完整"}, short(ev.reason || "unknown"), "warning");
    case "provider_capability_fallback":
      return makeNotice(
        ev,
        {en:"Provider capability fallback",zh:"已使用备用能力"},
        `${short(ev.capability || "hosted_web_search")} · ${short(ev.from || "provider")} → ${short(ev.to || "fallback")} · ${ev.status_code != null ? `HTTP ${ev.status_code}` : short(ev.reason || "unavailable")}`,
        "warning",
      );
    // Usage belongs to the first Thinking row. Cache is represented by the
    // footer status dot, so neither becomes a second timeline event.
    case "provider_usage": return null;
    case "governance_snapshot": return null;
    case "context_window_action":
      return makeNotice(
        ev,
        {en:"Context window",zh:"上下文用量"},
        {en:`${ev.action || "updated"} · ${percent(ev.usage_ratio)} · epoch ${ev.context_epoch ?? "?"}`,
          zh:`${usageAction(ev.action)} · ${percent(ev.usage_ratio)} · 第 ${ev.context_epoch ?? "?"} 版`},
        ev.action === "hard_truncate" ? "warning" : "info",
      );
    case "context_compaction_completed":
      return makeNotice(
        ev,
        {en:"Context compacted",zh:"上下文已压缩"},
        {en:`epoch ${ev.previous_epoch ?? "?"} → ${ev.context_epoch ?? "?"}${ev.changed === false ? " · unchanged" : ""}`,zh:`上下文版本 ${ev.previous_epoch ?? "?"} → ${ev.context_epoch ?? "?"}${ev.changed === false ? " · 无变化" : ""}`},
        ev.changed === false ? "warning" : "success",
      );
    case "context_compaction_requested":
      return makeNotice(ev, {en:"Context compaction started",zh:"开始压缩上下文"}, !ev.trigger || ev.trigger==="manual" ? {en:"manual",zh:"手动"} : short(ev.trigger));
    case "context_compaction_failed":
      return makeNotice(
        ev, {en:"Context compaction failed",zh:"上下文压缩失败"},
        short(asRecord(ev.error).message || ev.reason || "retry available"), "error",
      );
    case "lessons_harvested":
      if (Number(ev.count || 0) <= 0) {
        return makeNotice(
          ev, {en:"Knowledge review complete",zh:"经验检查完成"}, {en:"No new lesson added",zh:"未新增经验"}, "success",
        );
      }
      return makeNotice(
        ev,
        {en:"Knowledge harvested",zh:"已收集经验"},
        {en:`${Number(ev.count || 0)} pending lesson${Number(ev.count || 0) === 1 ? "" : "s"} · review in /runtime lesson`,zh:`${Number(ev.count || 0)} 条待审经验 · 请在 /runtime lesson 中审阅`},
        "success",
      );
    case "lesson_harvest_proposed":
      return makeNotice(ev, {en:"Knowledge proposal ready",zh:"经验待审"},
        {en:"Waiting for your review in /runtime lesson",zh:"请在 /runtime lesson 中审阅"}, "info");
    case "lesson_harvest_completed":
      return null; // No candidate means no review request or conversation clutter.
    case "lesson_harvest_resolved":
      return ev.status === "dismissed" ? makeNotice(ev, {en:"Knowledge proposal discarded",zh:"经验提案已丢弃"}, "", "info") : null;
    case "lesson_harvest_failed":
      return makeNotice(
        ev,
        {en:"Knowledge harvest deferred",zh:"已推迟收集经验"},
        short(asRecord(ev.error).message || ev.error || ev.reason || "retry available"),
        "warning",
      );
    case "lessons_verified":
      return makeNotice(
        ev, {en:"Knowledge verified",zh:"经验已核实"}, {en:`${Number(ev.count || 0)} lesson${Number(ev.count || 0) === 1 ? "" : "s"}`,zh:`${Number(ev.count || 0)} 条经验`}, "success",
      );
    case "lessons_discarded":
      return makeNotice(
        ev, {en:"Knowledge cleaned",zh:"经验已清理"}, {en:`${Number(ev.count || 0)} invalid pending lesson${Number(ev.count || 0) === 1 ? "" : "s"}`,zh:`${Number(ev.count || 0)} 条失效的待审经验`}, "info",
      );
    case "provider_switched":
      return makeNotice(ev, {en:"Provider switched",zh:"已切换模型服务"}, {en:"The next task uses the selected provider",zh:"下一项任务将使用所选模型服务"}, "success");
    case "completion_gate":
      return ev.accepted ? null : makeNotice(
        ev, {en:"Completion blocked",zh:"暂时无法交付"}, short(ev.reason || ev.source || ""), "warning",
      );
    case "agent_started":
      return isTemporarySubagent(ev)
        ? makeNotice({...ev,actor_label:undefined}, {en:"Subagent started",zh:"子代理已启动"}, short(ev.capability_profile_id || ""))
        : makeNotice(ev.actor_label==="Subprocess" ? {...ev,actor_label:undefined} : ev, {en:"Subprocess started",zh:"子进程已启动"}, `${short(ev.actor_kind || "worker")} · ${short(ev.capability_profile_id || "")}`);
    case "agent_terminal": {
      const subagent = isTemporarySubagent(ev);
      return makeNotice(
        subagent || ev.actor_label==="Subprocess" ? {...ev,actor_label:undefined} : ev,
        subagent ? endCopy(String(ev.status || "unknown")) : {en:"Subprocess finished",zh:"子进程已结束"},
        short(asRecord(asRecord(ev.outcome).error).message || (!subagent && ev.status) || ""),
        ev.status === "completed" ? "success" : "warning",
      );
    }
    case "agent_complete": {
      const outcome = asRecord(ev.outcome);
      const status = String(outcome.status || ev.status || "unknown");
      const actor = ev.actor_kind === "supervisor" ? {en:"Main process",zh:"主进程"}
        : ev.actor_kind === "worker" || ev.actor_kind === "reviewer" || ev.parent_id
          ? {en:"Subprocess",zh:"子进程"} : {en:"Process",zh:"进程"};
      const subagent = isTemporarySubagent(ev);
      return makeNotice(subagent || ev.actor_label===actor.en ? {...ev,actor_label:undefined} : ev,
        endCopy(status,subagent ? undefined : actor), short(asRecord(outcome.error).message || ""),
        status === "completed" ? "success" : status === "failed" ? "error"
        : status === "unknown" || status === "waiting" || status === "awaiting_user" ? "info" : "warning");
    }
    case "task_bundle_delegated":
      return makeNotice(ev, {en:"Task bundle delegated",zh:"已分派任务"}, {en:`${ev.shard_count ?? "?"} shards`,zh:`${ev.shard_count ?? "?"} 个子任务`});
    case "agent_dag_admitted": {
      const nodes = asRecord(ev.nodes);
      const count=Object.keys(nodes).length;
      // Named steps convey dependency order. Opaque execution handles do not.
      const order=Array.isArray(ev.order) ? ev.order.filter(n=>typeof n==="string" && Object.hasOwn(nodes,n)
        && !/^(?:[0-9a-f]{32,}|[0-9a-f]{8}-[0-9a-f-]{27})$/i.test(n)) : [];
      const path=order.length && order.length===(ev.order as unknown[]).length ? " · "+short(order.join(" → ")) : "";
      return makeNotice(ev, {en:"Process DAG admitted",zh:"已安排进程依赖"}, {en:`${count} nodes${path}`,zh:`${count} 个节点${path}`});
    }
    case "agent_dag_admission_failed": {
      const started = Array.isArray(ev.started_process_ids) ? ev.started_process_ids.length : 0;
      const cancelled = Array.isArray(ev.cancelled_before_start_process_ids) ? ev.cancelled_before_start_process_ids.length : 0;
      return makeNotice(ev, {en:"Process DAG admission failed",zh:"进程安排失败"},
        {en:`${started} started · ${cancelled} cancelled before start · ${short(ev.error)}`,zh:`已启动 ${started} 个 · 启动前取消 ${cancelled} 个 · ${short(ev.error)}`}, "error");
    }
    case "multi_agent_routed_to_supervisor":
      return makeNotice(ev, {en:"Process request routed",zh:"已转交进程请求"}, {en:"Main-process control plane",zh:"由主进程处理"});
    case "coordination_event": {
      const affected = Array.isArray(ev.affected_process_ids)
        ? ev.affected_process_ids.length : 0;
      return makeNotice(
        ev,
        ev.kind === "interface_revision_proposed"
          ? {en:"Interface revision pending",zh:"接口修改待确认"} : {en:"Process coordination update",zh:"协作进度更新"},
        {en:`${short(ev.summary || ev.kind || "")}${affected ? ` · ${affected} affected` : ""}`,zh:`${short(ev.summary || ev.kind || "")}${affected ? ` · 影响 ${affected} 个进程` : ""}`},
        ev.requires_supervisor_action ? "warning" : "info",
      );
    }
    case "coordination_event_resolved":
      return makeNotice(
        ev, {en:"Process coordination resolved",zh:"协作事项已处理"},
        `${short(ev.status || "resolved")} · ${short(asRecord(ev.resolution).note || ev.summary || "")}`,
        ev.status === "accepted" || ev.status === "resolved" ? "success" : "warning",
      );
    case "coordination_observation_failed":
      return makeNotice(ev, {en:"Interface observation failed",zh:"无法检查接口变化"}, short(ev.error || ""), "error");
    case "worktree_leased": {
      const worktree = asRecord(ev.worktree);
      return makeNotice(ev, {en:"Worktree leased",zh:"已分配工作树"}, short(worktree.path || ""));
    }
    case "worktree_sealed": {
      const worktree = asRecord(ev.worktree);
      return makeNotice(ev, {en:"Worktree sealed",zh:"已保存工作树改动"}, short(worktree.result_commit || worktree.own_commit || ""), "success");
    }
    case "worktree_promoted": {
      const source = promotionSource(ev);
      const ids = asRecord(ev.promotion).process_ids;
      return makeNotice(
        ev,
        source === "subagent" ? {en:"Subagent changes applied",zh:"子代理补丁已应用"}
          : source === "subprocess" ? {en:"Subprocess changes promoted",zh:"子进程改动已应用"} : {en:"Changes applied",zh:"改动已应用"},
        Array.isArray(ids)
          ? {en:`${ids.length} ${source === "subprocess" ? "DAG nodes" : "results"}`,zh:`${ids.length} ${source === "subprocess" ? "个节点" : "项结果"}`}
          : "",
        "success",
      );
    }
    case "worktree_cleanup_failed":
      return makeNotice(ev, {en:"Worktree cleanup failed",zh:"清理工作树失败"}, short(ev.reason || ""), "error");
    case "worktree_unavailable":
      return makeNotice(ev, {en:"Protected worktree unavailable",zh:"受保护的工作树不可用"}, short(ev.reason), "warning");
    case "decision_required": {
      const decision = asRecord(ev.decision);
      const options = Array.isArray(decision.options) ? decision.options.length : 0;
      const enriched = { ...ev, decision_id: decision.decision_id || ev.decision_id } as TraceLifecycleEvent;
      return makeNotice(enriched, {en:"User decision required",zh:"需要你确认"}, {en:`${options} options · ${short(decision.question || "")}`,zh:`${options} 个选项 · ${short(decision.question || "")}`}, "warning");
    }
    case "user_decision_received":
      return makeNotice(
        ev, {en:"User decision received",zh:"已收到答复"},
        short(ev.selected_label || ev.answer || ev.selected_action || "response recorded"), "success",
      );
    case "decision_resumed":
      return makeNotice(ev, {en:"Process resumed after decision",zh:"已根据答复继续执行"}, "", "success");
    case "sessions_recovery_available": {
      const sessions = Array.isArray(ev.sessions) ? ev.sessions.length : Number(ev.count || 0);
      return makeNotice(ev, {en:"Recovery available",zh:"有可恢复的会话"}, {en:`${sessions} incomplete sessions`,zh:`${sessions} 个未完成的会话`}, "warning");
    }
    case "session_recovery_resumed":
      return makeNotice(ev, {en:"Recovery resumed",zh:"会话已恢复"}, "", "success");
    case "session_recovery_discarded":
      return makeNotice(ev, {en:"Recovery discarded",zh:"已放弃恢复会话"}, short(ev.reason || ""), "warning");
    case "session_recovery_blocked":
      return makeNotice(ev, {en:"Recovery blocked",zh:"暂时无法恢复会话"}, ev.reason ? short(ev.reason) : {en:"manual verification required",zh:"需要人工核对"}, "error");
    case "storage_health": {
      const storage = asRecord(ev.storage);
      const level = String(storage.level || "unknown");
      const reasons = Array.isArray(storage.reasons)
        ? storage.reasons.map((reason) => short(reason, 60)).join(", ")
        : short(storage.message || "");
      return makeNotice(
        ev,
        {en:`Storage ${level}`,zh:`存储状态 · ${level==="ok"?"正常":level==="blocked"?"不可用":level==="warning"?"警告":level==="unknown"?"未知":level}`},
        reasons,
        level === "blocked" ? "error" : level === "ok" ? "success" : "warning",
      );
    }
    case "repository_scope_blocked":
      return makeNotice(
        ev,
        {en:"Repository scope blocked",zh:"仓库范围检查未通过"},
        Array.isArray(ev.reasons) ? ev.reasons.map((reason) => short(reason, 60)).join(", ") : {en:"unsafe root",zh:"根目录不安全"},
        "error",
      );
    case "repository_scope_warning":
      return makeNotice(ev, {en:"Repository scope warning",zh:"请核对仓库范围"}, ev.reason ? short(ev.reason) : {en:"scope could not be verified",zh:"无法核实仓库范围"}, "warning");
    case "toolcall_done":
      return null; // The tool card is the canonical UI for tool-call lifecycle.
    default:
      return null;
  }
}
