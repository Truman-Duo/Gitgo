import React from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import chalk from "chalk";
import {Box, renderSync, useTerminalSize} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {selectedRows,focusedHeader} from "../testing/selectedRows.js";
import {InputProvider} from "../input/runtime.js";
import {LanguageContext} from "../ui/PageFrame.js";
import {useTextInput} from "../hooks/useTextInput.js";
// Keep exercising the shared revision/idempotency controller independently of navigation.
import {PublishItemPanel as PublishWorkspacePanel} from "./PublishWorkspacePanel.js";
import {createPublishStateStore, type PublishLocalState} from "../state/publishLocalState.js";

const wait = () => new Promise(resolve => setTimeout(resolve, 80));

test("header focus hides input and only Enter opens content", async () => {
  const calls: string[]=[];
  const client:any={async callTool(op:string,args:any){calls.push(op);return candidate(args.project);}};
  const io=mount(client);
  try {
    await wait();expect(io.footer()?.hidden).toBe(true);
    await io.send("/");await io.send("\x1b[B");await io.send("\t");
    expect(io.footer()?.hidden).toBe(true);expect(calls).toEqual(["publish.items"]);
    await io.send("\r");expect(io.footer()?.hidden).toBe(true);
    await io.send("\x1b");expect(io.footer()?.hidden).toBe(true);
  }finally{io.close();}
});

