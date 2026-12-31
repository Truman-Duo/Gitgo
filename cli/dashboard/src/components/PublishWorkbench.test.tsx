import React from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import chalk from "chalk";
import {Box, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {selectedRows,focusedHeader} from "../testing/selectedRows.js";
import {InputProvider} from "../input/runtime.js";
import {LanguageContext} from "../ui/PageFrame.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {PublishWorkspacePanel} from "./PublishWorkspacePanel.js";
import {createPublishStateStore} from "../state/publishLocalState.js";

// Standalone Esc has the production parser's 50ms ambiguity window, followed
// by a render frame. Observe that state before sending the next chord.
const wait = () => new Promise(resolve => setTimeout(resolve, 90));
const oid = (name: string) => name.repeat(40);
import {stagePublishField} from "./publishFieldChoices.js";

test("changing a platform or URL never carries a pending token across hosts",()=>{
  const draft={kind:"github",instance:"https://my.example.test",token:"test-only"};
  expect(stagePublishField(draft,"kind","gitlab")).toEqual({...draft,kind:"gitlab",token:""});
  expect(stagePublishField(draft,"instance","https://other.example.test").token).toBe("");
  expect(stagePublishField(draft,"kind","github")).toEqual(draft);
  expect(stagePublishField({reference_kind:"comment",reference_id:"21"},"reference_kind","anchor").reference_id).toBe("");
});

function data() {
  return {schema_version: 1, project: "test", snapshot_id: "items", source: "governance_snapshot", total: 0, items: [] as any[], next_cursor: null};
}
function tree() {
  return {schema_version: 1, snapshot_id: "head", head_oid: oid("a"), commits: [
    {oid: oid("a"), parents: [oid("b")], subject: "iteration two"},
    {oid: oid("b"), parents: [oid("c")], subject: "iteration one"}], formal_commits: [] as any[], formal_total: 0, next_cursor: null};
}
function mount(records = data(), workspace = tree(), initialView?: unknown, platformTarget?:Record<string,string>, historySnapshot?:string, readSettings?:()=>Promise<any>) {
  const previousColor = chalk.level; chalk.level = 3;
  const stdin: any = new PassThrough(); Object.assign(stdin, {isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin});
  const stdout: any = new PassThrough(); Object.assign(stdout, {isTTY: true, columns: 110, rows: 34}); stdout.on("data", () => {});
  const stderr: any = new PassThrough(); stderr.on("data", () => {});
  const calls: {name: string; args: any}[] = [], local = createPublishStateStore().scope("test"); let footer: any;
  const configuration: any = {commit_format: {prefix: "TEST", number_start: 1}, privacy: {}, remote_url: "",platform_target:platformTarget??{}};
  if (initialView) local.set("workbench.view", initialView);
  const client: any = {async callTool(name: string, args: any) {
    calls.push({name, args});
    if (name === "template.list") return [{name:"default"}, {name:"concise"}];
    if (name === "publish.items") return structuredClone(records);
    if (name === "publish.diff") return {text:"selected patch",base_oid:args.base_oid,head_oid:args.head_oid};
    if (name === "publish.workspace" && args.include_changes) return {base_oid:"",source_ref:"worktree:"+"a".repeat(64),
      files:["测试 one.py","private.txt"].map(path=>({path,deleted:false,version:"b".repeat(64)}))};
    if (name === "publish.workspace") return workspace;
    if (name === "publish.history") return {...workspace, snapshot_id:historySnapshot ?? workspace.snapshot_id,
      commits:workspace.commits.map(commit=>({...commit,author:{name:"Tester",email:"test@example.invalid",timestamp:1}})),relation:"git_parent"};
    if (name === "publish.get") return readSettings ? readSettings() : structuredClone(configuration);
    if(name==="publish.platform_read"&&args.resource.kind==="issues")return {schema_version:1,read_only:true,id:"issues",binding:"read_only",
      target:args.target,resource:args.resource,page:1,documents:[{id:8,number:8,is_pull:true,title:"Mixed list PR"},
        {id:9,number:9,is_pull:false,title:"Independent Issue"}]};
    if(name==="publish.platform_read"&&args.resource.kind==="issue")return {schema_version:1,read_only:true,id:"issue9",binding:"read_only",
      target:args.target,resource:args.resource,page:1,document:{id:9,number:9,title:"Independent Issue",body:"Check restart",state:"open"}};
    if(name==="publish.watch")return {request_id:args.request_id,effect_state:"committed",watch_id:"watched"};
    if(name==="publish.watches")return {watches:[{id:"watched",revision:1,binding:"version1",repository:"team/repo",
      title:"Independent Issue",resource:{kind:"issue",number:9},identity:"reviewer",state:"open",last_seen:"today",
      refs:{},conditions:[],history:[],reviews:[],drafts:[]}]};
    if(name==="runtime.btw")return {watch_id:"watched",review_status:"observed"};
    if(name==="publish.platform_read")return {schema_version:1,read_only:true,id:"repository-list",binding:"read_only",target:args.target,resource:args.resource,page:args.page,documents:[{id:"7",number:7,title:"Configured repository PR"}],more:false};
    if (name === "publish.set") {configuration[args.section] = structuredClone(args.value); return {ok: true};}
    if (name === "publish.prepare") return {request_id: args.request_id, operation_id: "prepared", effect_state: "committed"};
    if (name === "publish.account.save") return {request_id: args.request_id, operation_id: "account-settings", effect_state: "committed"};
    throw Error("Unexpected API call: " + name);
  }};
  function Fixture() {
    const input = useTextInput();
    return <LanguageContext.Provider value="zh"><Box width="100%" height={stdout.rows} flexDirection="column"><PublishWorkspacePanel client={client} project="test" cmdInput={input} localState={local}
      onFooter={value => {footer = value;}} onDismiss={() => {}} onOpenTrial={() => {}} onOpenFormal={() => {}}/></Box></LanguageContext.Provider>;
  }
  const root = renderSync(<InputProvider><Fixture/></InputProvider>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  return {calls, local, footer: () => footer,
    enableMouse(){const ink=instances.get(stdout)!;ink.setAltScreenActive(true);ink.onRender();},
    async clickRow(label:string){
      const screen=(instances.get(stdout) as any).frontFrame.screen;
      for(let y=0;y<screen.height;y++){
        const cells=Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||"");
        const x=cells.findIndex((c,i)=>c===label[0] && cells.slice(i).join("").startsWith(label))+1;
        if(!x)continue;
        stdin.write("\x1b[<0;"+x+";"+(y+1)+"M\x1b[<0;"+x+";"+(y+1)+"m");await wait();
        return;
      }
      throw new Error("Missing "+label);
    },
    async clickHeader(text:string){
      const screen=(instances.get(stdout) as any).frontFrame.screen;
      const x=Array.from({length:screen.width},(_,i)=>i).find(i=>cellAt(screen,i,0)?.char===text[0]);
      if(x===undefined) throw new Error("No header "+text);
      stdin.write(`\x1b[<0;${x+1};1M\x1b[<0;${x+1};1m`);await wait();
    },
    async headerTab(index:number){for(let i=0;i<index;i++){stdin.write("\x1b[C");await wait();}},
    async send(value: string) {stdin.write(value); await wait();},
    async repeat(value: string, count: number) {for (let index = 0; index < count; index++) {stdin.write(value); await new Promise(resolve => setTimeout(resolve, 10));} await wait();},
    async resize(w: number, h: number) {stdout.columns = w; stdout.rows = h; stdout.emit("resize"); await wait();},
    text() {const screen = (instances.get(stdout) as any).frontFrame.screen; return Array.from({length: screen.height}, (_, y) => Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char || "").join("")).join("\n");},
    selected() {return selectedRows(instances.get(stdout));},headerFocused(row=0){return focusedHeader(instances.get(stdout),row);},
    close() {root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); chalk.level = previousColor;},
  };
}

