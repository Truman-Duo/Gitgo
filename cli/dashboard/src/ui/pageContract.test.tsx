import React from "react";
import {test,expect} from "bun:test";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {PassThrough} from "node:stream";
import {Box,Text,renderSync,measureElement,type DOMElement} from "@anthropic/ink";
import {copy,definePage,pages,standardKey,moveSelection,reconcileSelection} from "./pageContract.js";
import {LanguageContext} from "./PageFrame.js";
import {InputProvider} from "../input/runtime.js";
import {StatsOverview} from "../components/StatsOverview.js";
import {usePublishForm} from "../hooks/usePublishForm.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {BtwPanel} from "../components/BtwPanel.js";
import {TaskMechanismsPanel} from "../components/TaskMechanismsPanel.js";
import type {BackendClient} from "../backend/client.js";
import {CompactPanel} from "../components/CompactPanel.js";
import type {ProcessInfo} from "../hooks/useLoopData.js";

const settle=()=>new Promise(r=>setTimeout(r,75));
function terminal(children:React.ReactNode){
 const stdin:any=new PassThrough();stdin.isTTY=true;stdin.setRawMode=()=>stdin;stdin.ref=()=>stdin;stdin.unref=()=>stdin;
 const stdout:any=new PassThrough();stdout.isTTY=false;stdout.columns=100;stdout.rows=30;
 const stderr:any=new PassThrough();stderr.on("data",()=>{});let text="";
 stdout.on("data",(b:Buffer)=>{text+=b.toString("utf8");});
 const root=renderSync(<InputProvider>{children}</InputProvider>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 return {stdin,text:()=>text,frame(){
  const screen=(instances.get(stdout) as any).frontFrame.screen;
  return Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||"").join("")).join(String.fromCharCode(10));
 },clear(){text="";},resize(children:React.ReactNode,cols:number,rows:number){stdout.columns=cols;stdout.rows=rows;root.rerender(<InputProvider>{children}</InputProvider>);},async send(value:string){stdin.write(value);await settle();},
  close(){root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}};
}
test("page contract rejects missing translations and impossible header composition",()=>{
 expect(()=>copy({en:"Ready",zh:""},"zh")).toThrow("UI_TRANSLATION_MISSING");
 expect(()=>definePage({...pages.usage,elements:[{kind:"text",rich:false}]})).toThrow("header navigation requires");
 // @ts-expect-error New copy must supply both supported languages.
 const invalid:import("./pageContract.js").Copy={en:"Missing Chinese"};
 expect(invalid.en).toBe("Missing Chinese");
});
test("disabled items cannot be reconciled into focus or reached by navigation",()=>{
 const rows=[{id:0,enabled:true},{id:1,enabled:false},{id:2,enabled:true}];
 expect(moveSelection(rows,0,1)).toBe(2);expect(moveSelection(rows,2,-1)).toBe(0);
 expect(reconcileSelection(rows,1)).toBe(0);
 expect(moveSelection([{id:0,enabled:false}],0,1)).toBeUndefined();
 for(const input of ["r","R","a","k","x"])expect(standardKey(input,{})).toBeUndefined();
 expect(standardKey("",{return:true,paste:true})).toBeUndefined();
});
test("stats arrows select headers first, then content; Chinese uses the same routing",async()=>{
 const opened:string[]=[];
 const client:BackendClient={ready:true,close(){},async callTool(op,args){
  if(op==="runtime.trace"){opened.push(String(args?.project)+"/"+args?.trace_id);return {events:[]};}
  return {summary:{},daily:[],projects:[{project:"one",task_count:1}],
  tasks:[{project:"one",task_id:"t1",created_at:"2026-10-23",duration_ms:1},{project:"two",task_id:"t2",created_at:"2026-10-23",duration_ms:1}]};}};
 const io=terminal(<LanguageContext.Provider value="zh"><StatsOverview client={client} cols={100} onDismiss={()=>{}}/></LanguageContext.Provider>);
 try{
  await settle();await io.send("\x1b[C"); // header selects tasks, not a day.
  expect(io.frame()).toContain("最近任务");expect(opened).toHaveLength(0);
  await io.send("\x1b[B");expect(opened).toHaveLength(0); // Arrows stay on the header.
  await io.send("\r");await io.send("\x1b[B");await io.send("\r");
  expect(opened).toEqual(["two/t2"]);
  await io.send("r");expect(opened).toHaveLength(1);
  expect(io.text()).toContain("用量总览");expect(io.text()).not.toContain("Usage overview");
 }finally{io.close();}
});
test("BTW clears submitted editor, pairs latest question with result and can browse parent",async()=>{
 const calls:any[]=[],browse:number[]=[];
 const client:BackendClient={ready:true,close(){},async callTool(operation,args){
  calls.push({operation,args});return operation==="runtime.btw"?{answer:"**Answer** "+args?.question,sidecar_id:"s",discussion_ref:"source:"+args?.question}:{status:"pending"};
 }};
 const process={process_id:"a",active_task_id:"task-a",task_contract_revision:7,status:"running",parent_id:null,created_at:"2026-10-23",actor_kind:"supervisor"} as ProcessInfo;
 const io=terminal(<Box height={14} flexDirection="column"><BtwPanel client={client} project="p" processId="a"
  question="Initial" answer="" sidecarId="s" processes={{a:process}} cols={100} onDismiss={()=>{}} onApply={()=>{}}
  onBrowseParent={n=>{browse.push(n);return n;}}/></Box>);
 try{
  await settle();await io.send("\r");await settle();
  await io.send("Follow-up question");await io.send("\r");await settle();
  const asks=calls.filter(c=>c.operation==="runtime.btw");expect(asks).toHaveLength(2);
  expect(asks[1].args.question).toBe("Follow-up question");
  await io.send("\t");await io.send("\t");await io.send("\t");await io.send("\x1b[5~");
  expect(browse).toEqual([-10]);
  await io.send("\t");await io.send("\t");await io.send("\t");
  await io.send("\x1b[C");await io.send("\x1b[C");await io.send("\r");
  expect(calls.some(c=>c.operation==="runtime.btw.adopt")).toBe(false);await io.send("\r");
  const applied=calls.find(c=>c.operation==="runtime.btw.adopt");
  expect(applied?.args).toEqual({project:"p",process_id:"a",task_id:"task-a",expected_revision:7,
    sidecar_id:"s",discussion_ref:"source:Follow-up question",mode:"boundary"});
  expect(calls.some(c=>c.operation==="runtime.feedback")).toBe(false);
 }finally{io.close();}
});

