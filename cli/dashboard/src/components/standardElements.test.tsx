import React from "react";
import {test, expect} from "bun:test";
import chalk from "chalk";
import {PassThrough} from "node:stream";
import {Box, Text, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {InputProvider} from "../input/runtime.js";
import {LanguageContext} from "../ui/PageFrame.js";
import {displayWidth} from "../theme/index.js";
import {EnumValue, FormFieldRow, fieldLabelWidth} from "./FormFieldRow.js";
import {SelectionRow, SelectionText, SuggestionRow} from "./Selection.js";
import {UpdatePanel} from "./UpdatePanel.js";
import {BinWorkspace} from "./BinWorkspace.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {FormalPanel} from "./FormalPanel.js";
import {TrialPanel} from "./TrialPanel.js";
import {RuntimeMenu} from "./RuntimeMenu.js";
import {GovernancePanel} from "./GovernancePanel.js";
import {LessonsPanel} from "./LessonsPanel.js";
import {LessonsTab} from "./LessonsTab.js";
import {executeCommand} from "../commands.js";
import {RunningBStrip} from "./RunningBStrip.js";
import {TaskMechanismsPanel} from "./TaskMechanismsPanel.js";
import {DecisionPanel} from "./DecisionPanel.js";
import {SearchableChoiceScene} from "./SearchableChoiceScene.js";
import {ContextStatus} from "./ContextStatus.js";
import {PageHeader} from "../ui/PageHeader.js";
import {BtwPanel} from "./BtwPanel.js";
import {RuntimeToolsPanel} from "./RuntimeToolsPanel.js";
import {RuntimeContentFocus} from "./runtimePointer.js";
import {PageActions} from "../ui/PageActions.js";

const wait=(ms=85)=>new Promise(resolve=>setTimeout(resolve,ms));
const mouse = (at: {x: number; y: number}, code = 35, suffix = "M") => `\x1b[<${code};${at.x+1};${at.y+1}${suffix}`;
// Production Ink rendering and input routing; no visible-terminal QA claim.
function mount(draw: (width:number,height:number)=>React.ReactNode,width:number,height:number) {
  const previous=chalk.level;chalk.level=3;
  const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
  const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:true,columns:width,rows:height});stdout.on("data",()=>{});
  const stderr:any=new PassThrough();stderr.on("data",()=>{});
  const view=()=> <InputProvider><Box width={stdout.columns} height={stdout.rows} flexDirection="column">{draw(stdout.columns,stdout.rows)}</Box></InputProvider>;
  const root=renderSync(view(),{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const ink:any=instances.get(stdout);ink.setAltScreenActive(true);ink.onRender();
  const line=(y:number)=>Array.from({length:ink.frontFrame.screen.width},(_,x)=>cellAt(ink.frontFrame.screen,x,y)?.char||"").join("");
  return {line, text:()=>Array.from({length:ink.frontFrame.screen.height},(_,y)=>line(y)).join("\n"), async send(keys:string){stdin.write(keys);await wait();},
    async resize(w:number,h:number){stdout.columns=w;stdout.rows=h;stdout.emit("resize");root.rerender(view());await wait();},
    locate(text:string){for(let y=0;y<ink.frontFrame.screen.height;y++){const row=line(y),at=row.indexOf(text);if(at>=0)return {x:displayWidth(row.slice(0,at)),y};}throw Error("Missing "+text+"\n"+Array.from({length:ink.frontFrame.screen.height},(_,y)=>line(y)).join("\n"));},
    styles(at:{x:number;y:number}){return ink.stylePool.get(cellAt(ink.frontFrame.screen,at.x,at.y)!.styleId).map((s:any)=>s.code) as string[];},
    close(){root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();chalk.level=previous;}};
}

function pointerClick(io:ReturnType<typeof mount>,label:string,count=1){
 const at=io.locate(label);
 return io.send((mouse(at,0)+mouse(at,0,"m")).repeat(count));
}

test("approval shows actual settings, keeps custom arguments visible and never grants by disclosing details",async()=>{
 const options=[{label:"Allow once",action:"allow_once"},{label:"Deny",action:"deny"}];
 let extra=false;
 const replies:number[]=[];
 const io=mount(()=> <DecisionPanel decision={{decision_id:"request",task_id:"82ab4dcc-e7f7-4711-b3cf-c5337be8b7ce",display_template:"permission",kind:"permission",options,
   display_context:{setting_mode:"disabled",purpose_template:"configure_web_search",approval_reason:"tool_contract"},
   permission_request:{tool_name:"configure_capability",effect:"process",resource:"config:provider-capabilities",
    purpose:"use configure_capability to continue the current task",
    arguments_preview:JSON.stringify({capability:"web_search",mode:"disabled",...(extra?{engine:"bing"}:{})})}} as any}
   selectedIndex={1} submitting={false} composing={false} controls={{select:()=>{},activate:id=>replies.push(id)}}/>,100,36);
 try{
  await wait();expect(io.text()).toContain("Disabled");
  expect(io.text()).not.toContain("config:provider-capabilities");
  expect(io.text()).toContain("all projects using this configuration");
  expect(io.text()).not.toContain("82ab4dcc");
  expect(io.text()).not.toContain("configure_capability");
  expect(io.text()).not.toContain(" · disabled");
  expect(io.text()).toContain("Why approval is needed: This changes");
  await pointerClick(io,"Show technical details");
  expect(io.text()).toContain("config:provider-capabilities");
  expect(io.text()).toContain("82ab4dcc-e7f7-4711-b3cf-c5337be8b7ce");
  expect(io.text()).toContain("configure_capability");
  expect(io.text()).toContain("web_search");
  await pointerClick(io,"Hide technical details");expect(replies).toEqual([]);
  expect(io.text()).not.toContain("82ab4dcc");
  extra=true;await io.resize(98,36);
  expect(io.text()).toContain("bing");
  await pointerClick(io,"Deny",2);expect(replies).toEqual([1]);
 }finally{io.close();}
});

test("ordinary BTW double-click adopts only after confirming the actual task and answer",async()=>{
 const calls:any[]=[];let closed=0;
 const client:any={ready:true,async callTool(op:string,args:unknown){
  calls.push({op,args});return {answer:"The short shelf stays short",sidecar_id:"s",discussion_ref:"reply"};
 }};
 const p:any={process_id:"opaque-main",display_name:"Shelf owner",status:"running",actor_kind:"supervisor",
  active_task_id:"owner-task",task_contract_revision:3};
 const worker:any={...p,process_id:"opaque-reader",display_name:"Export checks",parent_id:p.process_id,actor_kind:"worker",
  active_task_id:"export-task",task_contract_revision:5};
 const io=mount(width=><BtwPanel client={client} project="demo" cols={width} processes={{[p.process_id]:p,[worker.process_id]:worker}}
  processId={p.process_id} sidecarId="s" question="Review shelf" answer="" onDismiss={()=>closed++} onApply={()=>{}}/>,100,24);
 try{
  await wait();
  await pointerClick(io,"Interrupt & apply");
  expect(io.text()).not.toContain("Confirm target");
  await pointerClick(io,"Apply at boundary",2);
  expect(io.text()).toContain("Confirm target");
  expect(io.text()).not.toContain("opaque-main");
  await pointerClick(io,"Export checks");
  expect(calls.filter(c=>c.op==="runtime.btw.adopt")).toHaveLength(0);
  await io.send("\x1b");
  await pointerClick(io,"Apply at boundary",2);
  await pointerClick(io,"Export checks",2);
  expect(calls.filter(c=>c.op==="runtime.btw.adopt").map(c=>c.args)).toEqual([{
    project:"demo",process_id:"opaque-reader",task_id:"export-task",expected_revision:5,sidecar_id:"s",discussion_ref:"reply",mode:"boundary",
  }]);
  expect(closed).toBe(1);
 }finally{io.close();}
});

test("BTW never attaches an old conclusion to a failed follow-up or a replacement task",async()=>{
 let answers=0,closed=0;
 const client:any={ready:true,async callTool(op:string){
  if(op!=="runtime.btw")throw Error("Unexpected write");
  if(answers++)throw Error("offline");
  return {answer:"Use the current contract",sidecar_id:"s",discussion_ref:"first"};
 }};
 let task="original";
 const io=mount(width=><BtwPanel client={client} project="demo" cols={width}
  processes={{p:{process_id:"p",active_task_id:task,task_contract_revision:1,status:"running",display_name:"Owner"} as any}}
  processId="p" sidecarId="s" question="Current task?" answer="" onDismiss={()=>closed++} onApply={()=>{}}/>,100,24);
 try{
  await wait();await pointerClick(io,"Apply at boundary",2);
  task="replacement";await io.resize(97,24);
  expect(io.text()).toContain("Target changed");
  await io.send("\x1b");expect(io.text()).not.toContain("Apply at boundary");
  task="original";await io.resize(99,24);
  await pointerClick(io,"Follow-up");await io.send("What if it failed?");await io.send("\r");await wait();
  expect(answers).toBe(2);expect(io.text()).toContain("offline");
  expect(io.text()).not.toContain("Apply at boundary");
  await pointerClick(io,"Close",2);expect(closed).toBe(1);
 }finally{io.close();}
});

test("runtime preview selects, opens, cancels and confirms the named action separately",async()=>{
 const calls:any[]=[];
 const client:any={async callTool(op:string,args:any){calls.push({op,args});
  return {tools:["one","two"].map(name=>({name,version:2,state:"active",description:"Read "+name}))};
 }};
 function Tools(){
  const [active,setActive]=React.useState(false);
  return <RuntimeContentFocus.Provider value={()=>setActive(true)}><RuntimeToolsPanel client={client}
    project="demo" cols={100} interactive={active} onDismiss={()=>{}}/></RuntimeContentFocus.Provider>;
 }
 const io=mount(()=><Tools/>,100,24);
 try{
  await wait();await pointerClick(io,"two  v2");
  expect(io.text()).toContain("Read two");expect(io.text()).not.toContain("Archive");
  await pointerClick(io,"two  v2",2);
  await pointerClick(io,"Archive",2);
  expect(io.text()).toContain("Archive · two · v2");
  await pointerClick(io,"Cancel",2);expect(io.text()).not.toContain("Confirm archive");
  expect(calls.some(c=>c.op==="runtime.tools.archive")).toBe(false);
  await pointerClick(io,"Archive",2);await pointerClick(io,"Confirm archive",2);
  expect(calls.filter(c=>c.op==="runtime.tools.archive")).toEqual([{op:"runtime.tools.archive",args:{project:"demo",name:"two"}}]);
 }finally{io.close();}
});

test("hover changes only the hit action text's foreground", async () => {
  const selected: string[] = [];
  const io = mount(width => <>
    <PageHeader width={width} items={[{id:"a",label:"First"}, {id:"b",label:"Second"}]} selected={0}
      onSelect={index => selected.push(`tab-${index}`)}/>
    <SelectionRow selected={false} gap={2} onSelect={() => selected.push("entry")}>
      <Text>Enabled row</Text><Text dimColor>Adjacent detail</Text>
    </SelectionRow>
    <Box onClick={() => selected.push("composite")}>
      <Text><Text color="#a8a8a8">Tool name</Text><Text color="#f85149" bold> (failed)</Text></Text>
    </Box>
    <SelectionRow selected={false} disabled onSelect={() => selected.push("disabled")}><Text>Disabled row</Text></SelectionRow>
    <Box clickMode="text" onClick={() => selected.push("read")}><Text>Reading text</Text></Box>
  </>, 40, 8);
  try {
    const row = io.locate("Enabled row"), adjacent = io.locate("Adjacent detail"), tab = io.locate("Second");
    const selectedTab = io.locate("First"), selectedStyles = io.styles(selectedTab);
    const disabled = io.locate("Disabled row"), reading = io.locate("Reading text");
    const baseline = [row, tab, disabled, reading].map(at => io.styles(at));
    const otherStyles = (codes: string[]) => codes.filter(code => !code.startsWith("\x1b[38;"));
    const adjacentStyles = io.styles(adjacent);
    const tool = io.locate("Tool name"), note = io.locate("(failed)");
    const toolStyles = io.styles(tool), noteStyles = io.styles(note);
    await io.send(mouse(selectedTab));
    expect(io.styles(selectedTab)).not.toEqual(selectedStyles);
    expect(otherStyles(io.styles(selectedTab))).toEqual(otherStyles(selectedStyles));
    await io.send(mouse(tab));
    expect(io.styles(tab)).not.toEqual(baseline[1]);
    expect(otherStyles(io.styles(tab))).toEqual(otherStyles(baseline[1]!));
    expect(io.styles(row)).toEqual(baseline[0]!);
    expect(selected).toEqual([]);
    await io.send(mouse(tab, 0) + mouse(tab, 0, "m"));
    await io.send(mouse(row));
    expect(io.styles(row)).not.toEqual(baseline[0]);
    expect(otherStyles(io.styles(row))).toEqual(otherStyles(baseline[0]!));
    expect(io.styles(adjacent)).toEqual(adjacentStyles);
    expect(io.styles(tab)).toEqual(baseline[1]!);
    await io.send(mouse(row, 0) + mouse(row, 0, "m"));
    await io.send(mouse(tool));
    expect(io.styles(tool)).not.toEqual(toolStyles);
    expect(io.styles(note)).not.toEqual(noteStyles);
    expect(otherStyles(io.styles(tool))).toEqual(otherStyles(toolStyles));
    expect(otherStyles(io.styles(note))).toEqual(otherStyles(noteStyles));
    await io.send(mouse(disabled) + mouse(disabled, 0) + mouse(disabled, 0, "m"));
    expect(io.styles(disabled)).toEqual(baseline[2]!);
    expect(io.styles(tool)).toEqual(toolStyles);
    expect(io.styles(note)).toEqual(noteStyles);
    await io.send(mouse(reading));
    expect(io.styles(reading)).toEqual(baseline[3]!);
    expect(selected).toEqual(["tab-1", "entry"]);
    await io.send(mouse({x: 35, y: row.y}));
    expect(io.styles(row)).toEqual(baseline[0]!);
    await io.send(mouse(row));
    await io.send("\x1b[O");
    expect(io.styles(row)).toEqual(baseline[0]!);
  } finally { io.close(); }
});

test("pointer selection moves the existing tab, row, suggestion and action highlight", async () => {
  function Fixture({width}: {width: number}) {
    const [tab, setTab] = React.useState(0);
    const [row, setRow] = React.useState(0);
    const [suggestion, setSuggestion] = React.useState(0);
    const [action, setAction] = React.useState(0);
    return <>
      <PageHeader width={width} items={[{id:"a",label:"First"}, {id:"b",label:"Second"}]}
        selected={tab} onSelect={setTab}/>
      {["Alpha entry", "Beta entry"].map((label, index) =>
        <SelectionRow key={label} selected={row === index} onSelect={() => setRow(index)}>
          <SelectionText>{label}</SelectionText>
        </SelectionRow>)}
      <SuggestionRow label="/open" description="Open command" selected={suggestion === 0} onSelect={() => setSuggestion(0)}/>
      <SuggestionRow label="/rename" description="Rename command" selected={suggestion === 1} onSelect={() => setSuggestion(1)}/>
      <PageActions items={[{id:0,enabled:true,label:{en:"Details",zh:"详情"}},
        {id:1,enabled:true,label:{en:"Apply",zh:"应用"}}]} selected={action} focused onSelect={setAction}/>
      <Text>Unrelated text</Text>
    </>;
  }
  const io = mount(width => <Fixture width={width}/>, 48, 8);
  const fillAt = (at: {x: number; y: number}) => io.styles(at).find(code => code.startsWith("\x1b[48;"));
  const bg = (label: string) => fillAt(io.locate(label));
  const rowTail = (label: string) => ({x: 45, y: io.locate(label).y});
  const click = (at: {x: number; y: number}) => io.send(mouse(at, 0) + mouse(at, 0, "m"));
  try {
    const rowFill = fillAt(rowTail("Alpha entry"));
    expect(rowFill).toBeDefined();
    const choices = [["First", "Second"], ["Alpha entry", "Beta entry"], ["/open", "/rename"], ["Details", "Apply"]] as const;
    for (const [previous, next] of choices) {
      const selectionFill = bg(previous);
      const nextPosition = io.locate(next);
      expect(selectionFill).toBeDefined();
      await io.send(mouse(nextPosition));
      expect(bg(previous)).toBe(selectionFill);
      expect(bg(next)).toBeUndefined();
      await click(nextPosition);
      expect(bg(previous)).toBeUndefined();
      expect(bg(next)).toBe(selectionFill);
      await io.send(mouse(io.locate("Unrelated text")));
      expect(bg(next)).toBe(selectionFill);
    }
    expect(fillAt(rowTail("Alpha entry"))).toBeUndefined();
    expect(fillAt(rowTail("Beta entry"))).toBe(rowFill);
    expect(bg("Rename command")).toBeUndefined();
  } finally { io.close(); }
});

test("compact enum candidates stay free of underline during editing and pointer hover", async () => {
  const step: number[] = [];
  const io = mount(() => <EnumValue value="reasoning" compact editing onFocus={() => {}} onStep={delta => step.push(delta)}/>, 30, 5);
  try {
    const value = io.locate("reasoning"), right = io.locate(">");
    const baseline = io.styles(value);
    expect(baseline).not.toContain("\x1b[4m");
    await io.send(mouse(value));
    expect(io.styles(value)).not.toEqual(baseline);
    expect(io.styles(value)).not.toContain("\x1b[4m");
    await io.send(mouse(right, 0) + mouse(right, 0, "m"));
    expect(step).toEqual([1]);
  } finally { io.close(); }
});

test("cache hover overlays one frameless row and keeps zero distinct from a missing sample", async () => {
  const io = mount(width => <LanguageContext.Provider value="en">
    <Box flexGrow={1}/>
    <Text>Retained upper row</Text>
    <Text>Retained lower row</Text>
    <ContextStatus width={width} contextPct="18%" cachePct={width > 30 ? 0 : null}/>
  </LanguageContext.Provider>, 40, 8);
  try {
    const dot = io.locate("●"), status = io.line(dot.y), upper = io.line(dot.y - 2);
    await io.send(mouse(dot));
    await wait(500);
    expect(io.line(dot.y - 1)).toContain("Cache hit rate 0%");
    expect(io.line(dot.y - 1)).not.toMatch(/[│┌┐└┘]/u);
    expect(io.line(dot.y - 2)).toBe(upper);
    expect(io.line(dot.y)).toBe(status);
    await io.resize(27, 8);
    expect(io.line(dot.y - 1)).toContain("Cache hit rate unavailable");
    await io.send(mouse({x: dot.x + 2, y: dot.y}));
    await wait(1010);
    expect(io.line(dot.y - 1)).toContain("Retained lower row");
  } finally { io.close(); }
});

for(const presentation of ["content","inline"] as const)for(const language of ["en","zh"] as const)
test(`choice ${presentation} has no position counter through filtering, selection and resize (${language})`,async()=>{
 const selections:string[]=[];
 function Fixture(){
  const input=useTextInput(),[selected,setSelected]=React.useState<string[]>([]);
  return <LanguageContext.Provider value={language}><SearchableChoiceScene title="Models" presentation={presentation}
   items={Array.from({length:14},(_,i)=>({id:`model-${i}`,title:`model-${i}`,disabled:i===1}))}
   selectedIds={selected} input={input} onFooter={()=>{}} onSelect={id=>{selections.push(id);setSelected([id]);}} onCancel={()=>{}}/>
   <Text>Configured models: 14</Text></LanguageContext.Provider>;
 }
 const io=mount(()=> <Fixture/>,64,20);
 try{
  await wait();expect(io.text()).not.toMatch(/\b\d+\/\d+\b/u);
  const disabled = io.locate("model-1"), candidate = io.locate("model-2");
  await io.send(mouse(disabled, 0) + mouse(disabled, 0, "m"));
  expect(io.styles(disabled)).not.toContain("\x1b[1m");
  await io.send(mouse(candidate, 0) + mouse(candidate, 0, "m"));
  expect(io.styles(candidate)).toContain("\x1b[1m");
  expect(selections).toEqual([]);
  await io.send("\r");expect(selections).toEqual(["model-2"]);
  await io.send("\x1b[B".repeat(40));await io.send("\r");expect(selections).toEqual(["model-2", "model-13"]);
  await io.resize(32,12);expect(io.locate("model-13")).toBeDefined();expect(io.text()).not.toMatch(/\b\d+\/\d+\b/u);
  await io.send("\x1b[A".repeat(40));await io.send("\x1b[B");await io.send("\r");expect(selections.at(-1)).toBe("model-2");
  await io.send("model-13");expect(io.locate("model-13")).toBeDefined();expect(io.text()).not.toContain("1/1");
  await io.send("no-match");expect(io.locate(language==="zh"?"无匹配项":"No matches")).toBeDefined();expect(io.text()).not.toContain("0/0");
  expect(io.locate("Configured models: 14")).toBeDefined();
 }finally{io.close();}
});

for(const size of [0,1])test(`choice list with ${size} items omits position counts and remains escapable`,async()=>{
 let cancelled=0;
 function Fixture(){const input=useTextInput();return <SearchableChoiceScene title="Models" input={input}
  items={size?[{id:"one",title:"one"}]:[]} onFooter={()=>{}} onSelect={()=>{}} onCancel={()=>cancelled++}/>;}
 const io=mount(()=> <Fixture/>,40,12);
 try{await wait();expect(io.text()).not.toMatch(/\b\d+\/\d+\b/u);await io.send("\x1b");expect(cancelled).toBe(1);}finally{io.close();}
});

test("a slash command uses only the displayed project revision, and stale changes get a useful receipt",async()=>{
 const {rememberLegacyRows,formalDelete}=await import("../backend/tools.js");
 const calls:any[]=[];
 const client:any={async callTool(name:string,args:any){calls.push([name,args]);return {index:3,updated:false,stale:true};}};
 const ctx:any={client,scene:"workspace",activeProject:"sample",language:"zh"};
 rememberLegacyRows(client,"sample","formal",[{index:3,revision:"selected"}]);
 const outcome=await executeCommand("/runtime formal edit 3 words",ctx);
 expect(calls.at(-1)[1].expected_revision).toBe("selected");
 expect(outcome.resultText).toContain("未做更改");
 expect(outcome.resultText).toContain("/runtime formal");
 expect(outcome.resultText).not.toContain("selected");
 rememberLegacyRows(client,"sample","formal",[{index:3,revision:"other"}]);
 await formalDelete(client,"sample",3,"selected");
 expect(calls.at(-1)[1].expected_revision).toBe("selected");
 await formalDelete(client,"different",3);
 expect(calls.at(-1)[1].expected_revision).toBe("");
 await formalDelete(client,"sample",3,"");
 expect(calls.at(-1)[1].expected_revision).toBe("");
});

test("invalid formal and trial targets cannot report success or silently coerce an index",async()=>{
 const calls:any[]=[];let result:unknown;
 const ctx:any={client:{async callTool(name:string,args:any){calls.push([name,args]);return result;}},
    scene:"workspace",activeProject:"fiction",language:"zh"};
 for(const [cmd,flag,action] of [["formal edit 3 new","updated"],["formal delete 3","deleted"],["formal dissolve 3","dissolved"],["trial triage 3 accept","triaged","accept"]]){
  result={index:3,action,[flag!]:false};
  expect((await executeCommand("/runtime "+cmd,ctx)).resultText).toContain("未完成");
  result={index:4,action,[flag!]:true};
  expect((await executeCommand("/runtime "+cmd,ctx)).resultText).toContain("未确认");
  result={index:3,action,[flag!]:true};
  expect((await executeCommand("/runtime "+cmd,ctx)).resultText).toContain("已");
 }
 expect(calls).toHaveLength(12);
 await executeCommand("/runtime formal delete 3oops",ctx);
 await executeCommand("/runtime trial triage -1 discard",ctx);
 await executeCommand("/runtime formal dissolve 3.1",ctx);
 expect(calls).toHaveLength(12);
});

for(const kind of ["trial","formal"] as const)test(`legacy ${kind} identifies the selected record, keeps confirmation and uses the actual receipt`,async()=>{
 const writes:any[]=[];
 const client:any={async callTool(op:string,args:any){
   if(op.endsWith(".list"))return [3,7].map(index=>({index,revision:"private-revision-"+index,prefix:"BOOK",number:index,hash:"deadbeef00",triage:"pending",message:(kind==="formal"?`[BOOK-${index}] `:"")+"Shelf "+index,author:"Author"}));
   writes.push([op,args]);return {index:args.index,action:args.action,deleted:false,triaged:false};
 }};
 const Panel=kind==="trial"?TrialPanel:FormalPanel;
 const io=mount(()=> <LanguageContext.Provider value="zh"><Panel client={client} project="fixture" cols={95} onDismiss={()=>{}}/></LanguageContext.Provider>,95,20);
 const click=(label:string)=>{const at=io.locate(label);return io.send(mouse(at,0)+mouse(at,0,"m"));};
 try{
   await wait();expect(io.text()).toContain("旧版");expect(io.text()).not.toContain("&lt;");
   if(kind==="formal") expect(io.text().match(/BOOK-7/g)).toHaveLength(1);
   const target=kind==="trial"?"Shelf 7":"BOOK-7",verb=kind==="trial"?"接收":"删除";
   await click(target);expect(writes).toEqual([]);
   await click(target);expect(io.text()).toContain(verb);
   await click(verb);expect(writes).toEqual([]);
   await click(verb);expect(io.text()).toContain("取消");expect(io.text()).toContain("Shelf 7");
   await io.send("\r");expect(writes).toEqual([]);
   await click(verb);await click(verb);
   await click("确认");expect(writes).toEqual([]);
   await click("确认");expect(writes).toHaveLength(1);
   expect(writes[0][1].index).toBe(7);
   expect(writes[0][1].expected_revision).toBe("private-revision-7");
   expect(io.text()).not.toContain("private-revision");
   expect(io.text()).toContain("未完成");
 }finally{io.close();}
});

for(const kind of ["trial","formal"] as const)test('legacy '+kind+' keeps the reviewed object after a row moves',async()=>{
 let refresh=false;
 const writes:any[]=[];
 const client:any={async callTool(op:string,args:any){
   if(op.endsWith(".list"))return (refresh?[2,3]:[1,2,3]).map((n,index)=>({
     index,revision:"private-revision-"+n+"-"+index,prefix:"BOOK",number:n,hash:"abcd12345"+n+"0123456789",
     triage:"pending",message:"Shelf "+n,created_at:"stamp-"+n
   }));
   writes.push(args);refresh=true;
   return {index:args.index,action:args.action,triaged:false,deleted:false,stale:true};
 }};
 const Panel=kind==="trial"?TrialPanel:FormalPanel;
 const io=mount(()=> <LanguageContext.Provider value="zh"><Panel client={client} project="fixture" cols={95} onDismiss={()=>{}}/></LanguageContext.Provider>,95,20);
 try{
   await wait();
   for(const key of ["\x1b[B","\r","\r","\x1b[D","\r"])await io.send(key);
   expect(writes).toHaveLength(1);
   expect(writes[0].expected_revision).toBe("private-revision-2-1");
   const receipt=io.text().split("\n").find(row=>row.includes("未做更改"));
   expect(receipt).toContain(kind==="formal"?"[BOOK-2]":"abcd123452");
   expect(receipt).not.toContain("#1");
   expect(io.text()).not.toContain("private-revision");
   await io.send("\r");
   expect(io.text()).toContain("Shelf 2");
   expect(io.text()).not.toContain("Shelf 3");
   expect(writes).toHaveLength(1);
 }finally{io.close();}
});

test("legacy trial refusal is localized only when a valid receipt names the cause",async()=>{
 const {legacyReceipt}=await import("../ui/legacyChanges.js");
 const raw={index:1,action:"promote",triaged:false,failure_code:"GIT_REPOSITORY_EXTENSION_UNSUPPORTED"};
 const rejection=legacyReceipt("promote",1,raw);
 expect(rejection.tone).toBe("error");
 expect(rejection.message.zh).toContain("Git 配置");
 expect(rejection.message.en).toContain("Git configuration");
 expect(rejection.message.en).not.toContain(raw.failure_code);
 expect(legacyReceipt("promote",0,raw).tone).toBe("warning");
 expect(legacyReceipt("promote",1,{...raw,failure_code:"other"}).message.zh).not.toContain("Git 配置");
 expect(legacyReceipt("promote",1,{...raw,triaged:true}).tone).toBe("warning");
});

test("menu and direct contract show the same document, scroll, and return via the runtime header",async()=>{
 for(const direct of [false,true]){
  let project="empty",closed=0,release: (data:any)=>void=()=>{};
  const calls:string[]=[];
  const client:any={async callTool(op:string,args:any){
    if(op!=="contract.show")return {};
    calls.push(args.project);
    if(args.project==="empty")return {contract:null};
    if(args.project==="missing")throw Object.assign(new Error("bad contract"),{code:"CONTRACT_STATE_UNAVAILABLE"});
    if(args.project==="late")return new Promise(resolve=>{release=resolve;});
    return {tech_stack:["STACK-"+args.project],decided_features:[{name:"",location:"book.ts"}],
      architecture_constraints:Array.from({length:30},(_,i)=>"BOUND-"+i)};
  }};
  function Fixture({name}:{name:string}){
    const input=useTextInput("");
    return <RuntimeMenu client={client} project={name} processes={{}} cols={98} rows={18}
      entry={direct?{tab:"contract"}:undefined} cmdInput={input} onFooter={()=>{}} onDismiss={()=>closed++}/>;
  }
  const io=mount(()=> <LanguageContext.Provider value="zh"><Fixture name={project}/></LanguageContext.Provider>,98,18);
  try{
    await wait();
    if(!direct){await io.send("\x1b[C");await io.send("\r");}
    expect(io.text()).toContain("尚未建立项目契约");
    expect(io.text()).not.toContain("旧经验");
    expect(io.text()).not.toContain("近期事件");
    project="missing";await io.resize(97,18);
    expect(io.text()).toContain("无法读取项目契约");expect(io.text()).not.toContain("尚未建立");
    project="late";await io.resize(99,18);
    project="books";await io.resize(98,18);
    release({tech_stack:["PREVIOUS"]});await wait();
    expect(io.text()).toContain("STACK-books");expect(io.text()).toContain("book.ts");
    expect(io.text()).not.toContain("PREVIOUS");expect(io.text()).not.toContain("BOUND-29");
    for(let i=0;i<4;i++)await io.send("\x1b[6~");
    expect(io.text()).toContain("BOUND-29");
    expect(io.text()).toContain("books");
    expect(io.text()).not.toContain("yaml)");
    expect(io.text().split("\n").filter(line=>line.includes("BOUND-")).every(line=>/^BOUND-\d+$/.test(line.trim()))).toBe(true);
    await io.send("\x1b");expect(closed).toBe(0);
    await io.send("\x1b");expect(closed).toBe(1);
    expect(calls).toEqual(["empty","missing","late","books"]);
  }finally{io.close();}
 }
});

test("legacy read failures stay in Experience, recent events use project history even after many tool calls",async()=>{
 const calls:any[]=[];
 const client:any={async callTool(op:string,args:any){
   calls.push([op,args]);
   if(op==="lesson.list")throw Error("fixture-read-failure");
   if(op==="history.list")return [{timestamp:"2026-12-16T13:01:01",operation:"scan",status:"success"}];
   return {};
 }};
 const tool={process_id:"daffaeeb-551f-4013-9281-5299c34b659e",role:"",tool_name:"read_file",allowed:true,timestamp:"2026-12-16T13:03:00"} as any;
 const legacy=mount(()=> <LanguageContext.Provider value="zh"><LessonsPanel client={client} project="fixture" cols={98} onDismiss={()=>{}}/></LanguageContext.Provider>,98,18);
 try{await wait();expect(legacy.text()).toContain("fixture-read-failure");}finally{legacy.close();}
 const io=mount(()=> <LanguageContext.Provider value="zh"><GovernancePanel client={client} project="fixture"
   initialTab={4} toolEvents={Array(15).fill(tool)} cols={98} onDismiss={()=>{}}/></LanguageContext.Provider>,98,25);
 try{
   await wait();expect(io.text()).toContain("近期事件");expect(io.text()).toContain("扫描");expect(io.text()).toContain("read_file");
   expect(io.text()).not.toContain("daffaeeb");expect(io.text()).not.toContain("BLOCKED");
   expect(calls.filter(([op])=>op.startsWith("governance.")||op==="history.list")).toEqual([["history.list",{project:"fixture",limit:20}]]);
 }finally{io.close();}
});

test("missing project history never reads as empty events or an empty experience library",async()=>{
 for (const fail of [false, true]) {
  const client:any={async callTool(op:string){
    if (op!=="history.list") throw Error(op);
    if (fail) throw Error("private transport diagnostic");
    return {unexpected:"private transport diagnostic"};
  }};
  const io=mount(()=> <LanguageContext.Provider value="zh"><GovernancePanel client={client} project="fixture"
      initialTab={4} cols={98} onDismiss={()=>{}}/></LanguageContext.Provider>,98,18);
  try {
   await wait();
   expect(io.text()).toContain("无法读取项目历史");
   expect(io.text()).not.toContain("暂无近期事件");
   expect(io.text()).not.toContain("private transport diagnostic");
   expect(io.text()).not.toContain("暂无经验");
  } finally {io.close();}
 }
});

test("legacy instances expose their real rule even without the optional file location",async()=>{
 const io=mount(()=><LessonsTab width={92} lessons={{instances:[{rule:"Preserve the order",trigger:"books.ts"}],
    abstract:[{id:"internal-lesson-key",description:"Preserve authorship"}]}}/>,98,18);
 try{
   await wait();expect(io.text()).toContain("books.ts · Preserve the order");
   expect(io.text()).toContain("Preserve authorship");expect(io.text()).not.toContain("internal-lesson-key");
 }finally{io.close();}
});

test("worker list selects in place before opening a specific process, and hides fallback IDs",async()=>{
 const ids=["daffaeeb-551f-4013-9281-5299c34b659e","second","third","fourth"];
 const workers=ids.map((id,i)=>({process_id:id,display_name:i?["","Imports","Report","Export"][i]:id,
   actor_kind:"worker",status:"running",created_at:String(i)})) as any;
 const opened:string[]=[],selected:number[]=[];
 function Footer(){
   const [i,set]=React.useState(0);
   return <LanguageContext.Provider value="zh"><RunningBStrip runningB={workers} width={25} selIdx={i} focused
     onBrowse={index=>{selected.push(index);set(index);}} onOpen={id=>opened.push(id)}/></LanguageContext.Provider>;
 }
 const io=mount(()=> <Footer/>,32,4);
 try{
   await wait();expect(io.text()).toContain("子进程");expect(io.text()).not.toContain("daffaeeb");
   const at=io.locate("Imports"),click=()=>io.send(mouse(at,0)+mouse(at,0,"m"));
   await click();expect(selected).toEqual([1]);expect(opened).toEqual([]);expect(io.locate("Imports")).toEqual(at);
   await click();expect(opened).toEqual(["second"]);
 }finally{io.close();}
});

test("mechanisms double-click opens the selected process and stops at action confirmation",async()=>{
 const writes:any[]=[];
 const process=(id:string)=>({process_id:id,display_name:id==="a"?"First":"Second",created_at:"2026-11-01",active_task_id:"t-"+id,status:"running"});
 const client:any={async callTool(_op:string,args:any){
   if(args.action)writes.push(args);
   return {state:{revision:2,task_id:"t-"+args.process_id,phase:"ready"},contract:{goal:"Inspect "+args.process_id}};
 }};
 const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client} project="fixture"
   processes={{a:process("a"),b:process("b")} as any} onDismiss={()=>{}}/></LanguageContext.Provider>,90,24);
 const click=(label:string)=>{const at=io.locate(label);return io.send(mouse(at,0)+mouse(at,0,"m"));};
 try{
   await wait();await click("Second");expect(io.text()).not.toContain("Inspect");
   await click("Second");expect(io.text()).toContain("Inspect b");
   await click("Detach");expect(io.text()).not.toContain("Accepted obligations");
   await click("Detach");expect(io.text()).toContain("Accepted obligations");expect(writes).toEqual([]);
   await click("Cancel");expect(writes).toEqual([]);
   await click("Cancel");expect(io.text()).not.toContain("Accepted obligations");
   await click("Detach");await click("Detach");
   await click("Confirm");expect(writes).toEqual([]);
   await click("Confirm");expect(writes).toHaveLength(1);
   expect(writes[0]).toMatchObject({process_id:"b",task_id:"t-b",action:"detach",expected_revision:2});
 }finally{io.close();}
});