test("history and incoming PR views release the top tabs while an editable draft and commands keep focus",async()=>{
  const target={kind:"gitlab",instance:"https://git.example.com",repository:"team/repo",account:"reviewer"};
  const io=mount(data(),tree(),undefined,target);
  try{
    await wait();io.enableMouse();
    await io.send("\r");await io.send("\r");
    expect(io.text()).toContain("Git 分支 / 合并图");
    await io.send("/");await io.clickHeader("协作");
    expect(io.text()).toContain("Git 分支 / 合并图");
    await io.send("\x1b");await io.clickHeader("协作");
    expect(io.headerFocused()).toBe(true);expect(io.text()).toContain("收到的 PR");
    await io.send("\r");await io.send("\x1b[C");await io.send("\r");await io.send("\r");
    expect(io.text()).toContain("Configured repository PR");
    await io.clickHeader("工作区");await io.clickHeader("工作区");
    expect(io.text()).not.toContain("Configured repository PR");
    await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain("正式提交的语义摘要");
    await io.clickHeader("配置");
    expect(io.text()).toContain("正式提交的语义摘要");
    expect(io.calls.some(c=>c.name==="publish.prepare")).toBe(false);
  }finally{io.close();}
});

test("history selectors show the selected commit instead of a position count",async()=>{
  const io=mount();
  try{
    await wait();expect(io.text()).not.toContain("<1/2>");expect(io.text()).toContain("<aaaaaaaa>");
    await io.send("\r");await io.send("\x1b[C");
    expect(io.text()).toContain("<bbbbbbbb>");expect(io.text()).toContain("iteration one");
  }finally{io.close();}
});

test("a visible workspace row can be selected, then opened from header focus without changing the source",async()=>{
  const io=mount();
  try{
    await wait();
    io.enableMouse();
    const line=io.text().split("\n").findIndex(text=>text.includes("整理当前记录"));
    expect(line).toBeGreaterThan(0);
    const col=io.text().split("\n")[line]!.indexOf("整理当前记录")+1;
    const click="\x1b[<0;"+col+";"+(line+1)+"M\x1b[<0;"+col+";"+(line+1)+"m";
    await io.send(click);
    expect(io.selected().some(s=>s.includes("整理当前记录"))).toBe(true);
    expect(io.text()).not.toContain("正式提交的语义摘要");
    await io.send(click);
    expect(io.text()).toContain("正式提交的语义摘要");
    expect(io.text()).not.toContain(oid("a"));
    await io.send("\x1b[B");await io.send("\x1b[B");await io.send("\r");
    expect(io.footer().cmdInput.value).toBe(oid("a"));
    expect(io.calls.some(c=>c.name==="publish.prepare")).toBe(false);
  }finally{io.close();}
});

test("four terminal pages browse real data with no idle editor, and held Down remains bounded", async () => {
  const io = mount();
  try {
    await wait(); expect(io.text()).toContain("工作区"); expect(io.text()).toContain("版本发布"); expect(io.footer().hidden).toBe(true);
    await io.send("\r"); expect(io.footer().hidden).toBe(true); expect(io.text()).toContain("iteration two");
    for (let index = 0; index < 25; index++) await io.send("\x1b[B");
    expect(io.selected().some(row => row.includes("本地正式 Git"))).toBe(true); expect(io.text()).not.toContain("› "); expect(io.calls.map(c => c.name)).toEqual(["publish.items", "publish.workspace"]);
    for (const width of [40, 80, 110]) {await io.resize(width, 24); expect(io.footer().hidden).toBe(true); expect(io.text()).toContain("本地正式 Git");}
    await io.send("\x1b"); expect(io.text()).not.toContain("←/→ 页头"); await io.send("\x1b[C"); await io.send("\r");
    expect(io.text()).toContain("我的提交"); expect(io.text()).toContain("收到的 PR"); expect(io.footer().hidden).toBe(true);
  } finally {io.close();}
});