test("Publish discovers live commands and completion never executes a partial mutation", async () => {
  const calls: string[] = [];
  let allowed = ["verify"];
  const client: any = {async callTool(operation: string, args: any) {
    calls.push(operation);
    const value = candidate(args.project);
    Object.assign(value.items[0], {allowed_actions: allowed});
    return operation === "publish.items" ? value : {request_id: args.request_id,
      operation_id: "verify", effect_state: "committed", item: value.items[0]};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart();
    expect(io.footer().suggestions.map((row: any) => row.label)).toContain("/verify");
    expect(io.footer().suggestions.map((row: any) => row.label)).not.toContain("/execute");
    await io.send("ver"); await io.send("\r");
    expect(io.footer().cmdInput.value).toBe("/verify");
    expect(calls).toEqual(["publish.items"]);
    await io.send("\r"); expect(calls.filter(row => row === "publish.verify")).toHaveLength(1);
    allowed = ["execute"];
    await io.commandStart(); await io.send("refresh"); await io.send("\r");
    await io.commandStart();
    expect(io.footer().suggestions.map((row: any) => row.label)).toContain("/execute");
    expect(io.footer().suggestions.map((row: any) => row.label)).not.toContain("/verify");
    await io.send("\x1b[B"); await io.send("\t");
    expect(io.footer().cmdInput.value.startsWith("/")).toBe(true);
    expect(calls.filter(row => row === "publish.execute")).toHaveLength(0);
  } finally { io.close(); }
});

test("role flow is separate from Git history and returns from node evidence without mutations", async () => {
  const calls: string[] = [];
  const client: any = {async callTool(operation: string, args: any) {
    calls.push(operation);
    const value = candidate(args.project);
    Object.assign(value.items[0], {candidate: {role: "trial", source_ref: "refs/heads/contribution", oid: "a".repeat(40)},
      plan: {destination: "formal", method: "squash", target_ref: "refs/heads/main", expected_target_oid: "b".repeat(40)}});
    return value;
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("flow"); await io.send("\r");
    expect(io.text()).toContain("三角色流转"); expect(io.text()).toContain("试验 · refs/heads/contribution"); expect(io.text()).toContain("正式 · refs/heads/main");
    expect(io.text()).not.toContain("工作区 · HEAD");
    expect(io.text()).not.toContain("FIXED_CANDIDATE");
    expect(io.text()).toContain("记录 · 已记录");
    await io.send('/help');await io.send('\r');expect(io.text()).toContain('查看已保存计划及实际处理步骤');
    await io.send('\x1b');expect(io.text()).toContain('三角色流转');expect(io.text()).toContain('试验');
    expect(io.footer()?.hidden).toBe(true);expect(calls).toEqual(['publish.items']);
    await io.resize(40, 20);
    expect(io.viewport().scrollTop).toBe(0);
    expect(io.selected().length).toBeGreaterThan(0);
    expect(io.text()).not.toContain("› ");
    for (let index = 0; index < 20; index++) await io.send("\x1b[B");
    expect(calls).toEqual(["publish.items"]);
    for (let index = 0; index < 20; index++) await io.send("\x1b[A");
    await io.send("\r"); expect(io.text()).not.toContain("三角色流转");
    await io.send("\x1b"); expect(io.text()).toContain("三角色流转");
    expect(calls).toEqual(["publish.items"]);
  } finally { io.close(); }
});

test("observed checks without a Git result do not become pending integrations",async()=>{
  const oid="e".repeat(40);
  const client:any={async callTool(_op:string,args:any){
    const value=candidate(args.project);
    Object.assign(value.items[0],{
      operations:[{id:"environment",kind:"verify",state:"observed",outcome:"passed",binding:"current"}],
      evidence:[{id:"environment",binding:"current",kind:"project_test",outcome:"passed",
        checks:[{check:{target:"shelf.py"},passed:true,seed_results:[{seed:42,exit_code:0,duration_ms:469.00000000005,output_tail:"five checks"}]}]}],
      candidate_oid:oid, plan:{destination:"formal",method:"squash",target_ref:"refs/heads/publish/formal",contributions:[{role:"workspace",source_ref:oid,oid}]},
      nodes:[{id:"verify",status:"passed",reason:"FORMAL_READY"}]});
    return value;
  }};
  const io=mount(client);
  try {
    await wait();await io.commandStart();await io.send("flow");await io.send("\r");await io.send("\r");
    expect(io.text()).toContain("核对 · 通过");
    expect(io.text()).toContain("469 毫秒");
    expect(io.text()).not.toContain("已核对结果: 待核对");
    expect(io.text()).not.toContain("469.00");
    expect(io.text().split(oid)).toHaveLength(2);
  }finally{io.close();}
});

test("selecting a Flow action uses the same revision-bound command path",async()=>{
  const calls:{op:string;args:any}[]=[];
  const client:any={async callTool(op:string,args:any){
    calls.push({op,args});const value=candidate(args.project);
    Object.assign(value.items[0],{allowed_actions:["verify"],revision:9});
    return op==="publish.items"?value:{request_id:args.request_id,operation_id:"check",effect_state:"committed",item:value.items[0]};
  }};
  const io=mount(client);
  try{
    await wait();await io.commandStart();await io.send("flow");await io.send("\r");
    await selectField(io, "运行检查");
    expect(calls.filter(row=>row.op!=="publish.items")).toHaveLength(0);
    await io.send("\r");
    expect(calls.filter(row=>row.op==="publish.verify")).toHaveLength(1);
    expect(calls.find(row=>row.op==="publish.verify")?.args).toMatchObject({item_id:"fixed-item",expected_revision:9});
  }finally{io.close();}
});

test("platform search pagination preserves its repository query and does not send a draft", async () => {
  const calls: {operation: string; args: any}[] = [];
  const client: any = {async callTool(operation: string, args: any) {
    const value = candidate(args.project);
    Object.assign(value.items[0], {allowed_actions: ["collaborate"], collaboration: {drafts: [], snapshots: [{
      id: "search-fixed", binding: "current", target: {kind: "github", instance: "https://github.com", repository: "team/repo", account: "alice"},
      resource: {kind: "issues"}, page: 1, query: "release fix", documents: [], more: true}]}});
    if (operation === "publish.items") return value;
    calls.push({operation, args});
    return {request_id: args.request_id, operation_id: "next", effect_state: "committed", item: value.items[0]};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("platform-more"); await io.send("\r");
    expect(calls).toHaveLength(1);
    expect(calls[0].operation).toBe("publish.collaborate");
    expect(calls[0].args).toMatchObject({action: "search", query: "release fix", page: 2, item_id: "fixed-item", expected_revision: 1});
    expect(calls[0].args.target.repository).toBe("team/repo");
  } finally { io.close(); }
});

for(const target of ["package","comment","no-comments"] as const) test(`Publish uses bound ${target} options without asking for record IDs`,async()=>{
  const writes:any[]=[];
  const client:any={async callTool(operation:string,args:any){
    const data=candidate(args.project);
    Object.assign(data.items[0],{allowed_actions:["collaborate","export"],
      packages:["one","two"].map(id=>({id,version:id,filename:id+".zip"})),
      collaboration:{drafts:[],snapshots:[{id:"snapshot",binding:"current",resource:{kind:"issue",number:2},
        target:{kind:"github",instance:"https://github.com",repository:"team/repo",account:"alice"},
        comments:target==="comment"?[{id:"123",body:"Heading"},{id:"456",body:"Details"}]:[]}]}});
    if(operation==="publish.items")return data;
    writes.push({operation,args});
    return {request_id:args.request_id,operation_id:"local",effect_state:"committed",item:data.items[0]};
  }};
  const io=mount(client);
  try {
    await wait();await io.commandStart();await io.send(target==="package"?"export":"reply");await io.send("\r");
    if(target!=="package")await io.send("\x1b[B");
    await io.send("\r");expect(io.footer().hidden).toBe(true);
    if(target==="no-comments"){
      expect(io.text()).toContain("本次读取没有此类记录");await io.send("\x13");expect(writes).toHaveLength(0);
      return;
    }
    await io.send("\x1b[C");await io.send("\r");expect(io.footer().hidden).toBe(true);
    expect(writes).toHaveLength(0);
    expect(io.text()).toContain(target==="package"?"one.zip":"Details");
    await io.send("\x1b[B");await io.send("\r");expect(io.footer().kind).toBe("normal");
    await io.send(target==="package"?"local-dir":"Thanks");await io.send("\r");await io.send("\x13");
    expect(writes[0]).toMatchObject(target==="package"?{operation:"publish.export",args:{package_id:"one"}}:
      {operation:"publish.collaborate",args:{action:"draft",snapshot_id:"snapshot",draft:{reference:{kind:"comment",id:"456"}}}});
  } finally {io.close();}
});

test("closing a platform issue creates a fixed-snapshot draft requiring a separate send", async () => {
  const calls: {operation: string; args: any}[] = [];
  const client: any = {async callTool(operation: string, args: any) {
    const value = candidate(args.project);
    Object.assign(value.items[0], {allowed_actions: ["collaborate"], collaboration: {drafts: [], snapshots: [{
      id: "issue-observed", binding: "current", target: {kind: "github", instance: "https://github.com", repository: "team/repo", account: "alice"},
      resource: {kind: "issue", number: 7}, page: 1, document: {id: "7", title: "Fixed issue", state: "open", body: "old"}}]}});
    if (operation === "publish.items") return value;
    calls.push({operation, args});
    return {request_id: args.request_id, operation_id: "draft", effect_state: "committed", item: value.items[0]};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("state"); await io.send("\r");
    expect(calls).toHaveLength(0); await io.send("\r"); expect(calls).toHaveLength(0); await io.send("\x1b"); await io.send("\x13");
    expect(calls).toHaveLength(1); expect(calls[0].operation).toBe("publish.collaborate");
    expect(calls[0].args).toMatchObject({action: "draft", snapshot_id: "issue-observed", draft: {kind: "state", state: "closed", body: ""}});
  } finally { io.close(); }
});
function snapshot(project: string, title = "候选 🚀", count = 3) {
  return {schema_version: 1, project, snapshot_id: project, total: count, next_cursor: null,
    items: Array.from({length: count}, (_, index) => ({
      id: `${project}-${index}`, title: `${title} ${index}`, label: `TEST-${index}`, status: "needs_reconciliation",
      current_node: "verify", recorded: {synced: true, pushed: true}, source: {state_ref: null},
      nodes: [{id: "record", status: "recorded", reason: "LEGACY_RECORD_ONLY"},
        {id: "verify", status: "needs_reconciliation", reason: "LEGACY_CANDIDATE_UNBOUND"},
        {id: "integrate", status: "unverified", reason: "RESULT_OID_UNRECORDED"},
        {id: "push", status: "unverified", reason: "REMOTE_RESULT_UNVERIFIED"}],
    }))};
}

function candidate(project: string, status = "prepared", revision = 1) {
  const value = snapshot(project, "待接手贡献", 1);
  Object.assign(value.items[0], {id: "fixed-item", identity_kind: "stable_item", kind: "candidate", revision,
    status, binding: "current", reason: status === "adopted" ? "ADOPTED_REWORK_REQUIRED" : "CHECKS_FAILED_ADOPTION_AVAILABLE",
    owner: "maintainer", rework: "修复失败并复评", candidate_oid: "a".repeat(40), target: "refs/heads/publish/work",
    candidate: {role: "workspace", source_ref: "HEAD", oid: "a".repeat(40)},
    evidence: [{id: "check", binding: "current", kind: "git_diff_check", outcome: "failed", summary: "trailing whitespace"}],
    allowed_actions: status === "prepared" ? ["plan", "revise", "adopt"] : ["revise"],
    nodes: [{id: "record", status: "recorded", reason: "FIXED_CANDIDATE"},
      {id: "verify", status: "failed", reason: "BOUNDED_CHECKS_ONLY"},
      {id: "integrate", status, reason: status === "adopted" ? "ADOPTED_REWORK_REQUIRED" : "CHECKS_FAILED_ADOPTION_AVAILABLE"}],
  });
  return value;
}

test("a running verification remains pausable and resume does not run another check", async () => {
  let status = "prepared", revision = 1;
  const calls: {op: string; args: any}[] = [];
  let finish: ((value: any) => void) | undefined;
  let verifyArgs: any;
  const view = (project: string) => {
    const result = candidate(project, status, revision);
    Object.assign(result.items[0], {reason: status === "paused" ? "PUBLISH_PAUSED" : "CHECK_OPERATION_INCOMPLETE",
      allowed_actions: status === "paused" ? ["resume"] : ["verify", "pause", "reconcile"]});
    return result;
  };
  const client: any = {callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return Promise.resolve(view(args.project));
    if (op === "publish.item") return Promise.resolve({item: view(args.project).items[0]});
    if (op === "publish.verify") {
      status = "checking"; revision = 2; verifyArgs = args;
      return new Promise(resolve => { finish = resolve; });
    }
    if (op === "publish.pause") { status = "pausing"; revision = 3; }
    if (op === "publish.resume") { status = "prepared"; revision = 5; }
    return Promise.resolve({request_id: args.request_id, operation_id: "operation", effect_state: "committed", item: view(args.project).items[0]});
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); await wait(); };
  try {
    await wait(); await command("verify");
    expect(io.text()).toContain("可用 /pause 请求暂停");
    await command("pause");
    expect(calls.find(c => c.op === "publish.pause")!.args.expected_revision).toBe(2);
    status = "paused"; revision = 4;
    finish!({request_id: verifyArgs.request_id, operation_id: "check", effect_state: "committed", item: view("one").items[0]});
    await wait(); await command("resume");
    expect(calls.find(c => c.op === "publish.resume")!.args.expected_revision).toBe(4);
    expect(calls.filter(c => c.op === "publish.verify")).toHaveLength(1);
    expect(calls.some(c => c.op === "publish.execute")).toBe(false);
  } finally { io.close(); }
});

test("Formal preparation, verification and integration require separate commands bound to current revisions", async () => {
  const calls: {op: string; args: any}[] = [];
  let phase = 0;
  const formal = (project: string) => {
    const value = candidate(project, phase === 3 ? "integrated" : "prepared", phase === 1 ? 1 : 3);
    const row: any = value.items[0];
    Object.assign(row, {reason: phase === 3 ? "FORMAL_INTEGRATED" : phase === 2 ? "FORMAL_READY" : "FORMAL_TEST_REQUIRED",
      allowed_actions: phase === 1 ? ["verify", "revise"] : phase === 2 ? ["verify", "execute", "revise"] : ["revise"],
      plan: {destination: "formal", method: "squash", repository: "local", target_ref: "refs/heads/release",
        expected_target_oid: "b".repeat(40), tree_oid: "c".repeat(40), test_target: "tests/test_release.py",
        commit_message: "[DEMO-12] feat: release", excluded_path_fingerprints: ["private"]},
      evidence: [{id: "privacy", binding: "current", kind: "outbound_privacy", outcome: "passed", summary: ""}]});
    return value;
  };
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return phase ? formal(args.project) : snapshot(args.project, "", 0);
    phase = op === "publish.prepare" ? 1 : op === "publish.verify" ? 2 : 3;
    return {request_id: args.request_id, operation_id: "operation", effect_state: "committed", item: formal(args.project).items[0]};
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); await wait(); };
  try {
    await wait(); await command("formal");
    expect(io.text()).toContain("准备本地正式整理");
    await editField(io, "本地正式分支", "release");
    await editField(io, "接手负责人", "maintainer");
    await editField(io, "追加测试", "tests/test_release.py");
    expect(calls.filter(c => c.op !== "publish.items")).toHaveLength(0);
    await io.send("\x13"); await wait();
    const prepared = calls.find(c => c.op === "publish.prepare")!;
    expect(prepared.args.destination).toBe("formal"); expect(prepared.args.method).toBe("squash");
    expect(prepared.args.checks).toEqual([{target: "tests/test_release.py", seeds: [42], timeout: 30}]);
    await command("execute");
    expect(calls.some(c => c.op === "publish.execute")).toBe(false);
    await command("verify");
    expect(calls.find(c => c.op === "publish.verify")!.args.expected_revision).toBe(1);
    await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("[DEMO-12] feat: release");
    expect(io.text()).toContain("出站隐私检查");
    await command("execute");
    expect(calls.find(c => c.op === "publish.execute")!.args.expected_revision).toBe(3);
    await io.send("\x1b");
    expect(io.text()).toContain("已本地合入");
  } finally { io.close(); }
}, 15000);

test("combine and selective methods submit the explicitly chosen inputs", async () => {
  const calls: {op: string; args: any}[] = [];
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return snapshot(args.project, "", 0);
    return {request_id: args.request_id, operation_id: "saved", effect_state: "committed"};
  }};
  const io = mount(client);
  const command = async (value: string) => { await io.commandStart(); await io.send(value); await io.send("\r"); };
  try {
    await wait(); await command("combine");
    await editField(io, "追加来源", "trial | refs/heads/peer");
    await editField(io, "本地正式分支", "formal");
    await editField(io, "接手负责人", "owner");
    await io.send("\x13"); await wait();
    expect(calls.find(row => row.op === "publish.prepare")?.args.contributions).toEqual([{source_role: "trial", source_ref: "refs/heads/peer"}]);
    await command("formal");
    await editField(io, "本地正式分支", "formal");
    await editField(io, "方式", "仅选定文件", ["压成一条提交", "快进", "合并", "变基", "逐条摘取提交", "仅选定文件"]);
    await editField(io, "选中的变更文件路径", "src/a.py; tests/test_a.py");
    await editField(io, "接手负责人", "owner"); await io.send("\x13"); await wait();
    expect(calls.filter(row => row.op === "publish.prepare")[1].args.method).toBe("partial");
    expect(calls.filter(row => row.op === "publish.prepare")[1].args.paths).toEqual(["src/a.py", "tests/test_a.py"]);
  } finally { io.close(); }
}, 15000);