for(const language of ["en","zh"] as const)test(`blocked extension reconciliation uses exact instance CAS and keeps failed evidence visible (${language})`,async()=>{
 const extension:any={id:"recoverable",phase:"blocked",epoch:1,revision:7,definition_revision:2,version_policy:"pinned",
   error:{code:"MECHANISM_INTERRUPTED_INVOCATION",effect_state:"unknown"}};
 const process:any={process_id:"root",active_task_id:"actual-task",created_at:"2026-10-31",actor_kind:"supervisor",status:"awaiting_user",harness_mechanisms:[extension]};
 let writes=0;
 const client:any={async callTool(operation:string,args:any){
   expect(operation).toBe("runtime.mechanism");
   if(args.action==="reconcile"){
     writes++;expect(args).toMatchObject({project:"fixture",process_id:"root",task_id:"actual-task",instance_id:"recoverable",expected_revision:7});
     return {reconciled:false,reason:"canonical_evidence_missing",instance:extension};
   }
   return {state:{revision:0},extensions:[extension]};
 }};
 const io=mount(()=> <LanguageContext.Provider value={language}><TaskMechanismsPanel client={client} project="fixture"
   processes={{root:process}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,30);
 try{
   await wait();await io.send("\r");expect(io.locate(language==="zh"?"核对恢复":"Reconcile")).toBeDefined();
   await io.send("\r");expect(writes).toBe(0);
   await io.send("\r");await wait();expect(writes).toBe(1);
   expect(io.locate("canonical_evidence_missing")).toBeDefined();
   expect(io.locate(language==="zh"?"受阻":"Blocked")).toBeDefined();
 }finally{io.close();}
});

for(const language of ["en","zh"] as const)test(`mechanism detail preserves rejected, withdrawn and blocked status semantics (${language})`,async()=>{
 const process:any={process_id:"root",created_at:"2026-10-30",actor_kind:"supervisor",status:"running",task_maintenance:{revision:1,epoch:1}};
 const response={state:{phase:"ready",revision:1,epoch:1,
  changes:{one:{id:"one",status:"rejected",content:"one"},two:{id:"two",status:"withdrawn",content:"two"}},
  maintenance_items:{three:{id:"three",status:"blocked",source:"component"}},related:{candidates:{four:{id:"four",status:"discarded",work:"four"}}}},
  extensions:[{id:"extension",phase:"pending_activation",epoch:1,revision:2,definition_revision:2,version_policy:"pinned"}]};
 const client:any={async callTool(){return response;}};
 const io=mount(()=> <LanguageContext.Provider value={language}><TaskMechanismsPanel client={client} project="fixture"
  processes={{root:process}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,38);
 try{await wait();await io.send("\r");
  for(const text of language==="zh"?["已拒绝","已撤回","受阻","已丢弃","待生效","固定版本"]:["Rejected","Withdrawn","Blocked","Discarded","Pending activation","Pinned version"])
   expect(io.locate(text)).toBeDefined();
 }finally{io.close();}
});

test("execution rules management submits a lifecycle action for the displayed revision",async()=>{
 const parameters={include_children:true,allow_only:null,rules:[{tool:"shell_script",action:"deny"}]};
 const policy={task_id:"current-task",revision:2,phase:"effective",parameters};
 const process:any={process_id:"root",active_task_id:"current-task",created_at:"2026-11-23",actor_kind:"supervisor",
   status:"awaiting_user",task_execution_policy:policy};
 const writes:any[]=[];
 const client:any={async callTool(_operation:string,args:any){
   if(args.action==="execution_policy_disable") { writes.push(args); return {execution_policy:{...policy,revision:3,
    parameters:{...parameters,status:"disabled"}}}; }
   return {state:{revision:0},execution_policy:policy};
 }};
 const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client} project="fixture"
  processes={{root:process}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,30);
 try{
   await wait();await io.send("\r");
   expect(io.locate("Disable rules")).toBeDefined();
   await io.send("\r");
   expect(writes).toHaveLength(0);
   await io.send("\r");await wait();
   expect(writes).toEqual([{project:"fixture",process_id:"root",task_id:"current-task",action:"execution_policy_disable",
     expected_revision:2}]);
   expect(io.locate("Version 3")).toBeDefined();
   expect(io.locate("Enable rules")).toBeDefined();
 }finally{io.close();}
});

for(const language of ["en","zh"] as const)test(`question materials remain evidence beside a genuine unanswered runtime checkpoint (${language})`,async()=>{
 const decision:any={task_id:"task",process_id:"process",decision_id:"actual-card",kind:"runtime_checkpoint",question:"Predict output",
  why_user_must_decide:"Requested checkpoint",options:[{label:"Hint"},{label:"Skip"},{label:"Exit"}],allow_free_form:true,
  materials:[{reference:"sha256:fixture",summary:"Immutable source material",source:"immutable_discussion",authority_granted:false}]};
 const io=mount(()=> <LanguageContext.Provider value={language}><DecisionPanel decision={decision} selectedIndex={0}
  composing={false} submitting={false}/></LanguageContext.Provider>,90,25);
 try{await wait();expect(io.locate(language==="zh"?"补充材料":"Supplementary material")).toBeDefined();
  expect(io.locate("Immutable source material")).toBeDefined();expect(io.locate("Predict output")).toBeDefined();
  expect(io.styles(io.locate("Hint"))).toContain("\x1b[1m");
 }finally{io.close();}
});

for(const language of ["en","zh"] as const)test(`mechanism review stage follows canonical status updates without manual refresh (${language})`,async()=>{
 let phase="reviewing",calls=0;
 const completion=()=>({return_counters:{stage:2},reviews:[{reviewer_process_id:"reviewer-real-fixture",epoch:1,phase,
  verdict:phase==="complete"?"changes_required":undefined}]});
 const process:any={process_id:"root",created_at:"2026-10-30",actor_kind:"supervisor",status:"running",
  harness_mechanisms:[{id:"extension",phase:"ready",epoch:1,revision:2,completion:completion()}]};
 const client:any={async callTool(){calls++;return {state:{revision:0},extensions:[{...process.harness_mechanisms[0],completion:completion()}]};}};
 const io=mount(()=> <LanguageContext.Provider value={language}><TaskMechanismsPanel client={client} project="fixture"
  processes={{root:process}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,30);
 try{await wait();await io.send("\r");expect(io.locate(language==="zh"?"审阅中":"Reviewing")).toBeDefined();
  expect(io.locate(language==="zh"?"返回执行次数：2":"Returns to execution: 2")).toBeDefined();
  const previous=calls;phase="complete";process.harness_mechanisms[0].completion=completion();await io.resize(100,30);await wait();
  expect(calls).toBeGreaterThan(previous);expect(io.locate(language==="zh"?"需要修改":"Changes required")).toBeDefined();
 }finally{io.close();}
});

for(const language of ["en","zh"] as const)test(`fields retain cell spacing and weight with long labels at narrow widths (${language})`,async()=>{
  const labels=language==="zh"?["特别长的中文设置字段名称","短字段"]:["A particularly long setting name","Short"];
  const io=mount(width=><LanguageContext.Provider value={language}>{labels.map((label,index)=><FormFieldRow key={index}
    label={label} suffix="" selected={index===0} labelWidth={fieldLabelWidth(labels,Math.max(1,width-8),"")} highlight={false}>
    <SelectionText wrap="truncate-end">{index===0?"ON":"OFF"}</SelectionText>
  </FormFieldRow>)}</LanguageContext.Provider>,80,6);
  try{await wait();for(const width of [80,40,18,4]){
    await io.resize(width,6);
    if(width>4){expect(io.locate("ON").x).toBe(io.locate("OFF").x);
      expect(io.styles(io.locate("ON"))).toContain("\x1b[1m");expect(io.styles(io.locate("OFF"))).not.toContain("\x1b[1m");}
    for(let y=0;y<2;y++){expect(displayWidth(io.line(y))).toBeLessThanOrEqual(width);expect(io.line(y)).not.toMatch(/[›▸█]/u);}
  }}finally{io.close();}
});

test("Update uses standard field colors and enum editing through resize",async()=>{
  const calls:string[]=[];let writes=0;
  const preferences={schema_version:1,revision:3,channel:"preview",automatic_check:true,automatic_download:false,automatic_install:false};
  const client:any={async callTool(operation:string){calls.push(operation);if(operation==="update.configure")writes++;
    return {schema_version:6,product_id:"gitgo-terminal",version:"1.0.0-alpha.3",status:"idle",channel:"preview",enabled:false,can_apply:false,latest_version:null,
      automatic_check:true,preferences,automatic_install_available:true,can_check:true,can_download:false,can_request_apply:false,
      can_request_rollback:false,rollback:null,candidate:null,pending_restart:null,apply_strategy:"immediate",blockers:[],
      automatic:{state:"not_checked",last_attempt:null,next_attempt:null,error_code:null}};}};
  const io=mount(width=><LanguageContext.Provider value="zh"><UpdatePanel client={client} cols={width} language="zh" onDismiss={()=>{}}/><Text>Reserved status</Text></LanguageContext.Provider>,64,16);
  try{
    await wait();const label=io.locate("更新渠道"),value=io.locate("预览版");
    expect(io.styles(label)).toContain("\x1b[1m");expect(io.styles(label).some(c=>c.includes("[48;"))).toBe(false);
    expect(io.locate("开启").x).toBe(value.x);
    await io.send("\x1b[B".repeat(500));expect(io.styles(io.locate("刷新本地状态"))).toContain("\x1b[48;2;42;42;42m");
    await io.resize(40,9);expect(io.locate("刷新本地状态").y).toBeLessThan(8);expect(io.locate("Reserved status").y).toBe(8);
    await io.send("\x1b[A".repeat(500));expect(io.styles(io.locate("更新渠道"))).toContain("\x1b[1m");
    await io.resize(64,16);await io.send("\r");const draftValue=io.locate("预览版");
    await wait(550);expect(io.line(draftValue.y)).toContain("更新渠道");
    expect(io.line(draftValue.y)).toMatch(/<.*>/u);expect(writes).toBe(0);
    await io.send("\x1b[C");expect(io.line(draftValue.y)).toContain("正式版");expect(writes).toBe(0);
    await io.send("\x1b");
    const deadline=performance.now()+2000;
    const restored=()=>{const line=io.line(draftValue.y);return line.includes("更新渠道")&&line.includes("预览版");};
    while(!restored()&&performance.now()<deadline)await wait(20);
    expect(io.line(draftValue.y)).toContain("预览版");expect(io.line(draftValue.y)).toContain("更新渠道");
    expect(calls).toEqual(["update.status"]);
    for(let y=0;y<16;y++)expect(io.line(y)).not.toContain("›");
  }finally{io.close();}
});

test("Bin wheel and Page Down can inspect the whole archive without changing the selected target",async()=>{
  const actions:string[]=[];
  const client:any={async callTool(op:string,args:any){
    if(op==="bin.targets")return {projects:Array.from({length:35},(_,i)=>({name:"Archived-"+i})),processes:[]};
    if(op==="deletion.list")return [];
    if(op!=="config.get")actions.push(op);
    return {};
  }};
  function Fixture(){const input=useTextInput();return <LanguageContext.Provider value="zh"><BinWorkspace client={client} cmdInput={input} onFooter={()=>{}} onDismiss={()=>{}}/></LanguageContext.Provider>;}
  const io=mount(()=> <Fixture/>,64,12);
  try{
    await wait();
    const at=io.locate("Archived-0");
    await io.send(mouse(at,65).repeat(3));
    expect(io.text()).not.toContain("Archived-0");
    expect(io.text()).toMatch(/Archived-1\d/);
    await io.send("\x1b[6~".repeat(4));
    await untilRow(io,"Archived-34");
    expect(io.text()).toContain("Archived-34");
    await io.send("\x1b[B");
    await untilRow(io,"Archived-1 ");
    expect(io.styles(io.locate("Archived-1 "))).toContain("\x1b[1m");
    expect(actions).toEqual([]);
  }finally{io.close();}
});

async function untilRow(io:ReturnType<typeof mount>,target:string,selected=false) {
  // Ink drains a long discrete input in batches. At index 32 the last
  // row is already on screen, but its selection has not arrived yet.
  const deadline=performance.now()+1500;
  while(performance.now()<deadline) {
    if(io.text().includes(target) && (!selected || io.styles(io.locate(target)).includes("\x1b[1m"))) return;
    await wait(25);
  }
  throw Error("Timed out waiting for "+(selected?"selected ":"")+target+"\n"+io.text());
}

test("Bin never addresses the adjacent tab by numeric index and the localized preview defaults to cancel",async()=>{
  const actions:string[]=[];
  const client:any={async callTool(op:string,args:any){
    if(op==="bin.targets")return {projects:[{name:"Shelf"}],processes:[]};
    if(op==="deletion.list")return [{plan_id:"secret-plan",state:"scheduled",manifest:{project:"Other",scope:"project"}}];
    if(op!=="config.get")actions.push(op+":"+(args?.project||""));
    if(op==="deletion.preview")return {plan_id:"preview-ref",manifest:{effect:"Remove project runtime/governance and unregister; remove workspace files.",worktrees:[],delay_minutes:10}};
    return {};
  }};
  function Fixture(){const input=useTextInput();return <LanguageContext.Provider value="zh"><BinWorkspace client={client} cmdInput={input} onFooter={()=>{}} onDismiss={()=>{}}/></LanguageContext.Provider>;}
  const io=mount(()=> <Fixture/>,80,16);
  try{
    await wait();await io.send("\x1b[C");expect(io.text()).toContain("Other / 项目   已安排");
    expect(io.text()).not.toContain("secret-plan");
    await io.send("/");await io.send("hard-delete");await io.send("\r");
    expect(actions).toEqual([]);
    await io.send("\x1b[D");await io.send("/");await io.send("hard-delete");await io.send("\r");
    expect(io.text()).toContain("永久删除 Shelf");expect(io.text()).toContain("工作区文件也将删除");
    await io.send("\r");
    expect(actions).toEqual(["deletion.preview:Shelf"]);
  }finally{io.close();}
});

test("Bin keeps its last valid row visible on short screens and navigation never mutates",async()=>{
  const calls:string[]=[];
  const client:any={async callTool(operation:string){calls.push(operation);
    if(operation==="bin.targets")return {projects:Array.from({length:35},(_,i)=>({name:`project-${i}`,project:`project-${i}`})),processes:[]};
    if(operation==="deletion.list")return [];
    return {};
  }};
  function Fixture(){const input=useTextInput();return <LanguageContext.Provider value="zh"><BinWorkspace client={client} cmdInput={input} onFooter={()=>{}} onDismiss={()=>{}}/></LanguageContext.Provider>;}
  const io=mount(()=> <Fixture/>,64,12);
  try{
    await wait();await io.send("\x1b[B".repeat(500));await untilRow(io,"project-34",true);expect(io.styles(io.locate("project-34"))).toContain("\x1b[1m");
    await io.resize(40,8);
    // The mounted box has eight physical rows, numbered 0–7. The viewport may use its last row.
    expect(io.locate("project-34").y).toBeLessThan(8);
    expect(io.styles(io.locate("project-34"))).toContain("\x1b[1m");
    await io.send("\x1b[A".repeat(500));await untilRow(io,"project-0",true);expect(io.styles(io.locate("project-0"))).toContain("\x1b[1m");
    await io.send("\x1b[C");expect(io.locate("暂无删除计划").y).toBeLessThan(8);
    await io.send("\x1b[C");await io.send("\x1b[B".repeat(500));
    expect(io.locate("工作区缺失后归档").y).toBeLessThan(7);
    expect(new Set(calls)).toEqual(new Set(["bin.targets","deletion.list","config.get"]));
  }finally{io.close();}
});

function ruleSnapshot(task: string, phase = "enabled", revision = 2, path = "demo.txt") {
  return {task_id:task, revision, phase:"effective", parameters:{status:phase, include_children:false,
    allow_only:null, rules:[{tool:"read_file",action:"ask",arguments:{path}}]}};
}

function mainWithRules(policy: ReturnType<typeof ruleSnapshot>) {
  return {process_id:"root", active_task_id:policy.task_id, created_at:"2026-10-31",
    actor_kind:"supervisor", status:"running", task_execution_policy:policy} as any;
}

test("a pending mechanism confirmation never shifts from Suspend to Disable rules", async () => {
  const policy=ruleSnapshot("alpha");
  let main=mainWithRules(policy);
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if (args.action) writes.push(args);
    return {state:{revision:1,task_id:"alpha"},execution_policy:policy};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,110,31);
  try {
    await wait(); await io.send("\r");
    expect(io.text()).toContain("Suspend");
    await io.send("\r");
    expect(writes).toEqual([]);
    main={...main,status:"completed"};
    await io.resize(110,31);
    expect(io.text()).not.toContain("Suspend");
    await io.send("\r"); await wait();
    expect(writes).toEqual([]);
  } finally {io.close();}
});

test("an earlier project's late rule result cannot replace a reopened process", async () => {
  const policy=ruleSnapshot("alpha");
  const main=mainWithRules(policy);
  let project="first", finish!:(r:any)=>void;
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if (args.action) {
      writes.push(args);
      return new Promise(resolve=>{finish=resolve;});
    }
    return {state:{revision:0},execution_policy:policy};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project={project} processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,103,35);
  try {
    await wait(); await io.send("\r"); await io.send("\r"); await io.send("\r");
    expect(writes).toHaveLength(1);
    expect(writes[0].project).toBe("first");
    project="second"; await io.resize(103,35);
    finish({execution_policy:ruleSnapshot("alpha","disabled",3)}); await wait();
    if (!io.text().includes("Execution rules")) await io.send("\r");
    expect(io.text()).toContain("Version 2");
    expect(io.text()).not.toContain("Version 3");
    expect(io.text()).toContain("Disable rules");
    expect(writes).toHaveLength(1);
  } finally {io.close();}
});