test("fresh Publish starts at Workspace despite a previously saved collaboration tab, and empty work has no duplicate actions",async()=>{
 const workspace=tree();workspace.commits=[];
 const io=mount(data(),workspace,{tab:1,sub:1});try{
  await wait();expect(io.headerFocused()).toBe(true);expect(io.text()).not.toContain("收到的 PR");
  expect(io.text()).not.toContain("Workspace");expect(io.text()).not.toContain("整理所选 0");expect(io.text()).not.toContain("进入协作");
  expect(io.text().match(/过程 Git/g)).toHaveLength(1);expect(io.text().match(/本地正式 Git/g)).toHaveLength(1);
 }finally{io.close();}
});

test("repository PR browsing directly reuses the saved account target without another form",async()=>{
 const target={kind:"gitlab",instance:"https://git.example.com",repository:"team/repo",account:"reviewer"};
 const io=mount(data(),tree(),undefined,target);try{
  await wait();await io.headerTab(1);await io.send("\r");await io.send("\x1b[C");await io.send("\r");await io.send("\r");
  expect(io.text()).toContain("Configured repository PR");expect(io.text()).not.toContain("账户登录名");expect(io.text()).not.toContain("读取对象");
  expect(io.calls.filter(call=>call.name==="publish.platform_read")).toHaveLength(1);
  expect(io.calls.find(call=>call.name==="publish.platform_read")?.args).toEqual({project:"test",target,resource:{kind:"pulls"},page:1});
  expect(io.calls.every(call=>["publish.items","publish.workspace","publish.get","publish.platform_read"].includes(call.name))).toBe(true);
 }finally{io.close();}
});

test("independent Issue follow-up separates observation, local comment and explicit model use",async()=>{
  const target={kind:"github",instance:"https://github.com",repository:"team/repo",account:"reviewer"};
  const io=mount(data(),tree(),undefined,target);
  try{
    await wait();await io.headerTab(1);
    for(const key of ["\r","\x1b[C","\r","\x1b[B","\r"])await io.send(key);
    expect(io.text()).toContain("Independent Issue");expect(io.text()).not.toContain("Mixed list PR");
    await io.send("\r");expect(io.text()).toContain("Check restart");
    expect(io.calls.some(c=>c.name==="publish.watch")).toBe(false);
    await io.send("\r");expect(io.text()).toContain("准备评论草稿");
    const tracked=io.calls.find(c=>c.name==="publish.watch")!;
    expect(tracked.args).toMatchObject({action:"track",resource:{kind:"issue",number:9},observation:"issue9"});
    await io.send("\x1b[B");await io.send("\r");await io.send("\r");
    expect(io.footer().kind).toBe("normal");
    await io.send("Please verify restart");await io.send("\x13");
    expect(io.calls.filter(c=>c.name==="publish.watch").at(-1)?.args).toMatchObject({
      action:"draft",draft:{kind:"comment",body:"Please verify restart"},watch_id:"watched",expected_revision:1});
    expect(io.calls.some(c=>c.name==="publish.watch.send"||c.name==="runtime.btw")).toBe(false);
    await io.send("\x1b[B");await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain("只读 BTW");await io.send("\r");
    expect(io.calls.some(c=>c.name==="runtime.btw")).toBe(false);
    for(const key of ["\x1b[B","\x1b[B","\r","\x1b[B","\r"])await io.send(key);
    expect(io.calls.filter(c=>c.name==="runtime.btw").map(c=>c.args)).toEqual([
      {project:"test",publish_review:{watch_id:"watched",expected_revision:1}}]);
    expect(io.calls.some(c=>c.name==="publish.watch.send")).toBe(false);
  }finally{io.close();}
});

test("saving an existing repository target does not require re-entering its encrypted credential",async()=>{
 const target={kind:"github",instance:"https://github.com",repository:"team/repo",account:"existing"};
 const io=mount(data(),tree(),undefined,target);try{
  await wait();await io.headerTab(3);await io.send("\r");await io.send("\x1b[C");await io.send("\r");await io.send("\x13");
  expect(io.calls.some(call=>call.name==="publish.account.save")).toBe(false);
  expect(io.calls.find(call=>call.name==="publish.set")?.args).toMatchObject({section:"platform_target",value:target,expected_value:target});
  expect(io.text()).toContain("仓库账户已保存");
 }finally{io.close();}
});

test("held workspace navigation coalesces presentation saves and performs no backend reads",async()=>{
 const io=mount();let writes=0;const save=io.local.set;io.local.set=(key,value)=>{writes++;save(key,value);};
 try{await wait();await io.send("\r");await new Promise(r=>setTimeout(r,180));writes=0;
  const calls=io.calls.length;
  for(let i=0;i<24;i++)await io.repeat(i%2?"\x1b[A":"\x1b[B",1);
  await new Promise(r=>setTimeout(r,180));expect(writes).toBeLessThan(4);expect(io.calls).toHaveLength(calls);
 }finally{io.close();}
});

test("Publish /help preserves graph selections and reading help starts no operation",async()=>{
 const io=mount();try{
  await wait();await io.send('\r');await io.send('\x1b[C');
  await new Promise(resolve=>setTimeout(resolve,180));
  const saved=io.local.get<any>('workbench.view');const reads=io.calls.length;
  await io.send('/help');await io.send('\r');expect(io.text()).toContain('Publish 使用说明');expect(io.text()).toContain('工作区');
  expect(io.calls).toHaveLength(reads);await io.send('\x1b');expect(io.text()).toContain('过程 Git');
  expect(io.local.get<any>('workbench.view')?.source).toBe(saved?.source);
  expect(io.calls.some(call=>['publish.prepare','publish.execute','publish.set'].includes(call.name))).toBe(false);
 }finally{io.close();}
});