test("conflict handoff fixes the source ID and keeps the item revision", async () => {
  let submitted: any;
  const view = () => {
    const result = candidate("one", "conflicted", 7);
    Object.assign(result.items[0], {allowed_actions: ["revise", "work", "decide"], reason: "PUBLISH_MERGE_CONFLICT",
      candidate: {role: "trial", source_ref: "refs/heads/incoming", oid: "a".repeat(40)},
      plan: {destination: "formal", method: "merge", conflict_paths: ["src/a.py"]}});
    return result;
  };
  const client: any = {async callTool(op: string, args: any) {
    if (op === "publish.items") return view();
    submitted = args;
    return {request_id: args.request_id, operation_id: "work", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("work"); await io.send("\r");
    await editField(io, "剩余工作", "resolve conflict"); await io.send("\x13"); await wait();
    expect(submitted.destination).toBe("work"); expect(submitted.source_ref).toBe("a".repeat(40));
    expect(submitted.expected_revision).toBe(7); expect(submitted.item_id).toBe("fixed-item");
    expect(submitted.target_branch).toBe("publish/repair");
  } finally { io.close(); }
});

test("preparing uses a draft then sends fixed item revision for adoption and retains failed evidence", async () => {
  const calls: {op: string; args: any}[] = [];
  let prepared = false; let adopted = false;
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return prepared ? candidate(args.project, adopted ? "adopted" : "prepared", adopted ? 3 : 1) : snapshot(args.project, "", 0);
    if (op === "publish.prepare") prepared = true;
    if (op === "publish.adopt") adopted = true;
    return {item: candidate(args.project, adopted ? "adopted" : "prepared").items[0],
      request_id: args.request_id, operation_id: "operation", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("prepare"); await io.send("\r");
    expect(io.footer().hidden).toBe(true);
    await editField(io, "接手负责人", "maintainer");
    expect(calls.map(c => c.op)).toEqual(["publish.items"]);
    await editField(io, "剩余工作", "修复失败并复评"); await io.send("\x13"); await wait();
    expect(calls[1].args.source_ref).toBe("HEAD"); expect(calls[1].args.owner).toBe("maintainer");
    expect(io.footer().hidden).toBe(true);
    await io.commandStart(); await io.send("adopt"); await io.send("\r"); await wait();
    const adoptedCall = calls.find(c => c.op === "publish.adopt")!;
    expect(adoptedCall.args.item_id).toBe("fixed-item"); expect(adoptedCall.args.expected_revision).toBe(1);
    expect(io.text()).toContain("已接手");
    await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("Git 空白检查 · 失败"); expect(io.text()).toContain("修复失败并复评");
  } finally { io.close(); }
});

test("an uncertain command retries with the same request identity", async () => {
  const ids: string[] = [];
  const client: any = {async callTool(op: string, args: any) {
    if (op === "publish.items") return candidate(args.project);
    ids.push(args.request_id);
    if (ids.length === 1) throw new Error("transport timeout");
    return {request_id: args.request_id, operation_id: "operation", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("adopt"); await io.send("\r");
    expect(io.text()).toContain("复用原请求");
    await io.commandStart(); await io.send("retry"); await io.send("\r");
    expect(ids.length).toBe(2); expect(ids[0]).toBe(ids[1]);
  } finally { io.close(); }
});

test("a rejected draft keeps entered values and permits correction before a new request", async () => {
  const requests: any[] = [];
  const client: any = {async callTool(op: string, args: any) {
    if (op === "publish.items") return snapshot(args.project, "", 0);
    requests.push(args);
    return {request_id: args.request_id, operation_id: "operation", effect_state: requests.length === 1 ? "not_committed" : "committed",
      ...(requests.length === 1 ? {error: "PUBLISH_TARGET_EXISTS"} : {})};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("prepare"); await io.send("\r");
    await editField(io, "接手负责人", "maintainer"); await editField(io, "剩余工作", "repair"); await io.send("\x13");
    expect(io.footer().hidden).toBe(true); expect(io.text()).toContain("目标分支已存在");
    await editField(io, "新工作分支", "publish/corrected"); await io.send("\x13");
    expect(requests.length).toBe(2); expect(requests[1].target_branch).toBe("publish/corrected");
    expect(requests[1].owner).toBe("maintainer"); expect(requests[1].rework).toBe("repair");
    expect(requests[1].request_id).not.toBe(requests[0].request_id);
  } finally { io.close(); }
});

test("late mutation results cannot refresh or change another project", async () => {
  let finish: ((value: any) => void) | undefined; let mutation: any;
  const reads: string[] = [];
  const client: any = {callTool(op: string, args: any) {
    if (op === "publish.items") { reads.push(args.project); return Promise.resolve(candidate(args.project)); }
    mutation = args; return new Promise(resolve => { finish = resolve; });
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("adopt"); await io.send("\r");
    await io.project("two");
    finish!({request_id: mutation.request_id, operation_id: "operation", effect_state: "committed"}); await wait();
    expect(reads).toEqual(["one", "two"]); expect(io.text()).not.toContain("已保存，事项");
  } finally { io.close(); }
});

test("a delayed refresh cannot retarget the item revision in an open plan draft", async () => {
  let reads = 0; let finish: ((value: any) => void) | undefined; let saved: any;
  const client: any = {callTool(op: string, args: any) {
    if (op === "publish.items") {
      reads++;
      if (reads === 2) return new Promise(resolve => { finish = resolve; });
      return Promise.resolve(candidate(args.project));
    }
    saved = args;
    return Promise.resolve({request_id: args.request_id, operation_id: "op", effect_state: "committed"});
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("refresh"); await io.send("\r");
    await io.commandStart(); await io.send("plan"); await io.send("\r");
    const changed = candidate("one", "prepared", 7); changed.items[0].id = "another-item";
    finish!(changed); await wait();
    await io.send("\x13");
    expect(saved.item_id).toBe("fixed-item"); expect(saved.expected_revision).toBe(1);
  } finally { io.close(); }
});

async function selectField(io: ReturnType<typeof mount>, label: string) {
  await io.send("\x1b[H");
  for (let index = 0; index < 40 && !io.selected().some(row => row.trimStart().startsWith(label)); index++) await io.send("\x1b[B");
  expect(io.selected().some(row => row.trimStart().startsWith(label))).toBe(true);
}
async function editField(io: ReturnType<typeof mount>, label: string, value: string, choices?: string[]) {
  await selectField(io, label);
  const line = io.selected().find(row => row.trimStart().startsWith(label))!;
  const current = line.split(": ").at(-1)!.trim();
  await io.send("\r");
  if (choices) {
    expect(choices).toContain(value);
    expect(choices).toContain(current);
    const delta = choices.indexOf(value) - choices.indexOf(current);
    for (let index = 0; index < Math.abs(delta); index++) await io.send(delta < 0 ? "\x1b[D" : "\x1b[C");
  } else { expect(io.footer()?.kind).toBe("normal"); await io.send("\x15"); if(value) await io.send(value); }
  await io.send("\r"); expect(io.footer()?.hidden).toBe(true);
}

function mount(client: any, initial = "one", localState?: PublishLocalState) {
  const previousColor = chalk.level; chalk.level = 3;
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin; stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 120; stdout.rows = 32; stdout.on("data", () => {});
  const stderr: any = new PassThrough(); stderr.on("data", () => {});
  let footer: any; let dismissed = 0;
  const onFooter = (value: any) => { footer = value; };
  function Fixture({project}: {project: string}) {
    const input = useTextInput();
    const {rows} = useTerminalSize();
    return <LanguageContext.Provider value="zh"><Box width="100%" height={rows} flexDirection="column">
      <PublishWorkspacePanel client={client} project={project} cmdInput={input} onFooter={onFooter}
        localState={localState}
        onDismiss={() => dismissed++} onOpenTrial={() => {}} onOpenFormal={() => {}}/>
    </Box></LanguageContext.Provider>;
  }
  const root = renderSync(<InputProvider><Fixture project={initial}/></InputProvider>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  return {
    async send(key: string) { stdin.write(key); await wait(); },
    enableMouse(){const ink:any=instances.get(stdout);ink.setAltScreenActive(true);ink.onRender();},
    async commandStart() { if (focusedHeader(instances.get(stdout))) {stdin.write("\r"); await wait();} stdin.write("/"); await wait(); },
    async project(project: string) { root.rerender(<InputProvider><Fixture project={project}/></InputProvider>); await wait(); },
    async resize(width: number, height = 24) { stdout.columns = width; stdout.rows = height; stdout.emit("resize"); await wait(); },
    text() { const screen = (instances.get(stdout) as any).frontFrame.screen;
      return Array.from({length: screen.height}, (_, y) => Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char || "").join("")).join("\n"); },
    footer: () => footer, dismissed: () => dismissed,
    selected() {return selectedRows(instances.get(stdout));},
    viewport() { const find = (node: any): any => node.scrollViewportHeight !== undefined ? node : (node.childNodes ?? []).map(find).find(Boolean); return find((instances.get(stdout) as any).rootNode); },
    close() { root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); chalk.level = previousColor; },
  };
}

test("platform viewing is offline and drafting never sends until the explicit draft command", async () => {
  const calls: {op: string; args: any}[] = [];
  const value = candidate("one");
  const row: any = value.items[0];
  Object.assign(row, {allowed_actions: ["collaborate", "collaborate_send"], collaboration: {snapshots: [{id: "snapshot-fixed", binding: "current",
    target: {kind: "github", instance: "https://github.com", repository: "test/fixture", account: "tester"}, resource: {kind: "issue", number: 3}, page: 1,
    document: {id: "3", title: "Saved platform issue", body: "Already saved"}}], drafts: []}});
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return value;
    if (op === "publish.collaborate") row.collaboration.drafts = [{id: "draft-fixed", binding: "current", state: "draft",
      target: row.collaboration.snapshots[0].target, resource: {kind: "issue", number: 3}, content: args.draft}];
    return {request_id: args.request_id, operation_id: "save", effect_state: "committed", item: row};
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); };
  try {
    await wait(); await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("Saved platform issue");
    expect(calls.every(c => c.op === "publish.items")).toBe(true);
    await command("comment"); await editField(io, "草稿正文", "Review this fixed candidate"); await io.send("\x13");
    const saved = calls.find(c => c.op === "publish.collaborate")!;
    expect(saved.args).toMatchObject({action: "draft", item_id: "fixed-item", expected_revision: 1, snapshot_id: "snapshot-fixed",
      draft: {kind: "comment", body: "Review this fixed candidate"}});
    expect(calls.some(c => c.op === "publish.collaborate.send")).toBe(false);
    await command("send draft-fixed");
    expect(calls.find(c => c.op === "publish.collaborate.send")!.args.draft_id).toBe("draft-fixed");
  } finally { io.close(); }
});

test("linked task opens the exact existing conversation, parent and details then restores Publish scroll", async () => {
  const state = createPublishStateStore().scope("one");
  const calls: string[] = [];
  const row = candidate("one");
  Object.assign(row.items[0], {task_links: [{id: "link", process_id: "child", linked_task_id: "child-task", task_id: "actor-task",
    parent_process_id: "main", parent_task_id: "main-task"}], evidence: Array.from({length: 50}, (_, i) => ({id: String(i), kind: "check", outcome: "failed", summary: "long record " + i}))});
  const client: any = {async callTool(op: string, args: any) {
    calls.push(op);
    if (op === "publish.items") return row;
    if (op === "publish.task") return {project: args.project,
      process: {process_id: args.process_id, active_task_id: args.task_id, actor_kind: args.process_id === "main" ? "supervisor" : "worker", status: "completed", display_name: "Linked process"},
      messages: [{role: "assistant", content: args.process_id === "main" ? "EXACT-PARENT-CONVERSATION" : "EXACT-CHILD-CONVERSATION", timestamp: "now", process_id: args.process_id, turn_id: args.task_id},
        {role: "assistant", content: "UNRELATED-PRIVATE-CONVERSATION", timestamp: "now", turn_id: "other"}]};
    throw new Error(op);
  }};
  const io = mount(client, "one", state);
  try {
    await wait(); await io.send("\r"); await io.send("\r"); for (let i = 0; i < 6; i++) await io.send("\x1b[B");
    const beforeWheel=io.viewport().scrollTop;
    await io.send("\x1b[<65;4;10M");
    const top = io.viewport().scrollTop; expect(top).toBeGreaterThan(beforeWheel);
    await io.commandStart(); await io.send("task 1"); await io.send("\r");
    expect(io.text()).toContain("EXACT-CHILD-CONVERSATION"); expect(io.text()).not.toContain("actor-task");
    expect(io.text()).not.toContain("child-task");expect(io.text()).toContain("Linked process");
    await io.send("d"); expect(io.text()).toContain("此会话的执行次数");expect(io.text()).not.toContain("进程 ID"); await io.send("\x1b");
    await io.send("p"); expect(io.text()).toContain("EXACT-PARENT-CONVERSATION"); expect(io.text()).not.toContain("UNRELATED-PRIVATE-CONVERSATION");
    await io.send("\x1b"); expect(io.viewport().scrollTop).toBe(top);
    expect(calls).toEqual(["publish.items", "publish.task", "publish.task"]);
  } finally { io.close(); }
});

test("a replaced linked task never displays another task's conversation", async () => {
  const value = candidate("one"); Object.assign(value.items[0], {task_links: [{id: "link", process_id: "child", linked_task_id: "old-task", task_id: "actor"}]});
  const client: any = {async callTool(op: string) { return op === "publish.items" ? value : {project: "one", process: {process_id: "child", active_task_id: "new-task"},
    messages: [{role: "assistant", content: "WRONG-TASK-SECRET", timestamp: "now", turn_id: "new-task"}]}; }};
  const io = mount(client);
  try { await wait(); await io.commandStart(); await io.send("task"); await io.send("\r");
    expect(io.text()).toContain("身份发生变化"); expect(io.text()).not.toContain("WRONG-TASK-SECRET");
    await io.send("\x1b"); expect(io.text()).toContain("本地已保存记录");
  } finally { io.close(); }
});

test("unfinished forms survive leaving and remounting, and changed revisions require an explicit reset", async () => {
  const state = createPublishStateStore().scope("one"); let revision = 1;
  const writes: any[] = [];
  const client: any = {async callTool(op: string, args: any) {
    if (op === "publish.items") return candidate("one", "prepared", revision);
    writes.push(args); return {request_id: args.request_id, effect_state: "committed", operation_id: "saved"};
  }};
  let io = mount(client, "one", state);
  try {
    await wait(); await io.commandStart(); await io.send("plan"); await io.send("\r");
    await editField(io, "新工作分支", "publish/中文草稿🚀");
    await editField(io, "接手负责人", "未保存负责人"); await io.send("\x1b");
    await io.commandStart(); await io.send("plan"); await io.send("\r"); expect(io.text()).toContain("未保存负责人");
    io.close(); io = mount(client, "one", state); await wait();
    expect(io.text()).toContain("publish/中文草稿🚀"); expect(io.footer().hidden).toBe(true);
    io.close(); revision = 7; io = mount(client, "one", state); await wait();
    expect(io.text()).toContain("旧草稿不能直接保存"); await io.send("\r"); await io.send("\r"); expect(writes).toHaveLength(0);
    await io.send("\x12"); expect(io.text()).not.toContain("旧草稿不能直接保存");
    await io.send("\x13");
    expect(writes[0].expected_revision).toBe(7); expect(state.get("form/draft/plan/fixed-item")).toBeUndefined();
  } finally { io.close(); }
});

test("saved item, node and scroll restore without running a business operation", async () => {
  const state = createPublishStateStore().scope("one"), calls: string[] = [];
  const client: any = {async callTool(op: string) { calls.push(op); const value = snapshot("one");
    Object.assign(value.items[1], {...candidate("one").items[0], id: "one-1", title: "候选 🚀 1", evidence: Array.from({length: 60}, (_, i) => ({id: String(i), kind: "check", outcome: "passed", summary: "saved long record " + i}))});
    return value;
  }};
  let io = mount(client, "one", state);
  try {
    await wait(); await io.send("\r"); await io.send("\x1b[B"); await io.send("\x1b[C"); await io.send("\r"); for (let i = 0; i < 6; i++) await io.send("\x1b[B");
    const before = state.get<any>("view"); expect(before.selectedId).toBe("one-1"); expect(before.nodeId).toBe("integrate");
    const top = io.viewport().scrollTop; expect(top).toBeGreaterThan(0);
    io.close(); io = mount(client, "one", state); await wait();
    expect(state.get<any>("view").selectedId).toBe("one-1"); expect(io.viewport().scrollTop).toBe(top);
    expect(state.get<any>("view").nodeId).toBe("integrate"); expect(calls).toEqual(["publish.items", "publish.items"]);
  } finally { io.close(); }
});

test("a history title single-click stays on the selected commit, double-click uses its recorded parent",async()=>{
  const calls:any[]=[];
  const commit={oid:"a".repeat(40),subject:"Shelf commit",parents:["c".repeat(40)],author:{name:"Tester",email:"",timestamp:0}};
  const client={async callTool(op:string,args:any){
    calls.push({op,args});
    if(op==="publish.items")return candidate("one");
    if(op==="publish.history")return {snapshot_id:"review-v1",head_oid:commit.oid,relation:"git_parent",commits:[commit],next_cursor:null};
    if(op==="publish.diff")return {text:"Shelf title comparison",base_oid:args.base_oid,head_oid:args.head_oid};
    throw Error(op);
  }};
  const io=mount(client);
  try{
    io.enableMouse();await wait();await io.commandStart();await io.send("history");await io.send("\r");
    const at=io.text().split("\n").findIndex(s=>s.includes("Shelf commit"));
    expect(at).toBeGreaterThan(0);
    const click="\x1b[<0;5;"+(at+1)+"M\x1b[<0;5;"+(at+1)+"m";
    await io.send(click);
    expect(calls.filter(c=>c.op==="publish.diff")).toHaveLength(0);
    await io.send(click);
    expect(calls.filter(c=>c.op==="publish.diff").map(c=>c.args)).toEqual([expect.objectContaining({
      project:"one",item_id:"fixed-item",snapshot_id:"review-v1",base_oid:commit.parents[0],head_oid:commit.oid
    })]);
    expect(io.text()).toContain("Shelf title comparison");
    expect(io.text()).toContain("cccccccccccc → aaaaaaaaaaaa");
    expect(io.text()).not.toContain(commit.oid);
    await io.send("\x1b");expect(io.text()).toContain("Shelf commit");
  }finally{io.close();}
});

test("Git comparison titles keep distinct identities even with identical short hashes", async () => {
  const prefix="d".repeat(12), parent=prefix+"b".repeat(28), oid=prefix+"a".repeat(28);
  const commit={oid,subject:"Twin prefixes",parents:[parent],author:{name:"Tester",email:"",timestamp:0}};
  const io=mount({async callTool(op:string,args:any){
    if(op==="publish.items")return candidate("one");
    if(op==="publish.history")return {snapshot_id:"fixture",head_oid:oid,relation:"git_parent",commits:[commit],next_cursor:null};
    if(op==="publish.diff")return {text:"unchanged body: "+oid,base_oid:args.base_oid,head_oid:args.head_oid};
    throw Error(op);
  }});
  try {
    await wait();await io.commandStart();await io.send("history");await io.send("\r");
    expect(io.text()).toContain(prefix+"a");
    expect(io.text()).toContain(prefix+"b");
    await io.send("\r");
    expect(io.text()).toContain(prefix+"b → "+prefix+"a");
    expect(io.text()).toContain("unchanged body: "+oid);
  }finally{io.close();}
});

test("a second click opens the selected item despite inline step information",async()=>{
  const data=snapshot("one","Book",12),ops:string[]=[];
  const io=mount({async callTool(op:string){ops.push(op);return data;}});
  try{
    io.enableMouse();await wait();await io.send("\r");
    const at=io.text().split("\n").findIndex(s=>s.includes("Book 5"));
    expect(at).toBeGreaterThan(0);
    const click="\x1b[<0;5;"+(at+1)+"M\x1b[<0;5;"+(at+1)+"m";
    await io.send(click);
    expect(io.selected().some(line=>line.includes("Book 5"))).toBe(true);
    await io.send(click);
    expect(io.text()).toContain("源提交与目标");
    expect(io.text()).toContain("Book 5");
    expect(ops).toEqual(["publish.items"]);
  }finally{io.close();}
});

test("same-title items are distinguishable by their Git sources and old record labels stay intact", async () => {
  const data = snapshot("one", "Minutes", 3);
  for (let i=0; i<2; ++i) Object.assign(data.items[i], {identity_kind:"stable_item", label:"internal",
    title:"Book list", candidate_oid: (i ? "a" : "b").repeat(40)});
  const io = mount({async callTool() { return data; }});
  try {
    await wait();
    expect(io.text()).toContain("aaaaaaaaaaaa · Book list");
    expect(io.text()).toContain("bbbbbbbbbbbb · Book list");
    expect(io.text()).not.toContain("internal");
    expect(io.text()).toContain("TEST-2 Minutes 2");
  } finally { io.close(); }
});

test("a publish list scrolls past the original slice and uses titles instead of internal item hashes",async()=>{
  const data=snapshot("one","Shelf",38),ops:string[]=[];
  for(const [i,row] of data.items.entries())Object.assign(row,{
    identity_kind:"stable_item",label:"bcde1234",title:"Shelf record "+i,candidate_oid:"b".repeat(40),target:"refs/heads/shelf",
  });
  const io=mount({async callTool(op:string){ops.push(op);return data;}});
  try{
    io.enableMouse();await wait();await io.send("\r");await io.resize(68,18);
    expect(io.text()).toContain("Shelf record 0");
    await io.send("\x1b[<65;6;8M".repeat(18));await wait();await wait();
    expect(io.text()).toContain("Shelf record 37");
    expect(io.text()).not.toContain("bcde1234");
    await io.send("\x1b[B");await wait();
    expect(io.selected().some(line=>line.includes("Shelf record 1"))).toBe(true);
    expect(ops).toEqual(["publish.items"]);
  }finally{io.close();}
});

test("history retains merge lanes across pages and restores the selected parent diff after remount", async () => {
  const state = createPublishStateStore().scope("one"), calls: {op: string; args: any}[] = [];
  const oid = (digit: string) => digit.repeat(40);
  const commit = (digit: string, parents: string[]) => ({oid: oid(digit), parents: parents.map(oid), subject: "Commit " + digit, author: {name: "Author", email: "a@b", timestamp: 0}});
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return candidate("one");
    if (op === "publish.history") return {snapshot_id: "fixed", head_oid: oid("a"), relation: "git_parent",
      commits: args.cursor ? [commit("c", ["d"]), commit("d", [])] : [commit("a", ["b", "c"]), commit("b", ["d"])], next_cursor: args.cursor ? null : "second"};
    if (op === "publish.diff") return {text: Array.from({length: 80}, (_, i) => "diff line " + i).join("\n"), base_oid: args.base_oid, head_oid: args.head_oid};
    throw new Error(op);
  }};
  let io = mount(client, "one", state);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); };
  try {
    await wait(); await command("history"); expect(io.text()).toContain("02");
    await command("more"); expect(io.text()).toContain("02");
    expect(state.get<any>("history/fixed-item/candidate").frontier.lanes.map((slot:any)=>slot?.awaiting??null)).toEqual([oid("d"),oid("c")]);
    for (const [width, height] of [[120, 32], [80, 24], [40, 20]]) { await io.resize(width!, height!); expect(io.text()).toContain("Git 分支 / 合并图"); }
    await io.send("\x1b"); await command("parent 2");
    expect(calls.filter(row => row.op === "publish.diff").at(-1)!.args.base_oid).toBe(oid("c"));
    for (let i = 0; i < 4; i++) await io.send("\x1b[B");
    const top = io.viewport().scrollTop; expect(top).toBeGreaterThan(0);
    io.close(); io = mount(client, "one", state); await wait(); await wait();
    expect(io.text()).toContain("diff line"); expect(io.viewport().scrollTop).toBe(top);
    expect(calls.filter(row => row.op === "publish.diff").at(-1)!.args.base_oid).toBe(oid("c"));
    expect(calls.every(row => ["publish.items", "publish.history", "publish.diff"].includes(row.op))).toBe(true);
  } finally { io.close(); }
});