test("compaction distinguishes queued requests, confirmed results and unavailable sessions",async()=>{
 const cases=[
  [{status:"queued",applies_at:"next_safe_turn_boundary"}, "next safe turn", "failed"],
  [{status:"completed",changed:false,reason:"not_enough_foldable_history"}, "already compact", "Context compacted"],
  [{status:"completed",changed:true}, "Context compacted", "failed"],
  [new Error("PROCESS_NOT_FOUND:opaque-process"), "No saved conversation", "opaque-process"],
 ] as const;
 for(const [reply,shown,hidden] of cases){
  const client:any={async callTool(){if(reply instanceof Error)throw reply;return reply;}};
  const io=terminal(<Box height={14} flexDirection="column"><CompactPanel client={client} project="p" processId="p"
    result={{status:"starting",attempt:0}} onDismiss={()=>{}}/></Box>);
  try{await settle();expect(io.frame()).toContain(shown);expect(io.frame()).not.toContain(hidden);
   expect(io.frame()).not.toContain("CONTEXT_COMPACTION_FAILED");
  }finally{io.close();}
 }
});

test("task mechanisms keep bounded selection and submit exact confirmed lifecycle revisions",async()=>{
 const calls:any[]=[];
 const state:any={task_id:"task-a",revision:7,epoch:3,phase:"ready",suspended:false,
  definition:{intent:"Keep consumers aligned"},plan:{revision:2,summary:"Update the feature and display",steps:[]},changes:{},related:{candidates:{}}};
 const client:BackendClient={ready:true,close(){},async callTool(operation,args){
  calls.push({operation,args});
  if(args?.action==="suspend"){state.suspended=true;state.revision=8;}
  return {process_id:"a",state:{...state},contract:{goal:"Real current task",revision:3},advancement:{mode:"manual"},consumer_projection:{epoch:3}};
 }};
 const process={process_id:"a",active_task_id:"task-a",status:"running",created_at:"1",parent_id:null,
  task_maintenance:{revision:7,epoch:3}} as ProcessInfo;
 const io=terminal(<Box height={14} flexDirection="column"><TaskMechanismsPanel client={client} project="p"
  processes={{a:process}} onDismiss={()=>{}}/></Box>);
 try{
  await settle();
  for(let n=0;n<12;n++)await io.send("\x1b[B");
  await io.send("\r");expect(io.frame()).toContain("Real current task");
  await io.send("\r");expect(calls.filter(c=>c.args.action==="suspend")).toHaveLength(0);
  await io.send("\r");await settle();
  expect(calls.find(c=>c.args.action==="suspend")?.args).toEqual({project:"p",process_id:"a",action:"suspend",
   task_id:"task-a",expected_revision:7});
  expect(io.frame()).toContain("Suspended");
 }finally{io.close();}
});