test("the current task owns its rules even when the previous task had the same revision", async () => {
  let main=mainWithRules(ruleSnapshot("alpha","enabled",2,"first.txt"));
  const seen:string[]=[];
  const client:any={async callTool(){
    seen.push(main.active_task_id);
    return {state:{revision:0},execution_policy:main.task_execution_policy};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,103,35);
  try {
    await wait(); await io.send("\r");
    expect(io.text()).toContain("first.txt");
    main=mainWithRules(ruleSnapshot("beta","enabled",2,"second.txt"));
    await io.resize(103,35);
    if (!io.text().includes("Execution rules")) await io.send("\r");
    expect(seen).toEqual(["alpha","beta"]);
    expect(io.text()).not.toContain("first.txt");
    expect(io.text()).toContain("second.txt");
  } finally {io.close();}
});

test("a policy removed from the current detail has no stale list action", async () => {
  const main=mainWithRules(ruleSnapshot("alpha"));
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if(args.action)writes.push(args);
    return {state:{revision:0},execution_policy:null};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,104,30);
  try {
    await wait(); await io.send("\r");
    expect(io.text()).not.toContain("Disable rules");
    await io.send("\r"); await io.send("\r");
    expect(writes).toEqual([]);
  } finally {io.close();}
});

test("mechanism rule detail exposes the distinguishing end of a long target", async () => {
  const marker="唯一目标甲.txt";
  const policy=ruleSnapshot("alpha","enabled",2,"资料/".repeat(28)+marker);
  const main=mainWithRules(policy);
  const client:any={async callTool(){return {state:{revision:0},execution_policy:policy};}};
  const io=mount(()=> <LanguageContext.Provider value="zh"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,53,36);
  try {
    await wait(); await io.send("\r");
    expect(io.text().replace(/\s/gu,"")).toContain(marker);
  } finally {io.close();}
});

