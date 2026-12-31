import React from "react";
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { renderSync } from "@anthropic/ink";
import type { BackendClient } from "../../backend/client.js";
import { useTextInput } from "../../hooks/useTextInput.js";
import { InputProvider } from "../../input/runtime.js";
import { GeneralTab } from "./GeneralTab.js";
import {installedEditors} from "../../utils/externalPromptEditor.js";

function terminalStreams() {
  const stdin: any = new PassThrough();
  stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough();
  stdout.isTTY = false; stdout.columns = 100; stdout.rows = 30;
  const stderr: any = new PassThrough();
  stdout.on("data", () => {}); stderr.on("data", () => {});
  return {stdin, stdout, stderr};
}

describe("Display preferences", () => {
  test("does not request or duplicate the version page", async () => {
    const calls: any[] = [];
    const streams = terminalStreams(); let output = "";
    streams.stdout.on("data", (data: Buffer) => {output += data.toString();});
    const client: BackendClient = {ready: true, close() {}, async callTool(operation, args = {}) {
      calls.push({operation, args});
      if (operation === "config.get") return {version: "fake-editable-version", verbose: false};
      if (operation === "config.terminals") return {options: [], warnings: []};
      return {ok: true};
    }};
    function Fixture() {
      const input = useTextInput();
      return <InputProvider><GeneralTab client={client} project="" cmdInput={input}
        onFooter={() => {}} report={() => {}} contentFocused
        shell={{back() {}, goToTab() {}, tabPrev() {}, tabNext() {}, leaveContent() {}}}/></InputProvider>;
    }
    const root = renderSync(<Fixture/>, {...streams, patchConsole: false, exitOnCtrlC: false});
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(calls.some(call => call.operation === "product.version" || call.operation === "update.status")).toBe(false);
      expect(output).not.toContain("Gitgo Version");
      expect(output).not.toContain("fake-editable-version");
      streams.stdin.write("\r"); await new Promise(resolve => setTimeout(resolve, 40));
      streams.stdin.write("\r"); await new Promise(resolve => setTimeout(resolve, 40));
      expect(calls.filter(v => v.operation === "config.set")).toEqual([
        {operation: "config.set", args: {key: "verbose", value: false}},
      ]);
    } finally {root.unmount(); root.cleanup(); streams.stdin.destroy(); streams.stdout.destroy(); streams.stderr.destroy();}
  });
});

describe("General network configuration", () => {
  test("saves an engine choice and an endpoint through the shared input router", async () => {
    const calls: Array<{operation: string; args: Record<string, unknown>}> = [];
    const client: BackendClient = {
      ready: true,
      callTool: async (operation, args = {}) => {
        calls.push({operation, args});
        if (operation === "config.get") return {
          verbose: false, language: "en", auto_compact: true,
          agent_routing: "owner", external_editor: "",
          web_search_mode: "auto",
          web_search_engine: "duckduckgo",
          web_search_endpoint: "https://search.example.test/search",
        };
        if (operation === "config.web_search.test") return {reachable: true};
        return {ok: true};
      },
      close: () => {},
    };
    const streams = terminalStreams();
    function Fixture({focused}:{focused:boolean}) {
      const input = useTextInput();
      return <InputProvider><GeneralTab section="work" initialSetting="web_search_engine"
        client={client} project="test" cmdInput={input}
        onFooter={() => {}} report={() => {}}
        shell={{back() {}, goToTab() {}, tabPrev() {}, tabNext() {}, leaveContent() {}}}
        contentFocused={focused}
      /></InputProvider>;
    }
    const root = renderSync(<Fixture focused={false}/>, {...streams, patchConsole: false, exitOnCtrlC: false});
    const wait = () => new Promise(resolve => setTimeout(resolve, 35));
    try {
      await wait();
      expect(calls.filter(item => item.operation === "config.web_search.test")).toHaveLength(0);
      root.rerender(<Fixture focused/>); await wait();
      // Neither the header nor browsing work preferences can contact a search service.
      expect(calls.filter(item => item.operation === "config.web_search.test")).toHaveLength(0);
      streams.stdin.write("\r"); await wait();
      expect(calls.filter(item => item.operation === "config.web_search.test")).toHaveLength(1);
      streams.stdin.write("\x1b[C"); await wait();
      streams.stdin.write("\r"); await wait();
      expect(calls).toContainEqual({
        operation: "config.set",
        args: {key: "web_search_engine", value: "google"},
      });

      // The endpoint uses the NormalBar, but Enter is still owned by this
      // form and must persist rather than escaping the Config scene.
      streams.stdin.write("\x1b[B"); await wait();
      streams.stdin.write("\r"); await wait();
      streams.stdin.write("\r"); await wait();
      expect(calls).toContainEqual({
        operation: "config.set",
        args: {key: "web_search_endpoint", value: "https://search.example.test/search"},
      });
      expect(calls.filter(item => item.operation === "config.web_search.test").length).toBeGreaterThanOrEqual(2);
    } finally {
      root.unmount(); root.cleanup();
      streams.stdin.destroy(); streams.stdout.destroy(); streams.stderr.destroy();
    }
  });
});