test('Publish primary and secondary headers require Enter; Down and Tab never transfer focus',async()=>{
 const io=mount();try{await wait();expect(io.headerFocused()).toBe(true);await io.send('\x1b[B');await io.send('\t');expect(io.headerFocused()).toBe(true);
  await io.send('\x1b[C');await io.send('\r');expect(io.headerFocused()).toBe(false);expect(io.headerFocused(2)).toBe(true);
  await io.send('\x1b[B');await io.send('\t');expect(io.headerFocused(2)).toBe(true);await io.send('\r');expect(io.headerFocused(2)).toBe(false);
 }finally{io.close();}
});

test("Workbench command discovery keeps the graph and only opens the operation after explicit submission",async()=>{
 const io=mount();try{
  await wait();await io.send('\r');const reads=io.calls.length;
  await io.send('/');expect(io.footer().suggestions.some((row:any)=>row.label==='/formal')).toBe(true);
  expect(io.text()).toContain('过程 Git');expect(io.calls).toHaveLength(reads);
  await io.send('formal');expect(io.calls).toHaveLength(reads);await io.send('\r');
  expect(io.text()).toContain('准备本地正式整理');expect(io.calls.some(call=>call.name==='publish.prepare')).toBe(false);
 }finally{io.close();}
});

test("opening a selected root compares its own tree and returns to the same node", async () => {
  const workspace = tree(); workspace.commits[1]!.parents = [];
  const io = mount(data(), workspace);
  try {
    await wait(); await io.send("\r"); await io.send("\x1b[C"); await io.send("\r");
    expect(io.text()).toContain("iteration one");
    await io.send("\r");
    expect(io.calls.find(call => call.name === "publish.diff")?.args).toMatchObject({head_oid: oid("b"), base_oid: "", snapshot_id: "head"});
    expect(io.text()).toContain("空树");
    await io.send("\x1b"); await io.send("\x1b");
    expect(io.text()).toContain("iteration one");
    expect(io.calls.every(call => ["publish.items", "publish.workspace", "publish.history", "publish.diff"].includes(call.name))).toBe(true);
  } finally {io.close();}
});

test("a single click on a follow-up neither requests a review nor confirms it",async()=>{
  const target={kind:"github",instance:"https://github.com",repository:"team/repo",account:"reviewer"};
  const io=mount(data(),tree(),undefined,target);
  try{
    io.enableMouse();
    await wait();await io.headerTab(1);
    for(const key of ["\r","\x1b[C","\r","\x1b[B","\r","\r","\r"])await io.send(key);
    await io.clickRow("申请 BTW 评议");
    expect(io.selected().some(row=>row.includes("申请 BTW 评议"))).toBe(true);
    expect(io.text()).not.toContain("只读 BTW");
    await io.clickRow("申请 BTW 评议");
    await io.clickRow("将本版证据");
    expect(io.calls.some(call=>call.name==="runtime.btw")).toBe(false);
    await io.clickRow("将本版证据");
    expect(io.calls.filter(call=>call.name==="runtime.btw").map(call=>call.args)).toEqual([
      {project:"test",publish_review:{watch_id:"watched",expected_revision:1}}]);
  }finally{io.close();}
});

test("file selection and preparation move focus on one click and use Enter on the second", async () => {
  const workspace=tree();workspace.commits=[];
  const io=mount(data(),workspace);
  try {
    io.enableMouse();
    await wait();await io.send("\r");await io.send("\x1b[B");await io.send("\r");
    await io.clickRow("private.txt");
    expect(io.selected().some(line=>line.includes("private.txt"))).toBe(true);
    expect(io.text()).not.toContain("[x]");
    await io.clickRow("private.txt");
    expect(io.text()).toContain("[x] private.txt");
    await io.clickRow("准备所选文件");
    expect(io.text()).not.toContain("准备本地正式整理");
    await io.clickRow("准备所选文件");
    expect(io.text()).toContain("准备本地正式整理");
    expect(io.text()).toContain("private.txt");
    expect(io.calls.every(call=>["publish.items","publish.workspace"].includes(call.name))).toBe(true);
  } finally {io.close();}
});

test("empty workspace opens a read-only file selector and binds only checked paths to the formal draft", async () => {
  const workspace=tree();workspace.commits=[];
  const io=mount(data(),workspace);
  try {
    await wait();await io.send("\r");await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain("首个提交");
    await io.send(" "); await io.send("\x1b[B"); await io.send("\x1b[B"); await io.send("\r");
    expect(io.text()).toContain("准备本地正式整理");
    expect(io.text()).toContain("测试 one.py");
    expect(io.calls.every(call=>["publish.items","publish.workspace"].includes(call.name))).toBe(true);
    await io.send("\r");await io.send("feat: first selection");await io.send("\r");await io.send("\x13");
    expect(io.text()).toContain("请填写这次改动的接手负责人");
    await io.send("\r");await io.send("maintainer");await io.send("\r");await io.repeat("\x13",3);
    const saved=io.calls.filter(call=>call.name==="publish.prepare");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.args).toMatchObject({paths:["测试 one.py"],source_ref:"worktree:"+"a".repeat(64),
      title:"feat: first selection",source_role:"workspace",target_role:"workspace",method:"squash",base_oid:""});
    expect(io.calls.some(call=>call.name==="publish.execute")).toBe(false);
  } finally {io.close();}
});

