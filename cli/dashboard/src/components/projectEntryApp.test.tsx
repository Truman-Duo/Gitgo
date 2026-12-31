import React from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import stripAnsi from "strip-ansi";
import {App} from "./App.js";
import {InputProvider} from "../input/runtime.js";
import type {BackendClient} from "../backend/client.js";

// Full application/input integration; this does not replace real terminal visual review.
test("project list renders three groups and rejects missing entry before mounting chat", async () => {
  const stdin: any = new PassThrough(); stdin.isTTY=true;stdin.setRawMode=()=>stdin;stdin.ref=()=>stdin;stdin.unref=()=>stdin;
  const stdout: any = new PassThrough(); stdout.isTTY=false;stdout.columns=120;stdout.rows=36;
  const stderr: any = new PassThrough();let output="";stdout.on("data",(chunk:Buffer)=>{output+=chunk.toString();});stderr.on("data",()=>{});
  let visibleReady=true; const listeners=new Set<(event:any)=>void>(); const notify=(event:any)=>{for(const listener of listeners)listener(event);};
  const calls: Array<{operation:string;args:any}>=[];
  const client: BackendClient={ready:true,close(){},subscribeEvents(listener){listeners.add(listener);return()=>{listeners.delete(listener);};},async callTool(operation,args={}) {
    calls.push({operation,args});
    if(operation==="project.overview")return {projects:[
      {name:"ready",workspace:"C:/ready",runtime_summary:{state_available:true,daemon_online:false}},
      {name:"gone",workspace:"C:/gone",runtime_summary:{state_available:false,summary_error:"Workspace does not exist"}},
      {name:"busy",workspace:"C:/busy",runtime_summary:{state_available:true,daemon_online:true,active_process_count:1}},
    ].filter(item=>visibleReady||item.name!=="ready")};
    if(operation==="project.enter") {
      if(args.name==="gone")throw new Error("WORKSPACE_NOT_FOUND: Workspace does not exist: C:/gone");
      return {ok:true,name:args.name};
    }
    if(operation==="config.get") return {language:"en",verbose:false,auto_compact:true};
    if(operation==="runtime.status")return {daemon_online:false,processes:{},state_available:true};
    return {};
  }};
  const root=renderSync(<InputProvider><App client={client}/></InputProvider>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const wait=()=>new Promise(r=>setTimeout(r,100));
  const ink=instances.get(stdout) as any;
  function click(name:string) {
    const screen=ink.frontFrame.screen;
    const rows=Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||" ").join(""));
    const row=rows.findIndex(line=>line.trimStart().startsWith(name+" "));
    expect(row).toBeGreaterThanOrEqual(0);
    const col=rows[row]!.indexOf(name);
    stdin.write(`\x1b[<0;${col+1};${row+1}M\x1b[<0;${col+1};${row+1}m`);
  }
  try {
    await wait();
    const frame=stripAnsi(output);
    expect(frame).toContain("Running (1)");
    expect(frame).toContain("Completed / Waiting (1)");
    expect(frame).toContain("Unavailable (1)");
    expect(frame).not.toContain("New (");
    // running -> idle -> unavailable, sharing the same order as Overview.
    stdin.write("\x1b[B");await wait();stdin.write("\x1b[B");await wait();
    stdin.write("\r");await wait();
    expect(calls).toContainEqual({operation:"project.enter",args:{name:"gone"}});
    expect(stripAnsi(output)).toContain("WORKSPACE_NOT_FOUND: Workspace does not exist: C:/gone");
    expect(calls.some(c=>c.operation==="runtime.status"&&c.args.project==="gone")).toBe(false);
    expect(calls.some(c=>c.operation==="runtime.chat")).toBe(false);
    ink.setAltScreenActive(true);ink.onRender();await wait();
    click("ready");await wait();
    click("busy");await wait();
    click("ready");await wait();
    expect(calls.filter(c=>c.operation==="project.enter").map(c=>c.args.name)).toEqual(["gone"]);
    click("ready");await wait();
    expect(calls).toContainEqual({operation:"project.enter",args:{name:"ready"}});
    expect(calls.filter(c=>c.operation==="project.enter"&&c.args.name==="ready")).toHaveLength(1);
    expect(calls.some(c=>c.operation==="runtime.status"&&c.args.project==="ready")).toBe(true);
    visibleReady=false;notify({event:"project_lifecycle_changed",project:"ready",state:"archived"});
    await new Promise(resolve=>setTimeout(resolve,250));
    const queries=calls.filter(c=>c.operation==="runtime.status").length;
    expect(stripAnsi(output)).toContain("left the active list");
    await new Promise(resolve=>setTimeout(resolve,150));
    expect(calls.filter(c=>c.operation==="runtime.status")).toHaveLength(queries);
    expect(stripAnsi(output).slice(-4000)).not.toContain("Runtime status unavailable:");
  } finally {root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}
});

test("read failures do not leak transport diagnostics onto the workspace command line or replay after a panel", async () => {
  const stdin:any=new PassThrough(); stdin.isTTY=true; stdin.setRawMode=()=>stdin; stdin.ref=()=>stdin; stdin.unref=()=>stdin;
  const stdout:any=new PassThrough(); stdout.isTTY=true; stdout.columns=113; stdout.rows=38;
  const stderr:any=new PassThrough(); stdout.on("data",()=>{}); stderr.on("data",()=>{});
  const client:BackendClient={ready:true,close(){},async callTool(op) {
    if(op==="project.overview")return {projects:[{name:"only",workspace:"C:/only",runtime_summary:{state_available:true}}]};
    if(op==="project.enter")return {ok:true,name:"only"};
    if(op==="config.get")return {language:"zh",verbose:false,auto_compact:true};
    if(op==="runtime.advancement")throw new Error("private transport diagnostic");
    if(op==="runtime.status")return {processes:{},state_available:true};
    return {};
  }};
  const root=renderSync(<InputProvider><App client={client}/></InputProvider>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const ink=instances.get(stdout) as any;
  const wait=()=>new Promise(r=>setTimeout(r,120));
  const frame=()=>{
    const screen=ink.frontFrame.screen;
    return Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||"").join("")).join("\n");
  };
  try {
    await wait(); stdin.write("\r"); await wait(); await wait();
    expect(frame()).not.toContain("private transport diagnostic");
    expect(frame()).toContain("暂时无法读取推进方式");
    stdin.write("/"); await wait(); stdin.write("config"); await wait(); stdin.write("\r"); await wait();
    expect(frame()).toContain("模型服务商");
    expect(frame()).not.toContain("暂时无法读取推进方式");
    stdin.write("\x1b"); await wait(); await wait();
    expect(frame()).toContain("对话");
    expect(frame()).not.toContain("暂时无法读取推进方式");
  } finally {root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}
});