describe("General terminal choices", () => {
  for (const firstLaunch of [true, false]) test(`${firstLaunch ? "first launch" : "later General"} selects a discovered terminal using arrow keys`, async () => {
    const saved: any[] = [];
    const notices: string[] = [];
    let scans = 0;
    const client: BackendClient = {ready: true, close() {}, async callTool(operation, args = {}) {
      if (operation === "config.get") return {launcher: {terminal: "auto"}};
      if (operation === "config.terminals") {
        scans++;
        return {options: [
          {id: "auto", label: "Automatic", available: true},
          {id: "current", label: "Current terminal", available: true},
          {id: "fake_bash", label: "Fake Bash", available: false},
          {id: "git_bash", label: "Discovered Git Bash", available: true},
        ], warnings: ["Fake Bash rejected: invalid signature"]};
      }
      if (operation === "config.set") { saved.push(args); return {ok: true}; }
      return {};
    }};
    const streams = terminalStreams();
    let output = "";
    streams.stdout.on("data", (data: Buffer) => { output += data.toString(); });
    function Fixture() {
      const input = useTextInput();
      return <InputProvider><GeneralTab client={client} project="test" cmdInput={input}
        onFooter={() => {}} report={() => {}} contentFocused
        section="work" initialSetting={firstLaunch ? "terminal" : undefined}
        onSettingSaved={async key => { notices.push(key); return "Terminal is ready"; }}
        shell={{back() {}, goToTab() {}, tabPrev() {}, tabNext() {}, leaveContent() {}}}
      /></InputProvider>;
    }
    const root = renderSync(<Fixture/>, {...streams, patchConsole: false, exitOnCtrlC: false});
    const wait = () => new Promise(resolve => setTimeout(resolve, 40));
    try {
      await wait();
      if (!firstLaunch) { for(let i=0;i<3;i++){streams.stdin.write("\x1b[B"); await wait();} streams.stdin.write("\r"); await wait(); }
      streams.stdin.write("r"); await wait();
      streams.stdin.write("\x1b[C"); await wait();
      streams.stdin.write("\x1b[C"); await wait();
      streams.stdin.write("\r"); await wait(); await wait();
      expect(saved).toEqual([{key: "launcher.terminal", value: "git_bash"}]);
      expect(notices).toEqual(["launcher.terminal"]);
      expect(scans).toBe(2);
      expect(output).toContain("invalid signature");
    } finally {
      root.unmount(); root.cleanup();
      streams.stdin.destroy(); streams.stdout.destroy(); streams.stderr.destroy();
    }
  });
});