test("a missing rule mutation response reloads the authoritative state without retrying the write", async () => {
  let policy=ruleSnapshot("alpha");
  const main=mainWithRules(policy);
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if (args.action) {
      writes.push(args);
      policy=ruleSnapshot("alpha","disabled",3);
      throw new Error("lost rule response");
    }
    return {state:{revision:0},execution_policy:policy};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,108,36);
  try {
    await wait(); await io.send("\r"); await io.send("\r"); await io.send("\r");
    await wait();
    expect(writes).toHaveLength(1);
    expect(io.text()).toContain("lost rule response");
    expect(io.text()).toContain("Version 3");
    expect(io.text()).toContain("Enable rules");
    expect(io.text()).not.toContain("Disable rules");
  } finally {io.close();}
});

test("rules from a different owner never offer a change on this task", async () => {
  const main=mainWithRules(ruleSnapshot("alpha"));
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if (args.action) writes.push(args);
    return {state:{revision:0},execution_policy:ruleSnapshot("other","enabled",2,"other.txt")};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,32);
  try {
    await wait(); await io.send("\r");
    expect(io.text()).not.toContain("other.txt");
    expect(io.text()).not.toContain("Disable rules");
    await io.send("\r"); await io.send("\r");
    expect(writes).toHaveLength(0);
  } finally {io.close();}
});