test("settings input survives leaving and restarting without silently overwriting changed configuration", async () => {
  const state = createPublishStateStore().scope("one"); let prefix = "OLD"; const writes: any[] = [];
  const client: any = {async callTool(op: string, args: any) {
    if (op === "publish.items") return candidate("one");
    if (op === "publish.get") return {commit_format: {prefix}, privacy: {}, remote_url: "", stages: {}};
    if (op === "history.list") return [];
    writes.push(args); return {};
  }};
  let io = mount(client, "one", state);
  try {
    await wait(); await io.commandStart(); await io.send("settings"); await io.send("\r");
    await io.send("\x1b[C"); await io.send("\x1b[C"); await io.send("\r");
    await editField(io, "前缀", "中文🚀");
    io.close(); io = mount(client, "one", state); await wait(); await io.send("\r");
    expect(io.text()).toContain("中文🚀"); expect(io.footer().hidden).toBe(true);
    io.close(); prefix = "CHANGED"; io = mount(client, "one", state); await wait(); await io.send("\r");
    expect(io.text()).toContain("配置已变化"); await io.send("\x13"); expect(writes).toHaveLength(0);
  } finally { io.close(); }
});

test("account credentials remain masked in the content and command bar", async () => {
  const calls: {op: string; args: any}[] = [];
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return candidate(args.project);
    return {request_id: args.request_id, operation_id: "account", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("account"); await io.send("\r");
    await editField(io, "仓库：", "test/fixture"); await editField(io, "账户登录名", "tester");
    await selectField(io, "访问令牌"); await io.send("\r"); await io.send("test-only-secret-value");
    expect(io.text()).not.toContain("test-only-secret-value");
    expect(io.footer().cmdInput.value).toBe("•".repeat(22));
    expect(calls.some(c => c.op === "publish.account.save")).toBe(false);
    await io.send("\r"); expect(calls.some(c => c.op === "publish.account.save")).toBe(false); await io.send("\x13");
    expect(calls.find(c => c.op === "publish.account.save")!.args.token).toBe("test-only-secret-value");
  } finally { io.close(); }
});

