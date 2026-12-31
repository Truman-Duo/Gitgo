import React from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync, Text} from "@anthropic/ink";
import {NativeHostClient, NativeOperationError} from "../backend/client.js";
import {useChat, reconcileChatMessages} from "./useChat.js";

test("a rejected round keeps its active card; transport acceptance cannot mark it answered", async () => {
  const decision: any = {decision_id: "card", task_id: "task", process_id: "process",
    question: "Question", kind: "clarification", options: [], allow_free_form: true,
    questions: [{node_id: "need", question: "What do you need?", options: [], allow_free_form: true}]};
  let hook: ReturnType<typeof useChat>;
  let admitted = false;
  class Client extends NativeHostClient {
    get ready() {return true;}
    async sendTaskStreaming(_args: any, callbacks: any) {
      callbacks.onAcknowledged({stage: "accepted", request_id: "transport"});
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(hook!.pendingDecision?.decision_id).toBe("card");
      expect(hook!.messages.find(row => row.decision)?.decision_answer).toBeUndefined();
      if (!admitted) {callbacks.onError(new Error("DECISION_ROUND_INVALID")); return;}
      callbacks.onAcknowledged({stage: "admitted", request_id: "transport", process_id: "process", task_id: "task"});
      callbacks.onComplete({outcome: {task_id: "task", process_id: "process", status: "completed", response: "Adopted"}});
    }
  }
  const client = new Client("unused", "unused");
  const seed: any[] = [{message_id: "decision:card", role: "assistant", content: "Question", decision, status: "awaiting_user"}];
  function Probe() {hook = useChat(client, "project", undefined, seed, decision); return <Text>{hook.pendingDecision?.question || "done"}</Text>;}
  const stdin: any = new PassThrough(); stdin.isTTY = false;
  const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = 100; stdout.rows = 24;
  stdout.on("data", () => {});
  const instance = renderSync(<Probe />, {stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false});
  try {
    await new Promise(resolve => setTimeout(resolve, 30));
    await hook!.send("not a valid round");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hook!.pendingDecision?.decision_id).toBe("card");
    expect(hook!.submitManual("must not answer this decision")).toBe("waiting");
    expect(hook!.messages.find(row => row.decision)?.decision_answer).toBeUndefined();
    expect(hook!.messages.some(row => row.content.includes("DECISION_ROUND_INVALID"))).toBe(true);
    expect(reconcileChatMessages(seed, hook!.messages).some(row => row.content.includes("DECISION_ROUND_INVALID"))).toBe(true);
    admitted = true;
    await hook!.send(JSON.stringify({answers: {need: "markdown reader"}}));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hook!.pendingDecision).toBeNull();
    expect(hook!.messages.find(row => row.decision)?.status).toBe("answered");
    expect(hook!.messages.some(row => row.content === "Adopted")).toBe(true);
  } finally {instance.unmount(); instance.cleanup(); stdin.destroy(); stdout.destroy();}
});

test("manual delegation waits for admission, keeps refusals out of chat and never falls back to an ordinary request", async () => {
  const sent: any[] = [];
  const acknowledgements: string[] = [];
  const tools: string[] = [];
  let release!: () => void;
  let mode: "busy" | "offline" | "lost" | "admit" | "fail" = "busy";
  class Client extends NativeHostClient {
    get ready() { return mode !== "offline"; }
    async callTool(name: string) {
      tools.push(name);
      return {proposals: []};
    }
    async sendTaskStreaming(args: any, callbacks: any) {
      sent.push(args);
      callbacks.onAcknowledged({stage:"accepted", request_id:"transport"});
      await new Promise<void>(resolve => {release = resolve;});
      if (mode === "busy") return callbacks.onError(new NativeOperationError("SUPERVISOR_BUSY", "busy", {}));
      if (mode === "lost") return callbacks.onError(new Error("disconnected"));
      callbacks.onAcknowledged({stage:"admitted", request_id:"transport", task_id:"admitted-job", process_id:"main"});
      await new Promise<void>(resolve => {release = resolve;});
      callbacks.onComplete({outcome: {task_id:"admitted-job", process_id:"main",
        status:mode === "fail" ? "failed" : "completed", response:"Done"}});
    }
  }
  let hook!: ReturnType<typeof useChat>;
  const client = new Client("unused", "unused");
  const seed: any[] = [];
  function Probe() {
    hook = useChat(client, "shelf", {projectId:"p", workspace:"tmp"}, seed, null);
    return <Text>{hook.messages.length}</Text>;
  }
  const stdin:any = new PassThrough();
  const stdout:any = new PassThrough();
  stdout.columns=100; stdout.rows=24; stdout.on("data", () => {});
  const app = renderSync(<Probe/>, {stdin, stdout, stderr:stdout, patchConsole:false, exitOnCtrlC:false});
  const tick = () => new Promise(resolve => setTimeout(resolve, 30));
  try {
    await tick();
    const pending = hook.submitManual("first");
    if (typeof pending === "string") throw new Error("busy before request");
    void pending.then(state => acknowledgements.push(state));
    expect(hook.submitManual("duplicate")).toBe("busy");
    await tick();
    expect(acknowledgements).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({manual_delegation:true, project:"shelf", message:"first",
      expected_project_id:"p", expected_workspace:"tmp"});
    release();
    expect(await pending).toBe("busy");
    await tick();
    expect(hook.messages).toHaveLength(0);
    expect(hook.activeExecution).toBeNull();
    expect(hook.streaming).toBeNull();
    mode = "offline";
    expect(await hook.submitManual("retry")).toBe("rejected");
    await tick();
    expect(sent).toHaveLength(1);
    mode = "lost";
    const lost = hook.submitManual("transport failure");
    release();
    expect(await lost).toBe("unconfirmed");
    await tick();
    expect(hook.messages).toHaveLength(0);
    mode = "admit";
    const submitted = hook.submitManual("retry after checking");
    release();
    expect(await submitted).toBe("admitted");
    expect(hook.submitManual("duplicate")).toBe("busy");
    mode = "fail";
    release();
    await tick();
    expect(sent).toHaveLength(3);
    expect(tools).toEqual(["lesson.harvest.list"]);
    expect(hook.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["retry after checking"]);
    expect(hook.messages.find(m => m.kind === "error")?.status).toBe("failed");
  } finally {app.unmount(); app.cleanup(); stdin.destroy(); stdout.destroy();}
});