// The list may still describe task A when status by process ID resolves to B.
for (const [field, conflict] of [
  ["task", {task_id:"replacement"}],
  ["process", {process_id:"another-root"}],
  ["project", {project:"another-project"}],
  ["maintenance", {state:{revision:1,task_id:"replacement"}}],
] as const) test(`mechanism status cannot switch ${field} between selection and confirmation`, async () => {
  const main=mainWithRules(ruleSnapshot("alpha"));
  const calls:any[]=[];
  let sameOwner=false;
  const client:any={async callTool(_:string,args:any){
    if (args.action) calls.push(args);
    const entry={project:"fixture",process_id:"root",task_id:"alpha",state:{revision:1,task_id:"alpha"},
      contract:{goal:sameOwner?"right target":"wrong target"},execution_policy:null};
    return sameOwner ? entry : {...entry, ...conflict};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,32);
  try {
    await wait(); await io.send("\r"); await io.send("\r"); await io.send("\r");
    expect(calls).toHaveLength(0);
    expect(io.text()).not.toContain("wrong target");
    expect(io.text()).toContain("Press R to refresh");
    sameOwner=true;
    await io.send("r"); await wait();
    expect(io.text()).toContain("right target");
    expect(io.text()).toContain("Suspend");
    expect(calls).toHaveLength(0);
  } finally {io.close();}
});

test("inherited policy remains visible to a child without lifecycle controls", async () => {
  const policy=ruleSnapshot("alpha","enabled",1,"inherited.txt");
  policy.parameters.include_children=true;
  const child={...mainWithRules(policy),process_id:"child",parent_id:"root",active_task_id:"beta"};
  const writes:any[]=[];
  const client:any={async callTool(_:string,args:any){
    if (args.action) writes.push(args);
    return {project:"fixture",process_id:"child",task_id:"beta",state:{},execution_policy:policy};
  }};
  const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
    project="fixture" processes={{child}} onDismiss={()=>{}}/></LanguageContext.Provider>,100,32);
  try {
    await wait(); await io.send("\r");
    expect(io.text()).toContain("inherited.txt");
    expect(io.text()).not.toContain("Disable rules");
    await io.send("\r"); await io.send("\r");
    expect(writes).toHaveLength(0);
  } finally {io.close();}
});

