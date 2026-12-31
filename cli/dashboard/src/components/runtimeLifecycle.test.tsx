import React, {useState} from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync, Box, Text} from "@anthropic/ink";
import stripAnsi from "strip-ansi";
import {InputLayer, InputProvider} from "../input/runtime.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {RuntimeMenu} from "./RuntimeMenu.js";
import {RUNTIME_TABS} from "./RuntimeShell.js";
import {RuntimeContextPanel} from "./RuntimeContextPanel.js";
import {GovernancePanel} from "./GovernancePanel.js";
import {governanceSections} from "./governancePresentation.js";
import {enterProjectEffect} from "../effects/run.js";
import type {BackendClient} from "../backend/client.js";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
const wait = () => new Promise(resolve => setTimeout(resolve, 80));
function streams() {
  const stdin: any = new PassThrough();
  stdin.isTTY = true; stdin.setRawMode = () => stdin; stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = 120; stdout.rows = 36;
  const stderr: any = new PassThrough(); let output = "";
  stdout.on("data", (chunk: Buffer) => {output += chunk.toString();}); stderr.on("data", () => {});
  return {stdin, stdout, stderr, output: () => stripAnsi(output)};
}
const client: BackendClient = {ready: true, close() {}, async callTool(operation) {
  if (operation === "governance.quality") return {suggestion_count: 0, by_type: {}};
  return {};
}};
for (let tab = 0; tab < RUNTIME_TABS.length; tab++) {
  test(`runtime tab ${tab} returns to header then workspace with two Esc presses`, async () => {
    const io = streams();
    function Fixture() {
      const [closed, setClosed] = useState(false);
      const input = useTextInput();
      return closed ? <Text>WORKSPACE RETURNED</Text> : <RuntimeMenu client={client} project="demo" processes={{}}
        cols={120} rows={36} cmdInput={input} onFooter={() => {}}
        onDismiss={() => setClosed(true)}/>;
    }
    // Match the bounded workspace. A non-TTY stream alone has no usable flex height.
    const root = renderSync(<InputProvider><Box width={120} height={36} flexDirection="column"><Fixture/></Box></InputProvider>, {...io, patchConsole: false, exitOnCtrlC: false});
    try {
      await wait();
      for (let i = 0; i < tab; i++) { io.stdin.write("\x1b[C"); await wait(); }
      if (RUNTIME_TABS[tab]?.id === "governance") {
        const lines = io.output().split("\n");
        const lastQuality = lines.findLastIndex(line => line.includes("Quality") && line.includes("Patterns"));
        expect(lastQuality).toBeGreaterThan(0);
        expect(lines[lastQuality - 1]).toContain("─");
      }
      io.stdin.write("\r"); await wait();
      io.stdin.write("\x1b"); await wait();
      expect(io.output()).not.toContain("WORKSPACE RETURNED");
      io.stdin.write("\x1b"); await wait();
      expect(io.output()).toContain("WORKSPACE RETURNED");
    } finally {root.unmount(); root.cleanup(); io.stdin.destroy(); io.stdout.destroy(); io.stderr.destroy();}
  });
}
test("missing workspace never navigates, success waits for backend preflight and stale replies are ignored", async () => {
  const actions: any[] = [];
  let resolve!: (value: any) => void;
  const waiting = {...client, callTool: () => new Promise<any>(r => {resolve = r;})};
  const entry = enterProjectEffect(waiting, "demo", a => actions.push(a));
  expect(actions).toEqual([]);
  resolve({ok: true}); await entry;
  expect(actions[0]).toMatchObject({type: "navigate", scene: "workspace", patch: {activeProject: "demo"}});
  actions.length = 0;
  await enterProjectEffect({...client, callTool: async () => {throw new Error("WORKSPACE_NOT_FOUND: C:/gone");}}, "gone", a => actions.push(a));
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({type: "set_cmd_result"});
  expect(actions[0].text).toContain("C:/gone");
  for(const due of [null,"2026-12-16T14:34:23+08:00"]){
    actions.length=0;
    const missing={code:"WORKSPACE_NOT_FOUND",message:"Workspace does not exist",details:{workspace:"C:/gone",archive_at:due}};
    await enterProjectEffect({...client,callTool:async()=>{throw missing;}},"gone",a=>actions.push(a),()=>true,"zh");
    expect(actions[0].text).toContain("未找到工作区 · C:/gone");
    expect(actions[0].text.includes("自动归档")).toBe(Boolean(due));
    expect(actions[0].text).not.toContain("WORKSPACE_NOT_FOUND");
  }
  actions.length = 0;
  await enterProjectEffect(client, "demo", a => actions.push(a), () => false);
  expect(actions).toEqual([]);
});
test("governance summaries retain zero, distinguish missing metrics and explain empty samples", () => {
  const quality = governanceSections(0, {suggestion_count: 0, by_type: {scan: {total: 2, acceptance_rate: 0}}});
  expect(quality[0]!.lines[0]).toContain("0 suggestions");
  expect(quality[1]!.lines[0]).toContain("0% accepted");
  expect(governanceSections(0, {})[0]!.lines[0]).toContain("— suggestions");
  expect(governanceSections(1, {trial_impact: {total_accepted: 0}})[2]!.lines).toContain("No accepted trial samples yet.");
  expect(governanceSections(2, {items: []})).toEqual([]);
  expect(governanceSections(3, {releases: []})).toEqual([]);
  const feed = governanceSections(2, {items: [{operation: "completion_gate", timestamp: "2026-10-17T00:00:00Z", status: "info", detail: {process_id: "abcdefgh-long-internal-id", reason: "provider_phase"}}]});
  expect(feed[0]!.title).toContain("Completion check");
  expect(feed[0]!.lines).toEqual(["Model request phase"]);
});
test("governance feed presents recorded facts and actor names in each language", () => {
  const id = "c3ce6875-07b7-4f23-9b18-e8b1e918308e";
  const feed = {items: [
    {operation: "policy_check_result", status:"warning", source:"history", detail:{identity_integrity:[{message:"observed"}], contract_drift:[]}},
    {operation: "governance_snapshot", status:"info", source:"trace", detail:{signal_count:0, process_id:id, phase:"turn_boundary"}},
    {operation: "governance_drift", status:"alert", source:"history", detail:{message:"Identity files missing: CLAUDE.md, .gitignore. Project identity may be compromised."}},
    {operation: "completion_gate", status:"info", detail:{reason:"[COMPLETION FEEDBACK]\nThe completion evaluator rejected this submission. These gate records describe this evaluation, not an instruction to repeat successful effects:\n[{\"gate_id\":\"gate_private\"}]" }},
    {operation: "rejection", status:"info", detail:{message:"My source_note", reason:"Identity files missing: sample"}},
  ]};
  const zh = governanceSections(2,feed,c=>c.zh,new Map([[id, "目录核对"]]));
  expect(zh[0]!.title).toContain("策略检查");
  expect(zh[0]!.lines.join(" ")).toContain("项目标识完整性 1");
  expect(zh[1]!.lines.join(" ")).toContain("轮次交界");
  expect(zh[1]!.lines.join(" ")).toContain("治理信号 0");
  expect(zh[1]!.lines.join(" ")).toContain("目录核对");
  expect(zh[2]!.lines[0]).toContain("缺少项目标识文件");
  expect(zh[2]!.lines[0]).toContain("CLAUDE.md, .gitignore");
  expect(zh[3]!.lines.join(" ")).toContain("交付检查未通过");
  expect(zh[4]!.lines).toEqual(["My source_note","Identity files missing: sample"]);
  const en = JSON.stringify(governanceSections(2,feed));
  expect(en).toContain("Identity files missing: CLAUDE.md");
  expect(en).toContain("Project identity 1");
  expect(en).toContain("Governance signals 0");
  for (const result of [en,JSON.stringify(zh)]) {
    expect(result).not.toContain("c3ce6875");
    expect(result).not.toContain("gate_private");
    expect(result).not.toContain("turn_boundary");
  }
});
test("context process selection retains identity after polling order changes", async () => {
  const io = streams(); let change!: () => void;
  const process = (id: string, name: string, model: string, created: string) => ({process_id: id, display_name: name,
    model_id: model, created_at: created, context: {limit: 10000, used_tokens: 500, epoch: 0}, actor_kind: "worker"} as any);
  const a = process("a", "a very long process name with spaces 中文名称", "model-a", "1");
  const b = process("b", "another long label repeated many times", "model-b", "2");
  function Fixture() {
    const [rows, setRows] = useState({a, b});
    change = () => setRows({a: {...a, created_at: "3"}, b});
    return <RuntimeContextPanel project="demo" processes={rows} onDismiss={() => {}}/>;
  }
  const root = renderSync(<InputProvider><Fixture/></InputProvider>, {...io, patchConsole: false, exitOnCtrlC: false});
  try {
    await wait(); io.stdin.write("\x1b[C"); await wait();
    expect(io.output()).toContain("model-b");
    change(); await wait();
    expect(io.output().slice(-2000)).toContain("model-b");
  } finally {root.unmount(); root.cleanup(); io.stdin.destroy(); io.stdout.destroy(); io.stderr.destroy();}
});


