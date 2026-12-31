import React, {useState} from "react";
import {test,expect} from "bun:test";
import {PassThrough} from "node:stream";
import {Text,renderSync} from "@anthropic/ink";
import stripAnsi from "strip-ansi";
import {useLoopData} from "./useLoopData.js";
import {NativeRequestTimeout, type BackendClient} from "../backend/client.js";
function terminal(){const stdin:any=new PassThrough();stdin.isTTY=true;stdin.setRawMode=()=>stdin;stdin.ref=()=>stdin;stdin.unref=()=>stdin;
 const stdout:any=new PassThrough();stdout.isTTY=false;stdout.columns=100;stdout.rows=24;const stderr:any=new PassThrough();let output="";
 stdout.on("data",(c:Buffer)=>{output+=c.toString();});stderr.on("data",()=>{});
 return {stdin,stdout,stderr,text:()=>stripAnsi(output)};}
const wait=()=>new Promise(r=>setTimeout(r,100));
const snapshot={processes:{},main_conversation:[],agent_conversations:{},storage:{level:"ok"}};
test("runtime errors stop loading, stay scoped to their project, and disappear after leaving it",async()=>{
 const io=terminal();let switchProject!:(value:string|null)=>void;
 const client:BackendClient={ready:true,close(){},async callTool(_operation,args={}){if(args.project==="gone")throw new Error("PROJECT_NOT_FOUND");return snapshot;}};
 function Fixture(){const [project,setProject]=useState<string|null>("gone");switchProject=setProject;const data=useLoopData(client,project);return <Text>{JSON.stringify({loading:data.loading,error:data.error})}</Text>;}
 const root=renderSync(<Fixture/>,{...io,patchConsole:false,exitOnCtrlC:false});
 try{await wait();expect(io.text()).toContain('"loading":false,"error":"PROJECT_NOT_FOUND"');switchProject(null);await wait();expect(io.text().split("\n").filter(Boolean).at(-1)).toContain('"error":null');switchProject("ready");await wait();expect(io.text().split("\n").filter(Boolean).at(-1)).toContain('"loading":false,"error":null');}
 finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
});

function mountSnapshots(reply:()=>any) {
  const io=terminal();
  let change!:(next:string)=>void;
  let state!:ReturnType<typeof useLoopData>;
  const client:BackendClient={ready:true,close(){},async callTool(){return reply();}};
  function Fixture(){
    const [identity,setIdentity]=useState("shelf-one");
    change=setIdentity;
    state=useLoopData(client,identity==="different-name"?"Next":"Shelf",5,identity);
    return <Text>{state.mainConversation?.length}</Text>;
  }
  const root=renderSync(<Fixture/>,{...io,patchConsole:false,exitOnCtrlC:false});
  return {get:()=>state,change:(next:string)=>change(next),async refresh(){await state.refresh();await wait();},
    close(){root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}};
}

test("a timed-out status read is distinct from an empty workspace and clears on a fresh snapshot",async()=>{
  let failed=true;
  const io=mountSnapshots(()=>{
    if(failed) throw new NativeRequestTimeout("private transport detail");
    return snapshot;
  });
  try {
    await wait();
    expect(io.get().statusTimedOut).toBe(true);
    expect(io.get().mainConversation).toBeUndefined();
    failed=false; await io.refresh();
    expect(io.get().statusTimedOut).toBe(false);
    expect(io.get().error).toBeNull();
    expect(io.get().mainConversation).toEqual([]);
  } finally {io.close();}
});

const withHistory={...snapshot,
  main_conversation:[{role:"user",content:"Delegate"},{role:"assistant",content:"Reviewed"}],
  agent_conversations:{worker:[{role:"assistant",content:"Short shelf"}]},
  pending_questions:[{decision_id:"expired"}],processes:{worker:{status:"running"}}};
const unavailable=(...surfaces:string[])=>({...snapshot,storage:{
  level:"blocked",reasons:["storage_projection_failed"],
  projection_errors:surfaces.map(surface=>({surface,message:"StorageRuntime is closed"}))}});
test("a failed transcript read after rename keeps public history, never old actions or failed fallback rows",async()=>{
  let response:any=withHistory;
  const scope=mountSnapshots(()=>response);
  try{
    await wait();const old=scope.get();
    expect(old.mainConversation?.length).toBe(2);
    response={...unavailable("latest_conversations","project_b_conversations"),agent_conversations:{worker:[{content:"unverified fallback"}]},processes:{worker:{status:"completed"}}};
    await scope.refresh();
    expect(scope.get().mainConversation).toBe(old.mainConversation);
    expect(scope.get().agentConversations).toBe(old.agentConversations);
    expect(scope.get().pendingQuestions).toEqual([]);
    expect(scope.get().processes.worker?.status).toBe("completed");
    expect(scope.get().storage?.level).toBe("blocked");
    response={...unavailable("project_b_conversations"),main_conversation:[{content:"New public answer"}]};
    await scope.refresh();
    expect(scope.get().mainConversation?.[0]?.content).toBe("New public answer");
    expect(scope.get().agentConversations).toBe(old.agentConversations);
    response=unavailable("asset_maintenance");await scope.refresh();
    expect(scope.get().mainConversation).toEqual([]);
    expect(scope.get().agentConversations).toEqual({});
    response=withHistory;await scope.refresh();
    response=unavailable("storage_open");await scope.refresh();
    expect(scope.get().mainConversation).toHaveLength(2);
    response=snapshot;await scope.refresh();
    expect(scope.get().mainConversation).toEqual([]);
    expect(scope.get().storage?.level).toBe("ok");
  }finally{scope.close();}
});
test("an unavailable project with the same display name never reuses another binding's conversation",async()=>{
  let response:any=withHistory;
  const scope=mountSnapshots(()=>response);
  try{
    await wait();expect(scope.get().mainConversation).toHaveLength(2);
    response=unavailable("storage_open");scope.change("shelf-two");await wait();
    expect(scope.get().mainConversation).toBeUndefined();
    expect(scope.get().agentConversations).toBeUndefined();
    expect(scope.get().storage?.level).toBe("blocked");
  }finally{scope.close();}
});
test("a slow previous project must not starve or overwrite the next project's first poll",async()=>{
  let release!:(value:any)=>void;
  let reply:any=new Promise(resolve=>{release=resolve;});
  const scope=mountSnapshots(()=>reply);
  try{
    await wait();reply=snapshot;scope.change("different-name");await wait();
    expect(scope.get().loading).toBe(false);
    expect(scope.get().mainConversation).toEqual([]);
    release(withHistory);await wait();
    expect(scope.get().mainConversation).toEqual([]);
  }finally{release(withHistory);scope.close();}
});
test("lifecycle bursts coalesce while one status request is in flight",async()=>{
 const io=terminal();let notify!:(value:any)=>void;let resolveFirst!:(v:any)=>void;let calls=0;
 const client:BackendClient={ready:true,close(){},subscribeEvents(listener){notify=listener;return()=>{};},async callTool(){calls++;if(calls===1)return new Promise(r=>{resolveFirst=r;});return snapshot;}};
 function Fixture(){const data=useLoopData(client,"demo");return <Text>{data.loading?"loading":"ready"}</Text>;}
 const root=renderSync(<Fixture/>,{...io,patchConsole:false,exitOnCtrlC:false});
 try{await wait();for(let i=0;i<30;i++)notify({event:"state_changed",project:"demo"});await wait();expect(calls).toBe(1);resolveFirst(snapshot);await wait();expect(calls).toBe(2);expect(io.text()).toContain("ready");}
 finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
});