for (const mismatch of ["missing", "owner", "revision", "action"]) test(
  `an unverified policy write triggers one status read and no resubmission (${mismatch})`, async () => {
    const main=mainWithRules(ruleSnapshot("alpha"));
    let reads=0, writes=0;
    const client:any={async callTool(_:string,args:any){
      if (args.action) {
        writes++;
        const reply=ruleSnapshot(mismatch==="owner"?"other":"alpha",mismatch==="action"?"deleted":"disabled",
          mismatch==="revision"?2:3,"unverified.txt");
        return mismatch==="missing"?{}:{execution_policy:reply};
      }
      reads++;
      return {project:"fixture",process_id:"root",task_id:"alpha",state:{},
        execution_policy:writes?ruleSnapshot("alpha","disabled",3,"confirmed.txt"):main.task_execution_policy};
    }};
    const io=mount(()=> <LanguageContext.Provider value="en"><TaskMechanismsPanel client={client}
      project="fixture" processes={{root:main}} onDismiss={()=>{}}/></LanguageContext.Provider>,112,35);
    try {
      await wait(); await io.send("\r"); await io.send("\r"); await io.send("\r"); await wait();
      expect(writes).toBe(1);
      expect(reads).toBe(2);
      expect(io.text()).toContain("confirmed.txt");
      expect(io.text()).not.toContain("unverified.txt");
      expect(io.text()).toContain("Enable rules");
      expect(io.text()).toContain("could not be verified");
    } finally {io.close();}
  });

