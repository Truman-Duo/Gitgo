import React from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync, Box, Text} from "@anthropic/ink";
import {InputProvider} from "../input/runtime.js";
import {ProcessList, useProcessSelection} from "./ProcessList.js";

class Boundary extends React.Component<{children: React.ReactNode}, {error: string}> {
  state = {error: ""};
  static getDerivedStateFromError(error: Error) {return {error: error.message};}
  render() {return this.state.error ? <Text>{"CAUGHT:" + this.state.error}</Text> : this.props.children;}
}
test("empty first visit, supervisor-only, removal and re-entry keep the process viewport safe", async () => {
  const stdin: any = new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
  const stdout: any = new PassThrough();Object.assign(stdout,{isTTY:false,columns:100,rows:24});
  const stderr: any = new PassThrough();let output="";stdout.on("data",(chunk: Buffer)=>output+=chunk);stderr.on("data",()=>{});
  const ids={current:[] as string[]};
  const supervisor:any={process_id:"a",actor_kind:"supervisor",role:"supervisor",status:"running",created_at:"1"};
  const worker:any={...supervisor,process_id:"b",actor_kind:"worker",role:"worker",parent_id:"a",steps_used:0,max_steps:10,created_at:"2"};
  function view(processes: any, project="empty-regression", selected=0,storage?:unknown) {
    return <InputProvider><Boundary><Box width={100} height={20}><ProcessList project={project} loopData={{processes,recoveryAvailable:[],storage} as any} cols={100} selIdx={selected} idsRef={ids}/></Box></Boundary></InputProvider>;
  }
  const root=renderSync(view({}),{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const wait=()=>new Promise(r=>setTimeout(r,65));
  try {
    await wait();expect(output).toContain("No subprocesses");expect(output).not.toContain("CAUGHT:");
    output="";
    root.rerender(view({},"unreadable",0,{level:"blocked",projection_errors:[{surface:"project_b_processes"}]}));
    await wait();expect(output).toContain("Subprocesses could not be loaded.");expect(output).not.toContain("No subprocesses");
    root.rerender(view({a:supervisor}));await wait();expect(ids.current).toEqual([]);
    root.rerender(view({a:supervisor,b:worker}));await wait();expect(ids.current).toEqual(["b"]);
    root.rerender(view({},"empty-regression",9));await wait();expect(ids.current).toEqual([]);
    root.rerender(view({},"other-empty-project"));await wait();
    root.rerender(view({},"empty-regression"));await wait();
    expect(output).not.toContain("CAUGHT:");
  } finally {root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}
});

test("process commands follow the selected worker across polls without retargeting a replacement", async () => {
  const stdin:any = new PassThrough();
  const stdout:any = new PassThrough();
  stdout.columns=100; stdout.rows=24; stdout.on("data", () => {});
  let selected: string | undefined;
  function Probe({ids, editing, project="shelf"}: {ids:string[]; editing:boolean; project?:string}) {
    selected = ids[useProcessSelection(project, ids, 1, editing)];
    return <Text>{selected || "-"}</Text>;
  }
  const app = renderSync(<Probe ids={["reader","editor"]} editing={false}/>, {
    stdin, stdout, stderr:stdout, patchConsole:false, exitOnCtrlC:false,
  });
  const tick = () => new Promise(resolve => setTimeout(resolve, 30));
  try {
    await tick(); expect(selected).toBe("editor");
    // An update can land between selecting the assistant and typing a slash.
    app.rerender(<Probe ids={["editor","reader"]} editing={false}/>);
    await tick(); expect(selected).toBe("editor");
    app.rerender(<Probe ids={["new","reader","editor"]} editing/>);
    await tick(); expect(selected).toBe("editor");
    app.rerender(<Probe ids={["reader","replacement"]} editing/>);
    await tick(); expect(selected).toBeUndefined();
    app.rerender(<Probe ids={["reader","replacement"]} editing={false}/>);
    await tick(); expect(selected).toBe("replacement");
    app.rerender(<Probe ids={["replacement","unrelated"]} editing={false} project="another"/>);
    await tick(); expect(selected).toBe("unrelated");
  } finally {app.unmount(); app.cleanup(); stdin.destroy(); stdout.destroy();}
});