test("shared facts and real Git parents are opened only by explicit readonly commands", async () => {
  const calls: {op: string; args: any}[] = [];
  const value = candidate("one");
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return value;
    if (op === "publish.shared.items") return {schema_version: 1, item_id: "fixed-item", observation_id: "saved-shared", snapshot_id: "shared-hash",
      remote: "team", observed_oid: "d".repeat(40), total: 1, read_only: true, next_cursor: null,
      items: [{id: "colleague-item", title: "Shared contribution", owner: "colleague", rework: "Follow up", reviews: [], result_oids: []}]};
    if (op === "publish.history") return {snapshot_id: "git-snapshot", head_oid: "a".repeat(40), relation: "git_parent", next_cursor: null,
      commits: [{oid: "a".repeat(40), parents: ["b".repeat(40)], subject: "Actual parent", author: {name: "Fixture", email: "fixture@example.invalid", timestamp: 1}}]};
    if (op === "publish.diff") return {base_oid: "b".repeat(40), head_oid: "a".repeat(40), text: "+fixed tree content", truncated: false};
    throw new Error("unexpected mutation");
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); };
  try {
    await wait(); expect(calls.map(c => c.op)).toEqual(["publish.items"]);
    await command("shared"); expect(io.text()).toContain("Shared contribution");
    await io.send("\x1b"); await command("history");
    expect(io.text()).toContain("Git 分支 / 合并图"); expect(io.text()).toContain("父提交: bbbbbbbbbbbb");
    expect(calls.some(c => c.op === "publish.diff")).toBe(false);
    await io.send("\r"); expect(io.text()).toContain("+fixed tree content");
    expect(calls.find(c => c.op === "publish.diff")!.args).toMatchObject({item_id: "fixed-item", snapshot_id: "git-snapshot", head_oid: "a".repeat(40), base_oid: "b".repeat(40)});
    await io.send("\x1b"); expect(io.text()).toContain("Actual parent");
    await io.send("\x1b"); expect(io.text()).toContain("待接手贡献");
  } finally { io.close(); }
});