test("source graph selection pre-fills the formal draft, while Enter never creates a commit", async () => {
  const io = mount();
  try {
    await wait(); await io.send("\r"); await io.send(" "); await io.send("\x1b[C"); await io.send(" "); await io.send("\x1b[B"); await io.send("\r");
    expect(io.text()).toContain("准备本地正式整理"); expect(io.text()).toContain("publish/formal"); expect(io.footer().hidden).toBe(true);
    expect(io.calls.every(call => ["publish.items", "publish.workspace"].includes(call.name))).toBe(true);
    await io.send("\r"); expect(io.footer().kind).toBe("normal");
    await io.send("feat: coherent change"); await io.send("\r"); expect(io.footer().hidden).toBe(true);
    await io.send("\x13");
    expect(io.calls.some(call=>call.name==="publish.prepare")).toBe(false);
    expect(io.text()).toContain("请填写这次改动的接手负责人");
    await io.send("\r");await io.send("maintainer");await io.send("\r");
    await io.repeat("\x13", 3);
    const args = io.calls.find(call => call.name === "publish.prepare")!.args;
    expect(io.calls.filter(call => call.name === "publish.prepare")).toHaveLength(1);
    expect(args.target_role).toBe("workspace"); expect(args.selected_commits).toEqual([oid("a"), oid("b")]); expect(args.base_oid).toBe(oid("c"));
    expect(args.owner).toBe("maintainer"); expect(args.title).toBe("feat: coherent change"); expect(args.destination).toBe("formal");
  } finally {io.close();}
});

test("preparing a different commit cannot inherit another selection's unfinished draft",async()=>{
  const io=mount();
  try{
    await wait();await io.send("\r");await io.send("\x1b[B");await io.send("\r");
    await io.send("\r");await io.send("for first only");await io.send("\r");await io.send("\x1b");
    await io.send("\x1b[A");await io.send("\x1b[C");await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain(oid("b").slice(0,12));expect(io.text()).not.toContain("for first only");
    await io.send("\x1b");await io.send("\x1b[A");await io.send("\x1b[D");await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain(oid("a").slice(0,12));expect(io.text()).toContain("for first only");
    expect(io.calls.some(c=>c.name==="publish.prepare")).toBe(false);
  } finally {io.close();}
});

test("Publish form help retains staged fields and treats /help as literal text while editing",async()=>{
 const io=mount(data(),tree(),{tab:3});try{
  await wait();await io.headerTab(3);await io.send('\r');await io.send('\x1b[C');await io.send('\x1b[C');await io.send('\r');await io.send('\r');
  await io.send('\x15');await io.send('/help literal prefix');expect(io.footer().kind).toBe('normal');
  await io.send('\r');const reads=io.calls.length;await io.send('/help');await io.send('\r');
  expect(io.text()).toContain('Publish 使用说明');expect(io.calls).toHaveLength(reads);
  await io.send('\x1b');expect(io.text()).toContain('/help literal prefix');
  expect(io.calls.some(call=>call.name==='publish.set')).toBe(false);await io.send('\x13');
  expect(io.calls.find(call=>call.name==='publish.set')?.args.value.prefix).toBe('/help literal prefix');
 }finally{io.close();}
});

test("saved source selections are never silently reduced when they move outside the visible page", async () => {
  const io = mount(data(), tree(), {tab: 0, source: oid("a"), marked: [oid("f")]});
  try {
    await wait(); await io.send("\r"); await io.send("\x1b[B"); await io.send("\r");
    expect(io.text()).toContain("请先核对或清空");
    expect(io.calls.some(call => call.name === "publish.prepare")).toBe(false);
  } finally {io.close();}
});

test("a project with no candidates can open repository PR browsing without preparing a candidate", async () => {
  const io = mount();
  try {
    await wait(); await io.send("\x1b[C"); await io.send("\r"); await io.send("\x1b[C"); await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("请先在配置的账户页保存仓库账户");expect(io.text()).not.toContain("前往账户配置");
    expect(io.text()).not.toContain("读取对象"); expect(io.footer().hidden).toBe(true);
    expect(io.calls.map(call => call.name)).toEqual(["publish.items", "publish.workspace","publish.get"]);
    await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain("请先在配置的账户页保存仓库账户");expect(io.text()).not.toContain("实例地址:");expect(io.text()).not.toContain("访问令牌:");
    expect(io.calls.map(call => call.name)).toEqual(["publish.items", "publish.workspace","publish.get"]);
    await io.send("\x1b");expect(io.text()).toContain("读取仓库 PR");
  } finally {io.close();}
});

test("the settings header previews exactly the five groups without requests or input",async()=>{
  const io=mount();
  try {
    io.enableMouse();await wait();
    const initial=io.calls.length;
    await io.clickHeader("配置");
    expect(io.headerFocused()).toBe(true);
    expect(io.footer().hidden).toBe(true);
    for (const label of ["仓库与分支","账户","提交规范","隐私与署名","验证检查"])expect(io.text()).toContain(label);
    expect(io.text()).not.toContain("远端仓库:");
    expect(io.text()).not.toContain("未配置");
    expect(io.calls).toHaveLength(initial);
    await io.send("\x1b[D");await io.send("\x1b[C");
    expect(io.text()).toContain("验证检查");
    expect(io.calls).toHaveLength(initial);
    await io.send("\r");
    expect(io.calls.filter(c=>c.name==="publish.get")).toHaveLength(1);
    expect(io.text()).toContain("远端仓库:");
    await io.send("\x1b");
    expect(io.text()).toContain("提交规范");expect(io.headerFocused()).toBe(true);
    expect(io.text()).not.toContain("远端仓库:");
    await io.resize(54,11);
    expect(io.text()).toContain("账户");expect(io.footer().hidden).toBe(true);
    expect(io.calls.length).toBe(initial+1);
  } finally {io.close();}
});

