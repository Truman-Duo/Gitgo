import React from "react";
import {test,expect} from "bun:test";
import {renderSync} from "@anthropic/ink";
import {PassThrough} from "node:stream";
import {RunningBStrip} from "./RunningBStrip.js";
import {runningWorkers} from "../daemon/agentLabels.js";
import chalk from "chalk";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {CommandBar} from "./CommandBar.js";
import {useTextInput} from "../hooks/useTextInput.js";
test("footer includes actual running and waiting workers, excludes terminal and main",()=>{
 const process=(id:string,status:string,parent_id:string|null="a")=>({process_id:"worker-"+id,status,parent_id,actor_kind:parent_id?"worker":"supervisor",display_name:id,created_at:id}) as any;
 const workers=runningWorkers({a:process("main","running",null),b:process("active","running"),c:process("queued","waiting"),d:process("done","completed")});
 const stdin:any=new PassThrough();stdin.isTTY=true;stdin.setRawMode=()=>stdin;stdin.ref=()=>stdin;stdin.unref=()=>stdin;
 const stdout:any=new PassThrough();stdout.columns=140;stdout.rows=10;stdout.isTTY=false;
 const stderr:any=new PassThrough();let text="";stdout.on("data",(chunk:Buffer)=>{text+=chunk.toString();});stderr.on("data",()=>{});
 const root=renderSync(<RunningBStrip runningB={workers} selIdx={0} focused={false} width={140}/>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();
 expect(text).toContain("● active");expect(text).toContain("○ queued");expect(text).not.toContain("done");
});


test("narrow worker strip fits on one line and does not contribute bottom status fields",()=>{
 const stdin:any=new PassThrough();stdin.isTTY=true;stdin.setRawMode=()=>stdin;stdin.ref=()=>stdin;stdin.unref=()=>stdin;
 const stdout:any=new PassThrough();stdout.columns=36;stdout.rows=4;stdout.isTTY=false;
 const stderr:any=new PassThrough();let text="";stdout.on("data",(b:Buffer)=>{text+=b.toString();});stderr.on("data",()=>{});
 const worker:any={process_id:"b",display_name:"a very long subprocess name",parent_id:"a",status:"waiting",actor_kind:"worker"};
 const root=renderSync(<RunningBStrip runningB={[worker]} selIdx={0} focused width={20}/>,
  {stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 try{
  expect(text).toContain("○ a very long");expect(text).not.toContain("subprocess name");
  expect(text).not.toContain("/processlist");expect(text).not.toContain("输入对话");
 }finally{root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}
});

test("mode occupies the second slot without a background and keeps worker positions stable",async()=>{
 const previous=chalk.level;chalk.level=3;
 const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
 const stdout:any=new PassThrough();Object.assign(stdout,{columns:90,rows:4,isTTY:false});stdout.on("data",()=>{});
 const stderr:any=new PassThrough();stderr.on("data",()=>{});
 const workers:any[]=[{process_id:"b1",display_name:"B1",parent_id:"a",status:"running",actor_kind:"worker"},
   {process_id:"b2",display_name:"B2",parent_id:"a",status:"awaiting_user",actor_kind:"worker"}];
 function Footer({mode,width}:{mode:"auto"|"manual";width:number}){
  const cmd=useTextInput(),normal=useTextInput();
  return <CommandBar width={width} mode="NORMAL" scene="workspace" advancement={mode} contextPct="0.1%" statusText="Completed"
    cmdInput={cmd} textInput={normal} cmdResult="" suggestions={[]} suggestionIdx={0}
    workerStrip={<RunningBStrip runningB={workers} selIdx={1} focused width={width-2}/>}/>;
 }
 const draw=(mode:"auto"|"manual",width=90)=><Footer mode={mode} width={width}/>;
 const root=renderSync(draw("auto"),{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 const ink:any=instances.get(stdout);
 const inspect=()=>{const screen=ink.frontFrame.screen;
  const lines=Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char??" ").join(""));
  const row=lines.findIndex(line=>line.includes("0.1%"));return {screen,line:lines[row]!,row,workers:lines[0]!};};
 try{
  await new Promise(r=>setTimeout(r,60));const first=inspect();
  expect(first.line).toMatch(/● 0\.1% · AUTO/);expect(first.line).not.toContain("B1");
  const workerX=first.workers.indexOf("B1");
  for(const [mode,fg] of [["auto","253;188;43"],["manual","201;209;217"]] as const){
   root.rerender(draw(mode));await new Promise(r=>setTimeout(r,60));const {screen,line,row,workers}=inspect();
   expect(workers.indexOf("B1")).toBe(workerX);expect(workers).toContain("B2");
   const index=line.indexOf(mode.toUpperCase());expect(index).toBeGreaterThan(0);
   const codes=ink.stylePool.get(cellAt(screen,index,row)!.styleId).map((c:any)=>c.code).join("");
   expect(codes).toContain(`\x1b[38;2;${fg}m`);expect(codes).not.toContain("\x1b[48;");
  }
  root.rerender(draw("manual",36));await new Promise(r=>setTimeout(r,60));
  const narrow=inspect().line;expect(narrow).toContain("MANUAL");expect(inspect().workers).toContain("B2");
  expect(narrow.slice(36).trim()).toBe("");
 }finally{root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();chalk.level=previous;}
});

test("closeout and pending-input states stay in the process list",()=>{
 const process=(id:string,status:string)=>({process_id:id,status,parent_id:"a",actor_kind:"worker",created_at:id}) as any;
 const rows:any={pending:{...process("p","completed"),closeout_state:"pending"},
  failed:{...process("f","failed"),closeout_state:"failed"},
  done:{...process("d","completed"),closeout_state:"finalized"}};
 expect(runningWorkers({...rows,ask:process("ask","awaiting_user")})).toEqual([]);
});