test("an idle permission card expires without polling and a replacement keeps its own deadline", async () => {
  const decision:any={task_id:"task",process_id:"process",decision_id:"request-a",kind:"permission",
    display_template:"permission",question:"Read?",why_user_must_decide:"Confirm access",allow_free_form:false,
    permission_request:{purpose:"read notes",tool_name:"read_file",resource:"notes.txt",effect:"read",
      expires_at:new Date(Date.now()+900).toISOString()},
    options:[{label:"allow",action:"allow_once"},{label:"deny",action:"deny"}]};
  let current=decision;
  const io=mount(()=> <LanguageContext.Provider value="en"><DecisionPanel decision={current} selectedIndex={0}
    composing={false} submitting={false}/></LanguageContext.Provider>,110,30);
  try {
    await wait();
    expect(io.text()).toContain("Allow once");
    await wait(Math.max(0,Date.parse(decision.permission_request.expires_at)-Date.now())+180);
    expect(io.text()).toContain("Approval unavailable");
    expect(io.text()).toContain("Deny this request");
    expect(io.text()).not.toContain("Allow once");
    expect(decision.display_context).toBeUndefined();
    current={...decision,decision_id:"request-b",permission_request:{...decision.permission_request,
      expires_at:new Date(Date.now()+30000).toISOString()}};
    await io.resize(111,30);
    expect(io.text()).toContain("Allow once");
    expect(io.text()).not.toContain("Approval unavailable");
  } finally {io.close();}
});