test("settings keep their header while reading or unavailable, and retry only on confirmation",async()=>{
  let reject!:(err:Error)=>void, reads=0;
  const io=mount(data(),tree(),undefined,undefined,undefined,async()=>{
    if(++reads===1)return new Promise((_,fail)=>{reject=fail;});
    return {project:"test",remote_url:"",commit_format:{},privacy:{}};
  });
  try{
    await wait();await io.headerTab(3);await io.send("\r");await io.send("\r");
    expect(reads).toBe(1);expect(io.text()).toContain("正在读取配置");
    reject(Error("read failed"));await wait();
    expect(io.text()).toContain("无法读取发布配置");
    expect(io.text()).not.toContain("正在读取配置");
    expect(io.footer().hidden).toBe(true);
    await io.send("\r");expect(reads).toBe(2);expect(io.text()).toContain("远端仓库:");
    expect(io.headerFocused(2)).toBe(true);
    await io.send("\x1b");expect(io.headerFocused()).toBe(true);
  }finally{io.close();}
});

test("configuration sections show their fields immediately, without a third menu or lower separator", async () => {
  const io = mount(data(), tree(), {tab: 3});
  try {
    await wait(); await io.headerTab(3); await io.send("\r");
    expect(io.text()).toContain("远端仓库:");
    expect(io.text()).not.toContain("Enter 进入字段列表");
    expect(io.text().split("\n").filter(line => line.trim().startsWith("─"))).toHaveLength(1);
    expect(io.footer().hidden).toBe(true);
    await io.send("\x1b[C");
    expect(io.text()).toMatch(/实例地址:\s+https:\/\/github.com/);
    expect(io.text()).toMatch(/访问令牌:\s+—/);
    expect(io.text()).not.toContain("配置仓库账户");
    await io.send("\x1b[C");
    expect(io.text()).toMatch(/前缀:\s+TEST/); expect(io.footer().hidden).toBe(true);
    expect(io.local.get("settings/group/2")).toBeUndefined();
    await io.send("ignored"); expect(io.text()).toMatch(/前缀:\s+TEST/);
    await io.send("\r"); expect(io.selected().some(row => /前缀:\s+TEST/.test(row))).toBe(true); expect(io.footer().hidden).toBe(true);
    await io.send("\r"); expect(io.footer().kind).toBe("normal");
    await io.send("\x15"); await io.send("DEMO"); await io.send("\r");
    expect(io.text()).toMatch(/前缀:\s+DEMO/); expect(io.footer().hidden).toBe(true);
    expect(io.local.get<any>("settings/group/2").values.prefix).toBe("DEMO");
    await io.send("\x1b");await io.send("\x1b");
    expect(io.text()).toContain("提交规范");expect(io.text()).not.toContain("DEMO");
    await io.send("\r");expect(io.text()).toMatch(/前缀:\s+DEMO/);
    await io.send("\r");
    await io.send("\x1b"); expect(io.text()).toMatch(/前缀:\s+DEMO/);
    await io.send("\x1b[C"); await io.send("\x1b[D");
    expect(io.text()).toMatch(/前缀:\s+DEMO/);
    expect(io.calls.every(call => ["publish.items", "publish.workspace", "publish.get"].includes(call.name))).toBe(true);
  } finally {io.close();}
});

test("commit templates and toggles are staged as inline choices and never open a text box", async () => {
  const io=mount(data(), tree(), {tab:3});
  try {
    await wait(); await io.headerTab(3); await io.send("\r");
    await io.send("\x1b[C"); await io.send("\x1b[C");
    expect(io.calls.some(c=>c.name==="template.list")).toBe(false);
    await io.send("\r"); await io.send("\x1b[B"); await io.send("\x1b[B");
    await io.send("\r"); await io.send("\x1b[C");
    expect(io.footer().hidden).toBe(true);
    expect(io.text()).toMatch(/编号补零:.*<.*>/);
    await io.send("\x1b");await io.send("\x1b[B");await io.send("\x1b[B");
    await io.send("\r"); await io.send("\x1b[C");
    expect(io.footer().hidden).toBe(true);
    await io.send("\r");expect(io.text()).toMatch(/模板:\s+concise/);
    expect(io.calls.some(c=>c.name==="publish.set")).toBe(false);
  } finally {io.close();}
});

test("choosing a platform changes its public default only on confirmation",async()=>{
  const io=mount(data(),tree(),{tab:3});
  try {
    await wait();await io.headerTab(3);await io.send("\r");await io.send("\x1b[C");
    await io.send("\r");await io.send("\r");await io.send("\x1b[C");
    expect(io.footer().hidden).toBe(true);expect(io.text()).toContain("https://github.com");
    await io.send("\r");expect(io.text()).toContain("https://gitlab.com");
    expect(io.text()).toContain("GitLab");expect(io.footer().hidden).toBe(true);
    expect(io.calls.some(c=>c.name==="publish.set" || c.name==="publish.account.save")).toBe(false);
  } finally {io.close();}
});