test("prefilled drafts append on first entry, then keep the user's own grapheme position",async()=>{
 const initial="草稿 e\u0301👩‍💻";
 let editor:ReturnType<typeof useTextInput>;
 function Probe({scope}:{scope:string}){editor=useTextInput(initial,scope);return <Text>{editor.value}</Text>;}
 const io=terminal(<Probe scope="A"/>);
 try{
  await settle();expect(editor!.cursor).toBe(initial.length);
  editor!.insert("。");await settle();expect(editor!.value).toBe(initial+"。");
  editor!.moveCursor(-1);editor!.moveCursor(-1);await settle();
  io.resize(<Probe scope="B"/>,60,18);await settle();expect(editor!.cursor).toBe(initial.length);
  io.resize(<Probe scope="A"/>,100,30);await settle();editor!.insert("新");await settle();
  expect(editor!.value).toBe("草稿 e\u0301新👩‍💻。");
 }finally{io.close();}
});

test("publish forms restore an explicit offset, including zero, but default to the end",async()=>{
 for(const savedCursor of [undefined,0,2]){
  const value="标题👩‍💻草稿";
  const saved={context:"current",values:{title:value},field:"title",cursor:savedCursor};
  const state={get:<T,>()=>saved as T, set:()=>{},remove:()=>{},error:""};
  let form:ReturnType<typeof usePublishForm>;
  function Probe(){form=usePublishForm(state,"test",{title:""},"current",()=>["title"]);return <Text>{form.input.value}</Text>;}
  const io=terminal(<Probe/>);
  try{
   await settle();expect(form!.input.cursor).toBe(savedCursor??value.length);
   form!.input.insert("!");await settle();
   expect(form!.input.value).toBe(savedCursor===0?"!"+value:savedCursor===2?"标题!👩‍💻草稿":value+"!");
  }finally{io.close();}
 }
});