test("governance keeps the project and a single accurate page header across long and short results", async () => {
  const io=streams();
  io.stdout.isTTY=true;
  io.stdout.rows=20;
  io.stdout.columns=76;
  const calls:string[]=[];
  const backend:BackendClient={...client,async callTool(_op,args={}){
    const old=Boolean(args.cursor);
    calls.push(args.cursor as string);
    if (old && calls.length === 2) throw new Error("Interrupted test read");
    await new Promise(resolve=>setTimeout(resolve,40));
    return {items:Array.from({length:old?1:20},(_,n)=>({
      operation: "policy_check_result", status:"info", source:"history",
      detail:{message:(old?"Older ":"Today ")+n}, timestamp:"2026-10-17T00:00:00Z",
    })),page:{has_more:!old,next_cursor:old?null:"older-page"}};
  }};
  const root=renderSync(<InputProvider><Box height={20} flexDirection="column"><GovernancePanel
    client={backend} project="Shelf sample" initialTab={2} cols={76} onDismiss={()=>{}}/></Box></InputProvider>,
    {...io,patchConsole:false,exitOnCtrlC:false});
  const ink:any=instances.get(io.stdout);
  ink.setAltScreenActive(true);ink.onRender();
  const lines=()=>{
    const screen=ink.frontFrame.screen;
    return Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||" ").join("").trim());
  };
  try{
    await wait();await wait();
    expect(lines()).toContain("Shelf sample");
    expect(lines().filter(s=>s.startsWith("Page "))).toEqual(["Page 1 · 20 events"]);
    io.stdin.write("\x1b[6~");await wait();
    expect(lines().join(" ")).toContain("Interrupted test read");
    for(let i=0;i<2;i++){
      io.stdin.write("\x1b[6~\x1b[6~");await wait();await wait();
      expect(lines()).toContain("Shelf sample");
      expect(lines().filter(s=>s.startsWith("Page "))).toEqual(["Page 2 · 1 event · End of history"]);
      expect(lines()).toContain("Older 0");
      io.stdin.write("\x1b[5~");await wait();
      expect(lines()).toContain("Shelf sample");
      expect(lines().filter(s=>s.startsWith("Page "))).toEqual(["Page 1 · 20 events"]);
      expect(lines()).toContain("Today 0");
    }
    expect(calls).toEqual(["","older-page","older-page","older-page"]);
  } finally {root.unmount();root.cleanup(); io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
});

