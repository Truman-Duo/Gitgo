import { describe, expect, test } from "bun:test";
import { getProcessStream, publishProcessStreamEvent } from "./processStreams.js";

describe("process-scoped streams", () => {
  test("shows the completed subprocess response while its saved conversation is still loading", () => {
    const project = "outcome-gap", process_id = "worker";
    const send = (e: Parameters<typeof publishProcessStreamEvent>[1]) => publishProcessStreamEvent(project, e, "test");
    const response = "Example\n\n~~~text\nTASK_COMPLETE\n~~~\n\nCount: 3";
    send({event:"tool_result",process_id,tool_call_id:"check",tool_name:"inspect_native",is_error:false,result_preview:"3 exports"});
    send({event:"text_delta",process_id,visibility:"public",delta:response});
    send({event:"text_delta",process_id,visibility:"public",delta:"\nTASK_COMPLETE"});
    const before = getProcessStream(project,process_id)!;
    expect(before.text).toBe(response+"\nTASK_COMPLETE");
    send({event:"agent_terminal",process_id,status:"completed",outcome:{status:"completed",process_id,response}});
    const after = getProcessStream(project,process_id)!;
    expect(after.text).toBe(response);
    expect(after.activity?.filter(item=>item.kind==="draft")).toEqual([
      expect.objectContaining({text:response,visibility:"public",process_id}),
    ]);
    expect(after.tools).toHaveLength(1);
    expect(after.notices.at(-1)?.label).toBe("Subprocess finished");
    expect(before.text).toBe(response+"\nTASK_COMPLETE");
  });

  test("never publishes another actor's outcome, private text, or an unconfirmed edit to a draft", () => {
    const project = "outcome-boundaries";
    const examples = [
      {status:"completed",process_id:"other",response:"Example"},
      {status:"failed",response:"Example"},
      {status:"completed",response:"not present in public text"},
      {status:"completed",response:""},
      {status:"completed",response:"Example",privateDraft:true},
      {status:"completed",response:"Example",failed:true},
    ];
    examples.forEach((item,i) => {
      const process_id = "worker-"+i, draft = "Example\nTASK_COMPLETE";
      publishProcessStreamEvent(project,{event:"text_delta",process_id,delta:draft,visibility:item.privateDraft?"verbose":"public"},"test");
      publishProcessStreamEvent(project,{event:"agent_terminal",process_id,status:item.failed?"failed":"completed",
        outcome:{process_id,...item}},"test");
      const row = getProcessStream(project,process_id)!;
      expect(row.text).toBe(draft);
      expect(row.activity?.find(entry=>entry.kind==="draft")).toMatchObject({text:draft});
    });
  });

  test("separates a genuine call ID from a tool name on the restored index", () => {
    const project="receipt-restore", process_id="worker";
    const tool={process_id,tool_name:"read_file"};
    const send=(e: Parameters<typeof publishProcessStreamEvent>[1])=>publishProcessStreamEvent(project,e,"test");
    send({...tool,event:"toolcall_start",tool_call_id:"read_file",target:"first.txt"});
    send({...tool,event:"toolcall_start",tool_call_id:"next",target:"second.txt"});
    const second=getProcessStream(project,process_id)!.tools[1];
    expect(second).toMatchObject({target:"second.txt",tool_call_id:"next"});
    send({...tool,event:"tool_result",tool_call_id:"read_file",is_error:true,
      receipt:{succeeded:false,execution_state:"not_started",tool_name:"read_file",error_code:"TOOL_PERMISSION_DENIED"}});
    send({...tool,event:"toolcall_start"});
    send({...tool,event:"tool_result",is_error:false,result_preview:"legacy"});
    const tools=getProcessStream(project,process_id)!.tools;
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({target:"first.txt",approval:"denied"});
    expect(tools[1]).toEqual(second);
    expect(tools[1]?.approval).toBeUndefined();
    expect(tools[2]?.result_text).toBe("legacy");
  });
  test("keeps concurrent A and B text isolated", () => {
    const project = "stream-isolation-test";
    publishProcessStreamEvent(project, {
      event: "text_delta", process_id: "root-a", delta: "A says",
      visibility: "public",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent(project, {
      event: "reasoning_delta", process_id: "child-b", delta: "B thinks",
    }, "2026-01-01T00:00:01Z");
    expect(getProcessStream(project,"child-b")).toMatchObject({thinking:true,thinkingText:"B thinks"});
    publishProcessStreamEvent(project, {
      event: "text_delta", process_id: "child-b", delta: "B says",
      visibility: "public",
    }, "2026-01-01T00:00:01Z");

    expect(getProcessStream(project, "root-a")?.text).toBe("A says");
    expect(getProcessStream(project, "root-a")?.reasoning).toBe("");
    expect(getProcessStream(project, "child-b")?.text).toBe("B says");
    expect(getProcessStream(project, "child-b")?.reasoning).toBe("B thinks");
    expect(getProcessStream(project, "child-b")).toMatchObject({thinking:false,thinkingText:""});
  });

  test("seals a B transient stream at agent_terminal", () => {
    const project = "stream-terminal-test";
    publishProcessStreamEvent(project, {
      event: "reasoning_delta", process_id: "child-terminal", delta: "still thinking",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent(project, {
      event: "agent_terminal", process_id: "child-terminal", status: "completed",
    }, "2026-01-01T00:00:01Z");
    const stream = getProcessStream(project, "child-terminal");
    expect(stream?.reasoning).toBe("");
    expect(stream).toMatchObject({thinking:false,thinkingText:""});
    expect(stream?.notices.at(-1)?.label).toBe("Subprocess finished");
  });

  test("parks visible B progress when it asks the user instead of thinking forever", () => {
    publishProcessStreamEvent("project", {
      event: "reasoning_delta", process_id: "child-question", delta: "considering",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent("project", {
      event: "decision_required", process_id: "child-question",
      decision: {decision_id: "decision-1"},
    }, "2026-01-01T00:00:00Z");
    const row = getProcessStream("project", "child-question");
    expect(row?.reasoning).toBe("");
  });

  test("retains B reasoning, commentary, tool and diff in one ordered live timeline", () => {
    const project = "stream-timeline-test";
    const process = "child-timeline";
    publishProcessStreamEvent(project, {
      event: "reasoning_delta", process_id: process, delta: "inspect first",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent(project, {
      event: "text_delta", process_id: process, delta: "Reading the source.", visibility: "verbose",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent(project, {
      event: "toolcall_start", process_id: process, tool_call_id: "write", tool_name: "write_file",
    }, "2026-01-01T00:00:00Z");
    publishProcessStreamEvent(project, {
      event: "tool_result", process_id: process, tool_call_id: "write", tool_name: "write_file",
      is_error: false, result_preview: "saved", diff: "--- a/x\n+++ b/x\n+ok\n",
    }, "2026-01-01T00:00:00Z");
    const row = getProcessStream(project, process)!;
    expect(row.activity?.map(item => item.kind)).toEqual(["reasoning", "progress", "tool"]);
    expect(row.tools[0]?.diff).toContain("+++ b/x");
  });
});