test("native build remains cancellable after submitting its recipe", async () => {
  const calls: {op: string; args: any}[] = [];
  const value = candidate("one", "integrated"); const row: any = value.items[0]; row.allowed_actions = ["package"];
  let finish: ((value: any) => void) | undefined, buildArgs: any;
  const client: any = {callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return Promise.resolve(value);
    if (op === "publish.item") return Promise.resolve({item: {...row, revision: 4, allowed_actions: ["pause", "distribution_reconcile"]}});
    if (op === "publish.package") { buildArgs = args; return new Promise(resolve => { finish = resolve; }); }
    return Promise.resolve({request_id: args.request_id, operation_id: "pause", effect_state: "committed", item: row});
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); };
  try {
    await wait(); await command("package"); await editField(io, "版本号", "v1.2.3"); await io.send("\x13");
    expect(io.text()).toContain("可用 /pause 请求暂停"); await command("pause");
    expect(calls.find(c => c.op === "publish.pause")!.args.expected_revision).toBe(4);
    finish!({request_id: buildArgs.request_id, operation_id: "build", effect_state: "committed", item: row}); await wait();
    expect(calls.filter(c => c.op === "publish.package")).toHaveLength(1);
  } finally { io.close(); }
});

test("branch deletion is a reviewed plan before a separate application", async () => {
  const calls: {op: string; args: any}[] = [];
  const value = candidate("one", "adopted");
  const row: any = value.items[0]; row.allowed_actions = ["branch", "branch_apply"];
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return value;
    return {request_id: args.request_id, operation_id: "branch", effect_state: "committed", item: row};
  }};
  const io = mount(client);
  const command = async (name: string) => { await io.commandStart(); await io.send(name); await io.send("\r"); };
  try {
    await wait(); await command("branch");
    await editField(io, "分支操作", "准备删除本地分支", ["保留来源", "保留工作分支", "准备归档", "准备删除本地分支", "准备发布分支", "准备删除远端分支"]);
    await editField(io, "保留或变更原因", "Merged and retained in archive"); await io.send("\x13");
    expect(calls.find(c => c.op === "publish.branch")!.args).toMatchObject({action: "prepare_delete", branch: "refs/heads/publish/work", owner: "maintainer"});
    expect(calls.some(c => c.op === "publish.branch.apply")).toBe(false);
    await command("branch-apply");
    expect(calls.find(c => c.op === "publish.branch.apply")!.args).toMatchObject({item_id: "fixed-item", expected_revision: 1});
  } finally { io.close(); }
});