test("only Custom path in Work preferences invokes free text, accepts literal slashes and restores the choice on cancel",async()=>{
  const streams=terminalStreams(),writes:any[]=[];
  let footer:any;
  const client:BackendClient={ready:true,close(){},async callTool(op,args){
    if(op==="config.get")return {external_editor:"",launcher:{terminal:"auto"}};
    if(op==="config.terminals")return {options:[{id:"auto",available:true}],warnings:[]};
    if(op==="config.set"){writes.push(args);return args;}
    return {};
  }};
  function Fixture(){
    const input=useTextInput();
    return <InputProvider><GeneralTab section="work" initialSetting="external_editor" client={client} project="" cmdInput={input}
      onFooter={state=>footer=state} report={()=>{}} contentFocused
      shell={{back(){},goToTab(){},tabPrev(){},tabNext(){},leaveContent(){}}}/></InputProvider>;
  }
  const root=renderSync(<Fixture/>,{...streams,patchConsole:false,exitOnCtrlC:false});
  const send=async(key:string)=>{streams.stdin.write(key);await new Promise(r=>setTimeout(r,key==="\x1b"?160:65));};
  try {
    await send("");await send("\r");
    expect(footer.hidden).toBe(true);
    await send("\x1b[D");expect(footer.hidden).toBe(true);
    await send("\r");expect(footer.kind).toBe("normal");
    await send("/opt/my editor");expect(footer.cmdInput.value).toBe("/opt/my editor");
    await send("\x1b");expect(footer.hidden).toBe(true);
    expect(writes).toHaveLength(0);
    await send("\r");expect(footer.cmdInput.value).toBe("");
    await send("/opt/editor");await send("\r");
    expect(writes).toEqual([{key:"external_editor",value:"/opt/editor"}]);expect(footer.hidden).toBe(true);
    await send("\r");await send("\x1b[C");await send("\x1b[C");await send("\r");
    expect(writes.at(-1)).toEqual({key:"external_editor",value:""});
    const detected=installedEditors()[0];
    if(detected){
      await send("\r");await send("\x1b[C");expect(footer.hidden).toBe(true);
      await send("\r");expect(writes.at(-1)).toEqual({key:"external_editor",value:detected.path});
    }
  } finally { root.unmount();root.cleanup();streams.stdin.destroy();streams.stdout.destroy();streams.stderr.destroy(); }
});

describe("General prompt instances", () => {
  test("selects a named instance through the real config operation", async () => {
    const saved: any[] = [], notices: string[] = [];
    const client: BackendClient = {ready: true, close() {}, async callTool(operation, args = {}) {
      if (operation === "config.get") return {prompt_profile: "default", prompt_profiles: [
        {id: "default", label: "Baseline"}, {id: "workbench", label: "Workbench"},
      ]};
      if (operation === "config.terminals") return {options: [], warnings: []};
      if (operation === "config.set") {saved.push(args); return {ok: true};}
      return {};
    }};
    const streams = terminalStreams(); let output = "";
    streams.stdout.on("data", (data: Buffer) => {output += data.toString();});
    function Fixture() {
      const input = useTextInput();
      return <InputProvider><GeneralTab client={client} project="test" cmdInput={input}
        section="work" initialSetting="prompt_profile" contentFocused onFooter={() => {}} report={() => {}}
        onStatusUpdate={message => notices.push(message)}
        shell={{back() {}, goToTab() {}, tabPrev() {}, tabNext() {}, leaveContent() {}}}/></InputProvider>;
    }
    const root = renderSync(<Fixture/>, {...streams, patchConsole: false, exitOnCtrlC: false});
    const wait = () => new Promise(resolve => setTimeout(resolve, 60));
    try {
      await wait(); streams.stdin.write("\r"); await wait();
      streams.stdin.write("\x1b[C"); await wait(); streams.stdin.write("\r"); await wait();
      expect(saved).toEqual([{key: "prompt_profile", value: "workbench"}]);
      expect(output).toContain("Workbench");
      expect(notices.some(message => message.includes("new runs use this instance"))).toBe(true);
    } finally {root.unmount(); root.cleanup(); streams.stdin.destroy(); streams.stdout.destroy(); streams.stderr.destroy();}
  });
});
