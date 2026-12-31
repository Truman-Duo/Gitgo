import { describe, expect, test } from "bun:test";
import {existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve, sep} from "node:path";
import {resolvePythonRuntime} from "./pythonRuntime.js";


import {EventEmitter} from "node:events";
import {
  buildNativeTaskCall, nativeHostCommand, NativeHostClient, NativeRequestTimeout, stringifyProtocolJson,
} from "./client.js";

describe("native task routing", () => {
  test("a local timeout keeps diagnostics and does not imply a failed write or a retry", async () => {
    const client:any = new NativeHostClient("unused","unused");
    const sent:any[] = [];
    client._ready = true;
    client.proc = {exitCode:null, stdin:{write:(line:string)=>sent.push(JSON.parse(line))}};
    const response = client.callTool("runtime.advancement", {project:"only",mode:"manual"}, 0.01);
    try {
      const error = await response.catch((caught:unknown)=>caught);
      expect(error).toBeInstanceOf(NativeRequestTimeout);
      expect(error.message).toContain("runtime.advancement");
      expect(sent.map(p=>p.operation)).toEqual(["runtime.advancement","host.cancel"]);
      expect(sent[1].arguments.request_id).toBe(sent[0].request_id);
    } finally {client.failAll(new Error("fixture closed"));}
  });
  test("native failure retains recovery details and the visible saved-adoption message", async () => {
    const client: any = new NativeHostClient("unused", "unused");
    let sent: any;
    client._ready = true;
    client.proc = {exitCode: null, stdin: {write: (text: string) => {sent = JSON.parse(text);}}};
    const pending = client.callTool("runtime.btw.adopt", {project: "demo"});
    const details = {owner_process_id: "owner-A", next_actions: [{action: "list_agents", process_id: "owner-A"}],
      adoption: {saved: true, status: "pending", change_id: "saved-change", continuation_status: "not_started"}};
    client.onData(JSON.stringify({protocol_version: 1, type: "response", request_id: sent.request_id, ok: false,
      error: {code: "CONTINUATION_ADOPTION_HANDOFF_REQUIRED",
        message: "The BTW adoption request was saved as pending. Continuation was not started.", details},
      private_state: "PRIVATE"}) + "\n");
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("CONTINUATION_ADOPTION_HANDOFF_REQUIRED");
    expect(error.message).toContain("saved as pending");
    expect(error.details).toEqual(details);
    expect(error.private_state).toBeUndefined();
    expect(client.pending.size).toBe(0);
  });
  for (const [code, signal] of [[0, null], [1, null], [null, "SIGTERM"]] as const) {
    test(`update shutdown requires a clean Host exit: ${code}/${signal}`, async () => {
      const client: any = new NativeHostClient("unused", "unused");
      const proc: any = new EventEmitter();
      proc.exitCode = null; proc.signalCode = null;
      proc.stdin = {end: () => setTimeout(() => proc.emit("exit", code, signal), 1)};
      client.proc = proc;
      if (code === 0) await client.close(true);
      else await expect(client.close(true)).rejects.toThrow("Host did not exit cleanly");
    });
  }
  test("correlated Host ACK adjusts the transport deadline and UTF8 chunks stay intact", async () => {
    const client: any = new NativeHostClient("unused", "unused");
    let sent: any;
    const events: any[] = [];
    client._ready = true;
    client.proc = {exitCode: null, stdin: {write: (text: string) => {sent = JSON.parse(text);}}};
    client.subscribeEvents((event: any) => events.push(event));
    const pending = client.callTool("runtime.chat", {project: "demo"}, 0.01);
    client.onData(JSON.stringify({protocol_version: 1, type: "event", project: "demo", request_id: sent.request_id,
      payload: {event: "runtime_ack", wait_timeout_seconds: 1}}) + "\n");
    await new Promise(resolve => setTimeout(resolve, 30));
    const bytes = Buffer.from(JSON.stringify({protocol_version: 1, type: "response", request_id: sent.request_id,
      ok: true, result: {response: "中文输出"}}) + "\n");
    for (const byte of bytes) client.onData(client.stdoutDecoder.write(Buffer.from([byte])));
    expect(await pending).toEqual({response: "中文输出"});
    expect(client.pending.size).toBe(0);
    expect(events).toEqual([expect.objectContaining({event: "runtime_ack", project: "demo"})]);
  });
  test("ordinary chat is never reclassified from project state", () => {
    const call = buildNativeTaskCall({ project: "demo", message: "new task" });
    expect(call.operation).toBe("runtime.chat");
    expect(call.arguments).toEqual({
      project: "demo", message: "new task",
      message_utf8_sha256: "90fa7fff4709814127b689289a22f0491d4c3577636ab42caa91b8a52dc886d1",
    });
  });

  test("rejects malformed UTF-16 before it reaches the Host", () => {
    expect(() => buildNativeTaskCall({project: "demo", message: "bad\udcaf"}))
      .toThrow("INPUT_ENCODING_CORRUPTED");
  });

  test("writes the process protocol as ASCII while preserving Unicode scalars", () => {
    const value = {message: "中文与罕见字符𠮷", nested: ["天气"]};
    const wire = stringifyProtocolJson(value);
    expect(Buffer.from(wire, "utf8").every(byte => byte < 0x80)).toBe(true);
    expect(wire).toContain("\\ud842\\udfb7");
    expect(JSON.parse(wire)).toEqual(value);
  });

  test("decision submission requires the full explicit identity", () => {
    const call = buildNativeTaskCall({
      project: "demo",
      message: "Option 1",
      decision: { task_id: "task-1", process_id: "process-1", decision_id: "decision-1" },
    });
    expect(call.operation).toBe("runtime.decision");
    expect(call.arguments).toMatchObject({
      task_id: "task-1", process_id: "process-1", decision_id: "decision-1",
    });
  });

  test("a reply transports only its identity and message, never the original question group or claimed authority",()=>{
    const decision:any={task_id:"t",process_id:"p",decision_id:"d",question:"q",questions:Array(8).fill({question:"long"}),
      options:[{label:"yes"}],approval_grant_id:"untrusted"};
    const call=buildNativeTaskCall({project:"demo",message:"actual reply",decision});
    expect(call.arguments).toMatchObject({task_id:"t",process_id:"p",decision_id:"d",message:"actual reply"});
    for(const field of ["question","questions","options","approval_grant_id"])expect(call.arguments).not.toHaveProperty(field);
  });

  test("installed product starts its bundled Host without exposing Python", () => {
    expect(nativeHostCommand("python", "C:\\Gitgo\\internal\\gitgo-host.exe")).toEqual({
      command: "C:\\Gitgo\\internal\\gitgo-host.exe", args: [],
    });
    const source = nativeHostCommand("python", "", "C:\\source checkout\\gitgo");
    expect(source.command).toBe("python");
    expect(source.args.slice(0, 2)).toEqual(["-u", "-c"]);
    expect(source.args[2]).toContain("sys.path.insert(0,sys.argv.pop(1))");
    expect(source.args[3]).toBe("C:\\source checkout\\gitgo");
  });
});


const sourcePython = resolvePythonRuntime();
const pythonAvailable = existsSync(sourcePython) || Boolean(Bun.which(sourcePython));
(pythonAvailable ? test : test.skip)("source Host imports the chosen checkout with embedded Python and spaces in its path", () => {
  const tempParent = resolve(tmpdir());
  const checkout = mkdtempSync(join(tempParent, "gitgo source host "));
  try {
    const module = join(checkout, "backend", "core");
    mkdirSync(module, {recursive: true});
    writeFileSync(join(checkout, "backend", "__init__.py"), "");
    writeFileSync(join(module, "__init__.py"), "");
    writeFileSync(join(module, "native_host.py"), "print('selected-worktree-host')");
    const command = nativeHostCommand(sourcePython, "", checkout);
    const result = Bun.spawnSync([command.command, ...command.args], {cwd: tempParent, timeout: 15000});
    expect(new TextDecoder().decode(result.stderr)).toBe("");
    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout).trim()).toBe("selected-worktree-host");
  } finally {
    // Delete only the freshly created fixture under the resolved temp parent.
    if (!resolve(checkout).startsWith(tempParent + sep)) throw new Error("Unexpected fixture location");
    rmSync(checkout, {recursive: true, force: true});
  }
});