test("build recipe fields appear after choosing a script and bind declared outputs", async () => {
  const calls: {op: string; args: any}[] = [];
  const value = candidate("one", "integrated"); const row: any = value.items[0]; row.allowed_actions = ["package"];
  const client: any = {async callTool(op: string, args: any) {
    calls.push({op, args});
    if (op === "publish.items") return value;
    return {request_id: args.request_id, operation_id: "build", effect_state: "committed", item: row};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("package"); await io.send("\r");
    await editField(io, "版本号", "v1.2.3"); await editField(io, "构建脚本", "build.py");
    expect(io.text()).toContain("构建输出文件"); expect(calls.some(c => c.op === "publish.package")).toBe(false);
    await editField(io, "构建输出文件", "dist/app.zip;dist/checksum.txt"); await io.send("\x13");
    expect(calls.find(c => c.op === "publish.package")!.args).toMatchObject({version: "v1.2.3",
      recipe: {entry: "build.py", outputs: ["dist/app.zip", "dist/checksum.txt"], timeout: 120}});
  } finally { io.close(); }
});

test("Publish navigates actual query observations, returns to selection and never mutates while browsing", async () => {
  const calls: string[] = [];
  const client: any = {async callTool(operation: string, args: any) { calls.push(operation); return snapshot(args.project); }};
  const io = mount(client);
  try {
    await wait(); expect(io.text()).toContain("待核对"); expect(io.footer().hidden).toBe(true);
    await io.send("\r"); await io.send("\x1b[B"); await io.send("\x1b[C"); await io.send("\r");
    expect(io.text()).toContain("候选 🚀 1"); expect(io.text()).toContain("实际结果提交");
    await io.send("\x1b"); expect(io.text()).toContain("[合入]"); expect(io.selected().join(" ")).toContain("候选 🚀 1"); expect(io.text()).not.toContain("2/3");
    await io.commandStart(); await io.send("refresh"); await io.send("\r");
    expect(io.selected().join(" ")).toContain("候选 🚀 1"); expect(io.text()).not.toContain("2/3"); expect(io.text()).toContain("[合入]");
    for (const width of [80, 40, 120]) { await io.resize(width); expect(io.text()).toContain("待核对"); }
    expect(calls).toEqual(["publish.items", "publish.items"]);
    await io.send("\x1b"); await io.send("\x1b"); expect(io.dismissed()).toBe(1);
  } finally { io.close(); }
});

test("late responses from the previous project cannot overwrite Publish", async () => {
  let finish: ((value: any) => void) | undefined;
  const client: any = {callTool(_operation: string, args: any) {
    if (args.project === "one") return new Promise(resolve => { finish = resolve; });
    return Promise.resolve(snapshot(args.project, "新项目"));
  }};
  const io = mount(client);
  try {
    await wait(); await io.project("two"); await wait();
    finish!(snapshot("one", "旧项目")); await wait();
    expect(io.text()).toContain("新项目"); expect(io.text()).not.toContain("旧项目");
  } finally { io.close(); }
});

test("out of order refreshes retain the newest observation and errors stay visible", async () => {
  let finish: ((value: any) => void) | undefined; let count = 0;
  const client: any = {callTool(_operation: string, args: any) {
    count++;
    if (count === 2) return new Promise(resolve => { finish = resolve; });
    if (count === 4) return Promise.reject(new Error("PUBLISH_STATE_UNAVAILABLE"));
    return Promise.resolve(snapshot(args.project, count === 3 ? "最新内容" : "初始内容"));
  }};
  const io = mount(client);
  const refresh = async () => { await io.commandStart(); await io.send("refresh"); await io.send("\r"); };
  try {
    await wait(); await refresh(); await refresh(); finish!(snapshot("one", "迟到内容")); await wait();
    expect(io.text()).toContain("最新内容"); expect(io.text()).not.toContain("迟到内容");
    await refresh(); expect(io.text()).toContain("已有记录可能过期"); expect(io.text()).toContain("最新内容");
  } finally { io.close(); }
});

test("settings retain the Alpha3 configuration entry and return to Publish", async () => {
  const calls: string[] = [];
  const client: any = {async callTool(operation: string, args: any) {
    calls.push(operation);
    if (operation === "publish.items") return snapshot(args.project);
    if (operation === "history.list") return [];
    if (operation === "publish.get") return {commit_format: {}, privacy: {}, remote_url: "", stages: {}};
    throw Error("Unexpected mutation");
  }};
  const io = mount(client);
  try {
    await wait(); await io.send("\x1b[C"); await io.send("\r");
    expect(io.text()).toContain("提交规范"); expect(io.text()).toContain("隐私与署名"); expect(io.text()).toContain("仓库与分支");
    await io.send("\x1b"); await io.send("\x1b[D"); await io.send("\r");
    expect(io.text()).toContain("待核对"); expect(calls.some(name => name.endsWith(".set"))).toBe(false);
  } finally { io.close(); }
});

test("long lists remain navigable in a narrow terminal without executing future nodes", async () => {
  const calls: string[] = [];
  const client: any = {async callTool(operation: string, args: any) { calls.push(operation); return snapshot(args.project, "候选", 50); }};
  const io = mount(client);
  try {
    await wait(); await io.resize(40, 20); await io.send("\r");
    for (let index = 0; index < 12; index++) await io.send("\x1b[B");
    expect(io.selected().join(" ")).toContain("TEST-12"); expect(io.text()).not.toContain("13/50");
    await io.send("\x1b[C"); await io.send("\x1b[C"); await io.send("\r");
    expect(io.text()).toContain("远端结果尚待核对"); expect(calls).toEqual(["publish.items"]);
  } finally { io.close(); }
});

test("legacy migration explicitly binds the selected observation and keeps the old flags out of the command", async () => {
  let saved: any;
  const client: any = {async callTool(operation: string, args: any) {
    if (operation === "publish.items") {
      const value = snapshot(args.project);
      Object.assign(value.items[0], {allowed_actions: ["migrate"]});
      return value;
    }
    saved = args;
    expect(operation).toBe("publish.migrate");
    return {request_id: args.request_id, operation_id: "migration", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("migrate"); await io.send("\r");
    expect(io.text()).toContain("将备份旧记录");
    await editField(io, "本地正式分支", "formal"); await editField(io, "接手负责人", "maintainer");
    await editField(io, "追加测试", "test_release.py"); await io.send("\x13");
    expect(saved.legacy_id).toBe(snapshot("one").items[0].id);
    expect(saved.source_ref).toBe("HEAD"); expect(saved.target_branch).toBe("formal");
    expect(saved).not.toHaveProperty("item_id"); expect(saved).not.toHaveProperty("synced");
  } finally { io.close(); }
});

test("review drafts send scoped decisions with notes and owner", async () => {
  let saved: any;
  const client: any = {async callTool(operation: string, args: any) {
    const value = candidate(args.project);
    Object.assign(value.items[0], {allowed_actions: ["decide"]});
    if (operation === "publish.items") return value;
    saved = args; expect(operation).toBe("publish.decide");
    return {request_id: args.request_id, operation_id: "review", effect_state: "committed"};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("decide"); await io.send("\r");
    expect(io.text()).toContain("审阅固定候选");
    await editField(io, "审阅决定", "返工", ["接纳", "返工", "暂缓"]);
    await editField(io, "审阅说明", "修复失败测试"); await io.send("\x13");
    expect(saved.decision).toBe("rework"); expect(saved.note).toBe("修复失败测试");
    expect(saved.item_id).toBe("fixed-item"); expect(saved.expected_revision).toBe(1);
  } finally { io.close(); }
});

test("run requires explicit steps and polls the background task without repeating mutations", async () => {
  const writes: any[] = []; let reads = 0; let started = false;
  const client: any = {async callTool(operation: string, args: any) {
    const value = candidate(args.project);
    Object.assign(value.items[0], {allowed_actions: ["run"]});
    if (started) Object.assign(value.items[0], {run: {id: "job", state: "running", steps: ["verify", "execute"],
      next: 0, stop_after: "execute", actor: "local_operator", task_id: "", observations: []},
      reason: "PUBLISH_RUN_RUNNING", allowed_actions: ["pause", "reconcile"]});
    if (operation === "publish.items") { reads++; return value; }
    writes.push({operation, args}); started = true;
    return {request_id: args.request_id, operation_id: "job", effect_state: "committed", item: value.items[0]};
  }};
  const io = mount(client);
  try {
    await wait(); await io.commandStart(); await io.send("run"); await io.send("\r");
    expect(writes).toHaveLength(0); expect(io.text()).toContain("/run verify");
    await io.commandStart(); await io.send("run verify execute"); await io.send("\r");
    expect(writes).toHaveLength(1);
    expect(writes[0].operation).toBe("publish.run");
    expect(writes[0].args.steps).toEqual(["verify", "execute"]);
    const before = reads;
    await new Promise(resolve => setTimeout(resolve, 1100)); await wait();
    expect(reads).toBeGreaterThan(before); expect(writes).toHaveLength(1);
    expect(io.text()).toContain("正在推进已授权步骤");
    await io.commandStart(); await io.send("pause"); await io.send("\r");
    expect(writes[1].operation).toBe("publish.pause");
  } finally { io.close(); }
});

test("opening long matrix evidence starts at the plan instead of following the log tail", async () => {
  const client: any = {async callTool(_operation: string, args: any) {
    const value = candidate(args.project);
    Object.assign(value.items[0], {plan: {destination: "formal", method: "squash", tree_oid: "c".repeat(40)},
      evidence: [{id: "test", binding: "current", kind: "project_test", outcome: "passed", summary: "output\n".repeat(120)}]});
    return value;
  }};
  const io = mount(client);
  try {
    await wait(); await io.resize(80, 24); await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("最终内容树"); expect(io.text()).toContain("源提交");
    for (const [width, height] of [[40, 20], [80, 24]]) {
      await io.resize(width, height);
      const rows = io.text().split("\n");
      expect(rows.some(row => row.includes("本地已保存记录"))).toBe(true);
      expect(rows.some(row => row.includes("Esc 返回事项"))).toBe(false);
    }
    for (let i = 0; i < 8; i++) await io.send("\x1b[B");
    await io.send("\x1b"); await io.send("\r");
    expect(io.text()).toContain("最终内容树");
  } finally { io.close(); }
});
