import React from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import {Box, Text, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {NativeHostClient, NativeOperationError, type NativeTaskRequest} from "../backend/client.js";
import {InputProvider} from "../input/runtime.js";
import {App} from "./App.js";
import {InterruptPanel} from "./InterruptPanel.js";
import {AgentDetailScene} from "./AgentDetail.js";
import {publishProcessStreamEvent} from "../daemon/processStreams.js";

const delay = (ms=25) => new Promise(resolve => setTimeout(resolve,ms));
function mount(node: React.ReactNode) {
  const stdin:any = new PassThrough(), stdout:any = new PassThrough(), stderr:any = new PassThrough();
  Object.assign(stdin, {isTTY:true, setRawMode(){}, ref(){}, unref(){}});
  Object.assign(stdout,{isTTY:true,columns:100,rows:30});
  stdout.resume(); stderr.resume();
  const tree = (element:React.ReactNode) => <InputProvider>
    <Box flexDirection="column" height={30}><Text>Dashboard</Text>{element}</Box>
  </InputProvider>;
  const root = renderSync(tree(node), {stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const ink:any = instances.get(stdout);
  ink.setAltScreenActive(true); ink.onRender();
  const screen = () => {
    const s = ink.frontFrame.screen;
    return Array.from({length:s.height},(_,y)=>Array.from({length:s.width},
      (_,x)=>cellAt(s,x,y)?.char || " ").join("")).join("\n");
  };
  return {
    screen, render: (element:React.ReactNode)=>root.rerender(tree(element)),
    async key(key:string) { stdin.write(key); await delay(70); },
    async waitFor(text:string, visible=true) {
      for(let i=0;i<100;i++) { if(screen().includes(text) === visible) return; await delay(); }
      throw Error("Expected visibility "+visible+" of "+text+"\n"+screen());
    },
    close() {root.unmount();root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();}
  };
}

class InterruptClient extends NativeHostClient {
  get ready(){return true;}
  async close(){}
  sequence = 0;
  stopped: string[] = [];
  beforeAdmission = false;
  settle!: (status:string)=>void;
  // A previous snapshot of the same supervisor is still visible when a new turn starts.
  async callTool(op:string,args:Record<string,any>={}) {
    if (op==="project.overview") return {projects:[{name:"sample",workspace:"C:/fixture",project_id:"fixture",
      runtime_summary:{state_available:true}}]};
    if (op==="project.enter") return {ok:true};
    if (op==="config.get") return {language:"en",verbose:false};
    if (op==="provider.status") return {providers:[{id:"test",name:"Test",model_id:"test"}],active_provider:"test"};
    if (op==="runtime.status") return {daemon_online:true,processes:{
      a:{process_id:"a",actor_kind:"supervisor",status:"completed",parent_id:null,active_task_id:"older",created_at:"now"},
    },main_conversation:[],agent_conversations:{},pending_questions:[],storage:{level:"ok"}};
    if (op==="host.cancel") {
      this.stopped.push(args.request_id);
      return {cancelled:true,tree_terminal:false,pending_admission:this.beforeAdmission};
    }
    if (op==="runtime.stop") this.stopped.push(args.process_id);
    return {};
  }
  async sendTaskStreaming(_:NativeTaskRequest, callbacks:Parameters<NativeHostClient["sendTaskStreaming"]>[1]) {
    const n = ++this.sequence, task_id="task-"+n;
    callbacks.onAcknowledged?.({stage:"accepted",request_id:"request-"+n,task_id});
    if(!this.beforeAdmission) callbacks.onAcknowledged?.({stage:"admitted",process_id:"a",task_id});
    await new Promise<void>(resolve=>{
      this.settle = status=>{
        if (this.beforeAdmission) callbacks.onError(new NativeOperationError("REQUEST_CANCELLED","pre-admission",{}));
        else callbacks.onComplete({outcome:{task_id,process_id:"a",status,
          response:status==="completed"?"reached the end":"",
          error:{code:status==="cancelled"?"TASK_CANCELLED":"PROVIDER_FAILED",message:"diagnostic"}}});
        resolve();
      };
    });
  }
}

class FirstTurnClient extends InterruptClient {
  projectId = "";
  workspace = "C:/fixture";
  overviewReads = 0;
  listeners = new Set<(event:Record<string,any>)=>void>();
  subscribeEvents(listener:(event:Record<string,any>)=>void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  async callTool(op:string,args:Record<string,any>={}) {
    if (op!=="project.overview") return super.callTool(op,args);
    this.overviewReads++;
    return {projects:[{name:"sample",workspace:this.workspace,project_id:this.projectId,
      runtime_summary:{state_available:true}}]};
  }
  async refreshIdentity(id:string,workspace=this.workspace) {
    this.projectId=id;
    this.workspace=workspace;
    const before = this.overviewReads;
    for(const listener of this.listeners) listener({event:"project_lifecycle_changed",project:"sample"});
    for(let i=0;i<80 && this.overviewReads===before;i++) await delay();
    expect(this.overviewReads).toBeGreaterThan(before);
    await delay(80);
  }
  delta!: (text:string)=>void;
  async sendTaskStreaming(request:NativeTaskRequest, callbacks:Parameters<NativeHostClient["sendTaskStreaming"]>[1]) {
    this.delta = text=>callbacks.onChunk({event:"text_delta",process_id:"a",visibility:"public",delta:text});
    return super.sendTaskStreaming(request,callbacks);
  }
}

test("a first-turn public stream survives assignment of the workspace ID, and stops at a real rebind",async()=>{
  const client = new FirstTurnClient("unused","unused");
  const view = mount(<App client={client}/>);
  const start = async (text:string)=>{
    await view.key(text);
    await view.key("\r");
    await view.waitFor("Running");
  };
  try {
    await view.waitFor("sample");
    await view.key("\r");
    await view.waitFor("Chat");
    await start("ask immediately");
    await client.refreshIdentity("first");
    client.delta("Initial $n_0$");
    await view.waitFor("Initial n₀");
    await client.refreshIdentity("first");
    client.delta(" and more");
    await view.waitFor("Initial n₀ and more");
    client.settle("completed");
    await view.waitFor("reached the end");

    for(const [id,workspace] of [["second","C:/fixture"],["second","C:/another"],["","C:/another"]]) {
      await start("request "+client.sequence);
      client.delta("Current answer");
      await view.waitFor("Current answer");
      await client.refreshIdentity(id,workspace);
      await view.waitFor("Current answer",false);
      client.delta("late fragment");
      client.settle("completed");
      await delay(95);
      expect(view.screen()).not.toContain("late fragment");
      expect(view.screen()).not.toContain("reached the end");
    }
  } finally { view.close(); }
});

test("App expires a pending confirmation on completion, retires an accepted one on cancellation and keeps true failures",async()=>{
  const client = new InterruptClient("unused","unused");
  const view = mount(<App client={client}/>);
  const interrupt = async (n:number)=>{
    await view.key("turn "+n);
    await view.key("\r");
    await view.key("\x1b");
    await view.waitFor("Keep working");
    expect(client.sequence).toBe(n);
  };
  try {
    await view.waitFor("sample");
    await view.key("\r");
    await view.waitFor("Chat");
    await interrupt(1);
    client.settle("completed");
    await view.waitFor("reached the end");
    await view.waitFor("Keep working",false);
    expect(client.stopped).toEqual([]);

    await interrupt(2);
    await view.key("\x1b[D");
    await view.key("\r");
    await view.waitFor("Interruption accepted");
    expect(view.screen()).not.toContain("Keep working");
    await view.key("\r");
    expect(client.stopped).toEqual(["request-2"]);
    client.settle("cancelled");
    await view.waitFor("Cancelled");
    await view.waitFor("Interruption accepted",false);
    expect(view.screen()).not.toMatch(/Failed|TASK_CANCELLED|Error:/);

    await interrupt(3);
    client.settle("failed");
    await view.waitFor("PROVIDER_FAILED");
    await view.waitFor("Keep working",false);
    expect(view.screen()).toContain("Failed");

    client.beforeAdmission = true;
    await interrupt(4);
    await view.key("\x1b[D");
    await view.key("\r");
    await view.waitFor("Interruption accepted");
    client.settle("cancelled");
    await view.waitFor("Interruption accepted",false);
    expect(view.screen().match(/Cancelled/g)).toHaveLength(2);
    expect(client.stopped).toEqual(["request-2","request-4"]);
  } finally {view.close();}
},15000);

test("a process-only drawer tracks its selected child and retires on terminal state or PID reuse", async()=>{
  for(const next of [{task:"first",status:"cancelled"},{task:"second",status:"running"}]) {
    let closed=0;
    const client = new InterruptClient("unused","unused");
    const panel=(parent:string, task:string, status:string)=><InterruptPanel client={client}
      project="p" activeProject="p" processId="child" subtree={false} activeExecution={null}
      processes={{a:{status:parent},child:{process_id:"child",active_task_id:task,status}} as any}
      onDismiss={()=>{closed++;}}/>;
    const view=mount(panel("running","first","running"));
    try {
      await view.waitFor("Keep working");
      view.render(panel("completed","first","running"));
      await delay();
      expect(closed).toBe(0);
      view.render(panel("completed",next.task,next.status));
      await view.waitFor("Keep working",false);
      expect(closed).toBe(1);
      expect(client.stopped).toEqual([]);
    } finally {view.close();}
  }
});

test("a process snapshot can settle an acknowledged interruption before the request returns",async()=>{
  const client = new InterruptClient("unused","unused");
  let closed=0;
  const panel=(task:string, status:string)=><InterruptPanel client={client} project="p" activeProject="p"
    processId="a" requestId="request" subtree activeExecution={{requestId:"request",processId:"a",taskId:"same"}}
    processes={{a:{process_id:"a",active_task_id:task,status}} as any} onDismiss={()=>{closed++;}}/>;
  const view=mount(panel("older","completed"));
  try {
    await view.waitFor("Keep working");
    view.render(panel("same","running"));
    await delay();
    await view.key("\x1b[D");
    await view.key("\r");
    await view.waitFor("Interruption accepted");
    view.render(panel("same","cancelling"));
    await delay();
    expect(closed).toBe(0);
    view.render(panel("same","cancelled"));
    await view.waitFor("Interruption accepted",false);
    expect(closed).toBe(1);
    expect(client.stopped).toEqual(["request"]);
  } finally {view.close();}
});

test("a refused stop stays actionable and an explicit retry closes only on a terminal tree receipt",async()=>{
  let calls=0, closed=0;
  const client={callTool:async()=>++calls===1 ? {requested:false,status:"refused"} : {tree_terminal:true}} as any;
  const view=mount(<InterruptPanel client={client} project="p" activeProject="p" activeExecution={null}
    processId="b" subtree={false} processes={{b:{process_id:"b",active_task_id:"t",status:"running"}} as any}
    onDismiss={()=>{closed++;}}/>);
  try {
    await view.waitFor("Keep working");
    await view.key("\x1b[D");
    await view.key("\r");
    await view.waitFor("refused");
    expect(calls).toBe(1);
    expect(closed).toBe(0);
    await view.key("\r");
    await view.waitFor("Keep working",false);
    expect(calls).toBe(2);
    expect(closed).toBe(1);
  } finally {view.close();}
});

test("late cancellation response cannot stop a replacement task on the same process",async()=>{
  let finish!: (result:unknown)=>void;
  const calls:string[]=[];
  const client={callTool:async(op:string)=>{
    calls.push(op);
    return new Promise(resolve=>{finish=resolve;});
  }} as any;
  const panel=(taskId:string)=><InterruptPanel client={client} project="p" activeProject="p"
    processId="a" requestId="original" subtree activeExecution={{requestId:"original",processId:"a",taskId:"original"}}
    processes={{a:{process_id:"a",active_task_id:taskId,status:"running"}} as any} onDismiss={()=>{}}/>;
  const view=mount(panel("original"));
  try {
    await view.waitFor("Keep working");
    await view.key("\x1b[D");
    await view.key("\r");
    await view.waitFor("Interrupting");
    view.render(panel("replacement"));
    await view.waitFor("Interrupting",false);
    finish({cancelled:false,reason:"request_not_active"});
    await delay();
    expect(calls).toEqual(["host.cancel"]);
  } finally {view.close();}
});

test("only the selected worker's durable outcome retires its live stream, including a cancellation receipt",async()=>{
  const project="child-interrupt", process_id="worker";
  const client=new InterruptClient("unused","unused");
  const previous={turn_id:"older",status:"completed",role:"assistant",kind:"outcome",
    process_id,timestamp:"now",content:"Previous answer"};
  const receipt={...previous,turn_id:"current",status:"cancelled",kind:"error",content:"[Error: TASK_CANCELLED]"};
  const render=(ended:boolean)=><AgentDetailScene client={client} activeProject={project} activeAgentId={process_id}
    cols={100} rows={30} sendChatRef={{current:()=>{}}} scrollChatRef={{current:null}}
    decisionSelection={0} decisionComposing={false} decisionSubmitting={false} onSendSettled={()=>{}} onDecisionChange={()=>{}}
    loopData={{loading:false,processes:{worker:{process_id,active_task_id:"current",actor_kind:"worker",
      status:"cancelled",steps_used:1,max_steps:5}},toolEvents:[],agentConversations:{worker:ended?[previous,receipt]:[previous]}} as any}/>;
  publishProcessStreamEvent(project,{event:"text_delta",process_id,delta:"Last worker action",visibility:"public"} as any,new Date().toISOString());
  const view=mount(render(false));
  try {
    await view.waitFor("Last worker action");
    view.render(render(true));
    await view.waitFor("Last worker action",false);
    expect(view.screen()).toContain("Previous answer");
    expect(view.screen()).not.toContain("Error:");
  } finally {view.close();}
});