test("the inline account form masks its token and only Ctrl+S saves through the existing native account API", async () => {
  const io = mount(data(), tree(), {tab: 3});
  try {
    await wait(); await io.headerTab(3); await io.send("\r"); await io.send("\x1b[C");
    expect(io.text()).toContain("实例地址:"); expect(io.footer().hidden).toBe(true);
    await io.send("\r");
    await io.send("\x1b[B"); await io.send("\x1b[B"); await io.send("\r");
    await io.send("demo-team/bookmarks"); await io.send("\r");
    await io.send("\x1b[B"); await io.send("\r"); await io.send("demo-maintainer"); await io.send("\r");
    await io.send("\x1b[B"); await io.send("\r"); await io.send("local-example-token");
    expect(io.text()).not.toContain("local-example-token");
    expect(io.footer().cmdInput.value).toBe("•".repeat(19));
    expect(io.local.get<any>("settings/account").values).not.toHaveProperty("token");
    await io.send("\r"); expect(io.calls.some(call => call.name === "publish.account.save")).toBe(false);
    await io.send("\x13");
    expect(io.calls.find(call => call.name === "publish.account.save")!.args).toMatchObject({project: "test", token: "local-example-token",
      target: {kind: "github", instance: "https://github.com", repository: "demo-team/bookmarks", account: "demo-maintainer"}});
    expect(io.footer().hidden).toBe(true); expect(io.text()).toContain("凭据已保存");
    expect(io.calls.find(call=>call.name==="publish.set")?.args).toMatchObject({section:"platform_target",expected_value:{},value:{repository:"demo-team/bookmarks",account:"demo-maintainer"}});
  } finally {io.close();}
});

test("a saved configuration rebinds its acknowledged revision before the next edit", async () => {
  const io = mount(data(), tree(), {tab: 3});
  try {
    await wait(); await io.headerTab(3); await io.send("\r"); await io.send("\x1b[C"); await io.send("\x1b[C");
    for (const prefix of ["FIRST", "SECOND"]) {
      await io.send("\r"); await io.send("\r"); await io.send("\x15"); await io.send(prefix); await io.send("\x13");
      expect(io.text()).not.toContain("配置已变化");
      expect(io.footer().hidden).toBe(true);
    }
    const writes = io.calls.filter(call => call.name === "publish.set");
    expect(writes).toHaveLength(2);
    expect(writes[0]!.args.expected_value.prefix).toBe("TEST");
    expect(writes[1]!.args.expected_value.prefix).toBe("FIRST");
    expect(writes[1]!.args.value.prefix).toBe("SECOND");
  } finally {io.close();}
});

test("a Workspace validation warning cannot follow navigation or return with the old page", async () => {
  const workspace = tree(); workspace.commits = [{oid: oid("a"), parents: [], subject: "root commit"}];
  const io = mount(data(), workspace);
  try {
    await wait(); await io.send("\r"); await io.send("\x1b[B"); await io.send("\r");
    expect(io.text()).toContain("整理范围需要父提交作为基线");
    await io.send("\x1b"); await io.send("\x1b[C");
    expect(io.text()).not.toContain("整理范围需要父提交作为基线");
    await io.send("\x1b[D"); expect(io.text()).not.toContain("整理范围需要父提交作为基线");
    expect(io.calls.some(call => call.name === "publish.prepare")).toBe(false);
  } finally {io.close();}
});

test("Workspace validation feedback expires while staying on the same page", async () => {
  const workspace = tree(); workspace.commits = [{oid: oid("a"), parents: [], subject: "root commit"}];
  const io = mount(data(), workspace);
  try {
    await wait(); await io.send("\r"); await io.send("\x1b[B"); await io.send("\r");
    expect(io.text()).toContain("整理范围需要父提交作为基线");
    await new Promise(resolve => setTimeout(resolve, 6150));
    expect(io.text()).not.toContain("整理范围需要父提交作为基线");
    expect(io.calls.some(call => call.name === "publish.prepare")).toBe(false);
  } finally {io.close();}
}, 10000);

test("incoming PR drill-down uses its platform patch rather than the unrelated candidate Git", async () => {
  const records = data(); records.items.push({id: "item", identity_kind: "stable_item", title: "local item", kind: "candidate", scope: "local", owner: "owner", status: "prepared", current_node: "verify",
    reason: "FIXED_CANDIDATE", allowed_actions: ["collaborate", "work"], nodes: [], recorded: {is_incoming: true}, candidate_oid: oid("a"), binding: "binding", revision: 1,
    source: {created_at: ""}, collaboration: {drafts: [], snapshots: [{id: "pr9", binding: "binding", target: {kind: "github", instance: "https://github.com", repository: "example/repo", account: "owner"}, resource: {kind: "pull", number: 9}, page: 1,
      document: {id: "9", title: "Pinned PR nine", refs: {head_sha: oid("d"), base_sha: oid("c")}}, files: [{path: "feature.ts", old_path: "feature.ts", unavailable: false, patch: "@@ -1 +1 @@\n-old\n+saved PR patch\n"}]}]}});
  const item=records.items[0];
  const draft={id:"unsent",state:"draft",binding:item.binding,target:item.collaboration.snapshots[0].target,resource:{kind:"pull",number:9}, content:{kind:"review",decision:"REQUEST_CHANGES",body:"my saved feedback"}};
  item.collaboration.drafts=[draft,{...draft,id:"2",target:{...draft.target,account:"someone"},content:{body:"wrong account"}},
    {...draft,id:"3",resource:{kind:"pull",number:10},content:{body:"wrong PR"}},{...draft,id:"4",state:"sent",content:{body:"already sent"}}];
  const io = mount(records);
  try {
    await wait(); await io.send("\x1b[C"); await io.send("\r"); await io.send("\x1b[C"); await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("1 份未发送");
    await io.send("\x1b[B");await io.send("\r");
    expect(io.text()).toContain("审查 · 要求修改");expect(io.text()).toContain("my saved feedback");expect(io.text()).not.toMatch(/wrong account|wrong PR|already sent/);
    await io.send("\x1b");
    expect(io.text()).toContain("查看变更"); expect(io.text()).toContain("讨论与记录"); expect(io.text()).toContain("处理这个 PR");
    await io.send("\r"); await io.send("\r"); expect(io.text()).toContain("saved PR patch");
    expect(io.calls.some(call => call.name === "publish.diff")).toBe(false); expect(io.footer().hidden).toBe(true);
    await io.send("\x1b"); await io.send("\x1b"); await io.send("\x1b[B"); await io.send("\x1b[B"); await io.send("\r"); await io.send("\r");
    expect(io.text()).toContain("来源尚未绑定"); expect(io.calls.some(call => call.name === "publish.prepare")).toBe(false);
  } finally {io.close();}
});