test("runtime Feed owns its paging keys and preview tools cannot archive before entering", async () => {
  const io = streams(); const calls: any[] = [];
  const backend: BackendClient = {...client, async callTool(operation, args = {}) {
    calls.push({operation,args});
    if(operation === "governance.feed") return {items: [{operation: "scan", timestamp: "2026-10-17T00:00:00Z", status: "success"}],page: {has_more: !args.cursor,next_cursor: args.cursor ? null : "older-page"}};
    if(operation === "runtime.tools.list") return {tools: [{name: "test-tool",version: 1,state: "active"}]};
    return {};
  }};
  function Fixture() {
    const input = useTextInput();
    return <InputLayer priority={100}><RuntimeMenu client={backend} project="demo" processes={{}}
      cols={120} rows={36} cmdInput={input} onFooter={() => {}} onDismiss={() => {}}/></InputLayer>;
  }
  const root = renderSync(<InputProvider><Fixture/></InputProvider>,{...io,patchConsole:false,exitOnCtrlC:false});
  try {
    await wait();
    for(let i=0;i<2;i++){io.stdin.write("\x1b[C");await wait();}
    io.stdin.write("\r");await wait();
    for(let i=0;i<2;i++){io.stdin.write("\x1b[C");await wait();}
    io.stdin.write("\x1b[6~");await wait();
    expect(calls).toContainEqual({operation:"governance.feed",args:{project:"demo",limit:20,cursor:"older-page"}});
    io.stdin.write("\x1b");await wait();
    for(let i=0;i<3;i++){io.stdin.write("\x1b[C");await wait();}
    expect(calls.some(c=>c.operation==="runtime.tools.archive")).toBe(false);
    io.stdin.write("\r");await wait();
    expect(calls.some(c=>c.operation==="runtime.tools.archive")).toBe(false);
    io.stdin.write("\r");await wait();
    expect(calls.some(c=>c.operation==="runtime.tools.archive")).toBe(false);
    expect(io.output()).toContain("Viewing does not mount");
    io.stdin.write("\r");await wait();
    expect(io.output()).toContain("Confirm archive");
    expect(calls.some(c=>c.operation==="runtime.tools.archive")).toBe(false);
    io.stdin.write("\x1b");await wait();
    expect(calls.some(c=>c.operation==="runtime.tools.archive")).toBe(false);
    io.stdin.write("\r");await wait();io.stdin.write("\r");await wait();
    expect(calls).toContainEqual({operation:"runtime.tools.archive",args:{project:"demo",name:"test-tool"}});
  } finally {root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
});


for (const height of [24, 36, 48]) {
  test(`lesson action footer stays at the viewport bottom at ${height} rows`, async () => {
    const io = streams(); io.stdout.rows = height;
    function Fixture() {
      const input = useTextInput();
      return <Box width={120} height={height} flexDirection="column"><RuntimeMenu client={client} project="demo" processes={{}}
        cols={120} rows={height} cmdInput={input} onFooter={() => {}} onDismiss={() => {}}
        experiencePending={{projectId:"demo",state:"ready",review:null,refresh:()=>{},
          items:[{kind:"run_to_instance",pending_id:"candidate",version:"v1",summary:"Keep this observation"}]}}/></Box>;
    }
    const root=renderSync(<InputProvider><Fixture/></InputProvider>,{...io,patchConsole:false,exitOnCtrlC:false});
    try {
      await wait();
      const screen=(instances.get(io.stdout) as any).frontFrame.screen;
      const lines=Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||" ").join(""));
      const actions=lines.findIndex(line=>line.includes("Pending (1)")&&line.includes("Proposals")&&line.includes("Search"));
      expect(lines[height-1]).not.toContain("Harvest");
      expect(actions).toBe(height-1);expect(lines.join("\n")).not.toContain("Tab list/actions");
    } finally {root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
  });
}
