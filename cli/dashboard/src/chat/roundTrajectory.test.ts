import { describe, expect, test } from "bun:test";
import { recordedTaskDuration, compactEventLine, roundDisplayContent, roundLabel, roundTraceEvents } from "./roundTrajectory.js";
import type { ChatMessage } from "../types.js";
import type { TraceRecord } from "../traceView.js";

describe("completed-round projection", () => {
  const msg = { role: "assistant", content: "answer", timestamp: "now" } as ChatMessage;
  test("reply delivery and an approved search setting stay independent", () => {
    const saved = {mode:"disabled", state:"saved"} as const;
    const turn = {...msg, status:"completed", web_search_change:saved};
    expect(roundLabel({...turn, status:"failed", kind:"error"}, c=>c.zh)).toBe("本轮未完成 · 网页搜索已关闭");
    expect(roundLabel({...turn, status:"cancelled"})).toBe("Cancelled · Web search disabled");
    expect(roundLabel({...turn, web_search_change:{mode:"auto",state:"not_saved"}}, c=>c.zh)).toBe("已回复 · 网页搜索设置未保存");
    const blocked = {mode:"auto",state:"not_saved",reason:"search_source_required"} as const;
    expect(roundLabel({...turn, web_search_change:blocked}, c=>c.zh)).toContain("需搜索服务或 SearXNG 端点");
    expect(roundLabel({...turn, web_search_change:{...blocked,reason:"invalid_endpoint"}})).toContain("Invalid SearXNG endpoint");
    expect(roundLabel({...turn, web_search_change:{...blocked,reason:"private" as any}})).toBe("Replied · Web search setting not saved");
    expect(roundLabel({...turn, web_search_change:{...saved,state:"declined"}})).toBe("Replied · Web search change declined");
    expect(roundLabel({...turn, web_search_change:{...saved,state:"unconfirmed"}}, c=>c.zh)).toContain("待核实 · /preferences work");
    expect(roundLabel({...turn, web_search_change:{mode:"provider",state:"saved"}})).toBe("Replied · Web search set to Provider");
    expect(roundLabel({...turn, web_search_change:{mode:"external",state:"saved"} as any})).toBe("Completed");
  });
  test("only labeled lines from the delegating tool change language", () => {
    const content = "Preserve the literal line 📝\nAcceptance criteria:\n\nAcceptance criteria:\n- Read only\n\nEffective acceptance criteria:\n- Check";
    const original = {...msg,role:"user" as const,content};
    const marked = {...original,instruction_headings:[
      {line:3,kind:"acceptance" as const}, {line:6,kind:"effective_acceptance" as const},
      {line:4,kind:"retained" as const},
    ]};
    expect(roundDisplayContent(original,c=>c.zh)).toBe(content);
    expect(roundDisplayContent(marked,c=>c.en)).toBe(content);
    expect(roundDisplayContent(marked,c=>c.zh)).toBe("Preserve the literal line 📝\nAcceptance criteria:\n\n验收标准：\n- Read only\n\n当前验收标准：\n- Check");
    expect(roundDisplayContent({...marked,role:"assistant"},c=>c.zh)).toBe(content);
    expect(marked.content).toBe(content);
  });
  test("unknown task elapsed time is not a measured zero",()=>{
    expect(recordedTaskDuration("cancelled",0)).toBeNull();
    expect(recordedTaskDuration("cancelled",0,true)).toBe("0.00s");
    expect(recordedTaskDuration("cancelled",1500)).toBe("1.50s");
    expect(recordedTaskDuration("completed",0)).toBe("0.00s");
    expect(recordedTaskDuration("completed",undefined)).toBeNull();
    expect(recordedTaskDuration("cancelled",NaN)).toBeNull();
  });
  test("only the Gitgo error envelope changes language, never a quote or the accompanying answer",()=>{
    const envelope="[Error: [NUDGE_ESCALATION] Completion requirements remained blocked]";
    const failure={...msg,kind:"error" as const,status:"failed",content:envelope+"\n\nUser-supplied text"};
    const zh=(copy:{zh:string})=>copy.zh;
    const result=roundDisplayContent(failure,zh);
    expect(result).toContain("交付条件");
    expect(result).toContain("NUDGE_ESCALATION");
    expect(result.endsWith("\n\nUser-supplied text")).toBe(true);
    expect(roundDisplayContent(failure,copy=>copy.en)).toBe(failure.content);
    expect(roundDisplayContent({...msg,content:envelope,status:"completed"},zh)).toBe(envelope);
    expect(roundDisplayContent({...msg,role:"user",content:envelope},zh)).toBe(envelope);
  });
  test("a recorded provider error uses the interface language without inventing a cause or rewriting content",()=>{
    const header="[Error: [STREAM_FALLBACK_FAILED] 模型请求未完成：HTTP_400。]";
    const msg400={...msg,status:"failed",content:header+"\n\nUntouched: HTTP_400。"};
    const en=roundDisplayContent(msg400,copy=>copy.en);
    const zh=roundDisplayContent(msg400,copy=>copy.zh);
    expect(en).toBe("[Error: [STREAM_FALLBACK_FAILED] Model request failed: HTTP 400.]\n\nUntouched: HTTP_400。");
    expect(zh).toContain("[错误：[STREAM_FALLBACK_FAILED] 模型请求未完成：HTTP 400。]");
    expect(roundDisplayContent({...msg400,content:header.replace("模型请求未完成：HTTP_400","需求检查未完成：连接超时")},copy=>copy.en)).toContain("Requirement check failed: connection timed out.");
    for(const quoted of [header+" appended",header.replace("HTTP_400","a response body"),"quote "+header]) {
      expect(roundDisplayContent({...msg400,content:quoted},copy=>copy.en)).toBe(quoted);
    }
    expect(roundDisplayContent({...msg400,status:"completed"},copy=>copy.en)).toBe(msg400.content);
    expect(roundDisplayContent({...msg400,role:"user"},copy=>copy.en)).toBe(msg400.content);
  });
  test("never labels failure, cancellation or a decision as completed", () => {
    expect(roundLabel({ ...msg, status: "completed" })).toBe("Completed");
    expect(roundLabel({ ...msg, status: "awaiting_user" })).toBe("Awaiting input");
    for (const status of ["failed", "degraded", "cancelled", "timed_out", "running"]) {
      expect(roundLabel({ ...msg, status })).not.toBe("Completed");
    }
    expect(roundLabel({ ...msg, kind: "error", status: "completed" })).toBe("Failed");
  });
  test("saved failures expose their trace without claiming completion", () => {
    for (const status of ["failed", "degraded", "timed_out"]) {
      expect(roundLabel({ ...msg, kind: "error", status, trace_id: "trace" })).toBe("Failed");
      expect(roundLabel({ ...msg, status, trace_id: "trace" })).toBe("Failed");
    }
    expect(roundLabel({ ...msg, role: "user", status: "failed", trace_id: "trace" })).toBeNull();
    expect(roundLabel({ ...msg, kind: "error", status: "completed", trace_id: "trace" })).toBe("Failed");
  });
  test("the outcome status distinguishes cancellation from an error that only mentions cancellation", () => {
    for (const kind of ["error","outcome"]) {
      const cancelled = {...msg, kind, status: "cancelled", trace_id:"trace"};
      expect(roundLabel(cancelled)).toBe("Cancelled");
      expect(roundLabel(cancelled, entry => entry.zh)).toBe("已取消");
    }
    expect(roundLabel({...msg, kind:"error", content:"TASK_CANCELLED", status:"failed"})).toBe("Failed");
  });
  test("a B opens its events from the shared tree trace, without A or sibling reasoning", () => {
    const events = ["root", "B", "sibling"].map((process_id, seq) => ({
      seq, process_id, time: "now", event: "reasoning_delta", delta: process_id,
    }));
    expect(roundTraceEvents(events, "B").map(event => event.delta)).toEqual(["B"]);
  });
  test("compact mode keeps receipts and elapsed time but not reasoning", () => {
    const event = { seq: 1, time: "now", process_id: "B" };
    expect(compactEventLine({ ...event, event: "reasoning_delta", delta: "private" })).toBeNull();
    expect(compactEventLine({ ...event, event: "tool_result", tool_name: "read_file", duration_ms: 60_001 })).toBe("Used · read_file · 1min,1s");
    expect(compactEventLine({ ...event, event: "tool_result", tool_name: "edit_file", is_error: true, error: "GITGO-E1234", duration_ms: 1 } as TraceRecord)).toContain("Tool failed · edit_file · 0.01s · GITGO-E1234");
  });
});