test("scoped drafts retain cursor and expanded paste through A/B/navigation switches",async()=>{
 let editor:ReturnType<typeof useTextInput>;
 function Probe({scope}:{scope:string}){editor=useTextInput("",scope);return <Text>{editor.value}</Text>;}
 const io=terminal(<Probe scope="A"/>);
 try{
  const paste="line of preserved data\n".repeat(20);
  editor!.insertText(paste,{paste:true});await settle();editor!.moveToStart();await settle();
  io.resize(<Probe scope="B"/>,100,30);await settle();
  expect(editor!.value).toBe("");editor!.insertText("B draft");await settle();
  io.resize(<Probe scope="navigation"/>,100,30);await settle();
  io.resize(<Probe scope="A"/>,100,30);await settle();
  expect(editor!.materialize()).toBe(paste);expect(editor!.cursor).toBe(0);
  io.resize(<Probe scope="B"/>,100,30);await settle();expect(editor!.value).toBe("B draft");
 }finally{io.close();}
});
for(const separator of ["\n","\n\n"])test("BTW starts without a scope gate, scrolls long answers after resize, and has bounded height ("+
 (separator==="\n"?"lines":"paragraphs")+")",async()=>{
 const calls:any[]=[],browse:number[]=[];let drawer:DOMElement|null=null;
 const client:BackendClient={ready:true,close(){},async callTool(operation,args){
  calls.push({operation,args});return {answer:Array.from({length:45},(_,i)=>"row "+i+" long explanation 中文").join(separator),sidecar_id:"s"};
 }};
 const a={process_id:"a",parent_id:null,created_at:"1",actor_kind:"supervisor"} as ProcessInfo;
 const b={...a,process_id:"b",parent_id:"a",session_id:"bs",display_name:"B"} as ProcessInfo;
 const fixture=(width:number,height:number)=><Box width={width} height={height} flexDirection="column">
  <Text>Parent stays visible</Text><Box ref={node=>{drawer=node;}} maxHeight={Math.floor(height/2)} flexDirection="column" flexShrink={0}>
  <BtwPanel client={client} project="p" processId="b" question="Start now" answer="" sidecarId="s" processes={{a,b}}
    cols={width} maxBodyRows={Math.max(2,Math.floor(height/2)-6)} onDismiss={()=>{}} onApply={()=>{}} onBrowseParent={n=>{browse.push(n);return n;}}/>
  </Box></Box>;
 const io=terminal(fixture(100,30));
 try{
  await settle();await settle();expect(calls).toHaveLength(1);
  expect(calls[0].args.process_ids).toEqual(["b","a"]);
  for(const [width,height] of [[44,24],[120,40],[60,28]]){
   io.resize(fixture(width,height),width,height);await settle();await settle();
   expect(measureElement(drawer!).height).toBeLessThanOrEqual(Math.floor(height/2));
   // PageDown advances ten physical rows. Preserve the original six-page
   // limit for 45 lines and account for the 44 real paragraph gaps separately.
   const lastVisibleRow=()=>Math.max(-1,...Array.from(io.frame().matchAll(/row (\d+) long/g),m=>Number(m[1])));
   const pageLimit=separator==="\n"?6:10;
   io.clear();
   for(let n=0;n<pageLimit && lastVisibleRow()<44;n++){
    const previous=lastVisibleRow();
    await io.send("\x1b[6~");
    expect(lastVisibleRow()).toBeGreaterThan(previous);
    if(width===44 && n===5 && separator==="\n\n"){
     expect(io.frame()).toMatch(/row 29[^\n]*\n[ \t]*\n[ \t]*row 30/);
    }
   }
   expect(io.frame()).toContain("row 44");
   await io.send("\x1b[5~");await io.send("\t");await io.send("\t");await io.send("\t");
   await io.send("\x1b[A");expect(browse.at(-1)).toBe(-1);
   await io.send("\t");
  }
 }finally{io.close();}
});
test("heatmap arrows move one grid axis and header owns its divider",async()=>{
 const client:BackendClient={ready:true,close(){},async callTool(){return {summary:{},daily:[],projects:[],tasks:[]};}};
 const io=terminal(<StatsOverview client={client} cols={100} onDismiss={()=>{}}/>);
 try{
  await settle();await io.send("\r");await io.send("\x1b[D");
  io.clear();await io.send("\x1b[C");
  const now=new Date(),today=String(now.getFullYear())+"-"+String(now.getMonth()+1).padStart(2,"0")+"-"+String(now.getDate()).padStart(2,"0");
  const dates=[...io.text().matchAll(/(20[0-9]{2}-[0-9]{2}-[0-9]{2}) · [0-9,]+ tokens/g)];
  expect(dates.at(-1)?.[1]).toBe(today);expect(io.text()).toContain("─");
 }finally{io.close();}
});