test("debug approval explains the exact breakpoint and keeps the invocation behind details",async()=>{
 const options=[{label:"Allow once",action:"allow_once"},{label:"Deny",action:"deny"}];
 const replies:number[]=[];
 const digest="37".repeat(32);
 const args={operation:"debug_python",path:"meter.py",line:3,step:true,local_names:["subtotal"],expected_sha256:digest};
 let extra=false;
 const io=mount(()=> <DecisionPanel decision={{decision_id:"request",display_template:"permission",kind:"permission",options,
   display_context:{purpose_template:"use_tool",approval_reason:"tool_contract"},
   permission_request:{tool_name:"workbench_compute",effect:"process",resource:"capability://workbench_compute",approval_scope:"exact_invocation",
     purpose:"use workbench_compute to continue the current task",
     arguments_preview:JSON.stringify(extra ? {...args, unknown_mode:true}:args,null,2)}} as any}
   selectedIndex={0} submitting={false} composing={false} controls={{select:()=>{},activate:id=>replies.push(id)}}/>,110,42);
 try{
  await wait();
  for(const label of ["meter.py","line 3","subtotal","Step over","execute code"]) expect(io.text()).toContain(label);
  expect(io.text()).not.toContain("capability://workbench_compute");
  expect(io.text()).not.toContain("expected_sha256");
  await pointerClick(io,"Show technical details");
  expect(io.text()).toContain("expected_sha256");
  expect(io.text()).toContain(digest);
  await pointerClick(io,"Hide technical details");
  expect(replies).toEqual([]);
  extra=true;await io.resize(109,42);
  expect(io.text()).toContain("unknown_mode");
  expect(io.text()).toContain("capability://workbench_compute");
 }finally{io.close();}
});
