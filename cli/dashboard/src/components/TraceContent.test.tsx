import React from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import {Box, Text, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import type {TraceBodyRef, TraceBodyReader} from "../chat/traceSource.js";
import {TraceContent} from "./TraceContent.js";
import {ToolCallDisplay} from "./ToolCallDisplay.js";
const wait = () => new Promise(resolve => setTimeout(resolve, 60));
const text = (node: any): string => node.nodeValue ?? (node.childNodes ?? []).map(text).join("");
function mount(element: React.ReactNode) {
  const stdin: any = new PassThrough(); Object.assign(stdin, {isTTY: true, setRawMode() {}, ref() {}, unref() {}});
  const stdout: any = new PassThrough(); Object.assign(stdout, {isTTY: false, columns: 90, rows: 30}); stdout.on("data", () => {});
  const stderr: any = new PassThrough(); stderr.on("data", () => {});
  const root = renderSync(<Box width={90}>{element}</Box>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  return {rerender(value: React.ReactNode) {root.rerender(<Box width={90}>{value}</Box>);},
    text: () => text((instances.get(stdout) as any).rootNode),
    close() {root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();}};
}
const ref: TraceBodyRef = {schema: 1, snapshot: {schema: 1, trace_id: "turn", process_id: "A", first_seq: 1, last_seq: 1, event_count: 1},
  first_seq: 1, last_seq: 1, event: "reasoning_delta", process_id: "A", event_count: 1, text_chars: 1};
const draw = (read: TraceBodyReader) => <TraceContent read={read} references={[ref]}>
  {events => <Text>{events?.map(event => event.delta).join("") || "HEADER"}</Text>}
</TraceContent>;
test("changing the read owner discards old content and late results even with identical trace locations", async () => {
  let resolveOld: (events: any[]) => void = () => {};
  let oldSignal: AbortSignal | undefined;
  const oldRead: TraceBodyReader = (_refs, signal) => {
    oldSignal = signal; return new Promise(resolve => {resolveOld = resolve;});
  };
  const newRead: TraceBodyReader = async () => [{seq: 1, time: "now", event: "reasoning_delta", delta: "NEW PROJECT BODY"}];
  const io = mount(draw(oldRead));
  try {
    await wait(); io.rerender(draw(newRead)); await wait();
    expect(oldSignal?.aborted).toBe(true);
    resolveOld([{seq: 1, event: "reasoning_delta", delta: "STALE PROJECT BODY"}]); await wait();
    expect(io.text()).toContain("NEW PROJECT BODY");
    expect(io.text()).not.toContain("STALE PROJECT BODY");
  } finally {io.close();}
});
test("closing a record cancels its body lifetime and reopening performs a fresh read", async () => {
  const signals: AbortSignal[] = [];
  const read: TraceBodyReader = (_refs, signal) => {signals.push(signal); return new Promise(() => {});};
  const io = mount(draw(read));
  try {
    await wait(); io.rerender(null); await wait();
    expect(signals[0]?.aborted).toBe(true);
    io.rerender(draw(read)); await wait(); expect(signals.length).toBe(2);
  } finally {io.close();}
  expect(signals[1]?.aborted).toBe(true);
});

test("the same read_file ranges appear live and when a saved detail restores the header", async () => {
  const preview={version:1,path:"lines.txt",ranges:[{offset:2,limit:5},{offset:0,limit:1}]};
  const sections=[{kind:"read_range",text:"3–4"},{kind:"content",text:"third\nfourth"},
    {kind:"read_range",text:"1–1"},{kind:"content",text:"first"}];
  const tool={tool_name:"read_file",target:"",allowed:true,status_label:"OK",duration_ms:0,timestamp:"now"};
  const read:TraceBodyReader=async()=>[];
  read.recordSources=async()=>({dashboard:true,argument_preview:preview,
    sources:sections.map(({kind,text},source_index)=>({kind,source_index,total_chars:text.length}))});
  read.recordSource=async(_ref,source_index,offset)=>{
    const text=sections[source_index]!.text;
    return {source_index,offset,next_offset:text.length,total_chars:text.length,has_more:false,text};
  };
  const io=mount(<ToolCallDisplay width={88} tool={{...tool,argument_preview:preview,display_preview:sections}}/>);
  try {
    for(const saved of [false,true]){
      if(saved)io.rerender(<ToolCallDisplay key="saved" width={88} tool={{...tool,detail_ref:"record"}} readBody={read}/>);
      await wait();
      expect(io.text()).toContain("read_file(lines.txt:3–7, 1–1)");
      expect(io.text()).toMatch(/3–4\s*third\s*fourth.*1–1\s*first/s);
    }
  } finally {io.close();}
});