function paired() {
  const records=data(), workspace=tree();
  for (const n of ["14","16"]) {
    const target="refs/heads/publish/reading-"+n, hash=oid(n==="14"?"c":"d");
    records.items.push({id:n, title:"Reading "+n, status:"integrated", scope:"local",kind:"candidate",
      identity_kind:"stable_item", allowed_actions:["branch"], revision:1, reason:"FIXED_CANDIDATE", current_node:"integrate",
      owner:"Local Tester", candidate_oid:hash, binding:n, label:"Test "+n, evidence:[],reviews:[],target,
      candidate:{role:"workspace",source_ref:"HEAD",oid:hash},
      nodes:[{id:"record",status:"recorded",reason:"FIXED_CANDIDATE"},{id:"verify",status:"passed",reason:"FIXED_CANDIDATE"},
        {id:"integrate",status:"integrated",reason:"FIXED_CANDIDATE"}], source:{created_at:""},plan:{destination:"formal",target_role:"workspace",target_ref:target,method:"squash"}});
    workspace.formal_commits.unshift({item_id:n, operation_id:"op"+n, subject:"Reading "+n,
      oid:hash,parents:[oid("e")],target_ref:target,sources:[oid("a")]});
  }
  workspace.formal_total=2;
  return {records,workspace};
}

test("Workspace history uses the selected commit and rejects a different snapshot",async()=>{
  for(const drift of [false,true]){
    const workspace=tree(), io=mount(data(),workspace,undefined,undefined,drift?"changed":undefined);
    try{
      await wait();await io.send("\r");await io.send("\x1b[C");
      expect(io.text()).toContain("iteration one");
      await io.send("\r");
      if(drift)expect(io.text()).toContain("历史记录已变化");
      else expect(io.text()).toContain(oid("b").slice(0,12));
      expect(io.calls.some(c=>c.name==="publish.diff")).toBe(false);
    }finally{io.close();}
  }
});

test("workspace consolidation uses the visible destination and identifies its marked sources",async()=>{
  const {records,workspace}=paired(),io=mount(records,workspace);
  try{
    await wait();await io.send("\r");await io.send(" ");await io.send("\x1b[C");
    await io.send("\x1b[B");await io.send("\x1b[B");
    expect(io.selected().some(row=>row.includes("选择工作区文件"))).toBe(true);
    await io.send("\x1b[B");await io.send("\x1b[C");
    await io.send("\x1b[A");await io.send("\x1b[A");
    expect(io.text()).toContain("aaaaaaaa → publish/reading-14");
    await io.send("\r");
    expect(io.text()).toContain(oid("a").slice(0,12));expect(io.text()).toContain("publish/reading-14");
    expect(io.text()).not.toContain("publish/reading-16");
    expect(io.calls.some(c=>c.name==="publish.prepare")).toBe(false);
  }finally{io.close();}
});

test("Branch series follows the marked operation and never guesses across two branches",async()=>{
  for(const multiple of [false,true]){
    const {records,workspace}=paired(),io=mount(records,workspace);
    try{
      await wait();await io.headerTab(1);await io.send("\r");await io.send("\r");
      if(multiple)await io.send(" ");
      await io.send("\x1b[B");await io.send(" ");await io.send("\x1b[B");await io.send("\r");
      if(multiple)expect(io.text()).toContain("请选择一条正式提交");
      else{
        expect(io.text()).toContain("准备发布分支");expect(io.text()).not.toContain("prepare_publish");
        expect(io.text()).toContain("publish/reading-14");
        expect(io.text()).not.toContain("publish/reading-16");
      }
      expect(io.calls.some(c=>c.name==="publish.branch")).toBe(false);
    }finally{io.close();}
  }
});

test("Release row Enter and /flow address the same revision even after reorder",async()=>{
  for(const action of ["","/flow"]){
    const {records,workspace}=paired(),io=mount(records,workspace);
    try{
      await wait();await io.headerTab(2);await io.send("\r");await io.send("\r");await io.send("\x1b[B");
      expect(io.selected().some(r=>r.includes("Reading 16"))).toBe(true);
      records.items=[...records.items].reverse();
      await io.send("\x12");await wait();
      expect(io.selected().some(r=>r.includes("Reading 16"))).toBe(true);
      if(action)await io.send(action);
      await io.send("\r");
      expect(io.text()).toContain("Reading 16");expect(io.text()).not.toContain("Reading 14");
    }finally{io.close();}
  }
});
test("a revision change between selecting and executing cannot authorize the new revision",async()=>{
  const {records,workspace}=paired();
  records.items[1].allowed_actions=["verify"];
  const io=mount(records,workspace);
  try{
    await wait();await io.headerTab(2);await io.send("\r");await io.send("\r");await io.send("\x1b[B");
    expect(io.selected().some(row=>row.includes("Reading 16"))).toBe(true);
    await io.send("/verify");records.items[1].revision++;
    await io.send("\r");await wait();
    expect(io.calls.some(c=>c.name==="publish.verify")).toBe(false);
    expect(io.text()).toContain("所选事项已变化");
  }finally{io.close();}
});

test("No item on the process graph means no fall-through to first /verify",async()=>{
  const {records,workspace}=paired();
  records.items[0].allowed_actions=["verify"];
  const io=mount(records,workspace);
  try{
    await wait();await io.send("\r");await io.send("/verify");await io.send("\r");
    expect(io.text()).toContain("请选中支持此操作");expect(io.calls.some(c=>c.name==="publish.verify")).toBe(false);
  }finally{io.close();}
});
