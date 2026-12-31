import React from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import chalk from "chalk";
import {Box, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {ToolCallDisplay} from "./ToolCallDisplay.js";
import {DiffView} from "./DiffView.js";
import {GeneralTab} from "./config/GeneralTab.js";
import {InputProvider} from "../input/runtime.js";
import {useGeneralConfig} from "../hooks/useGeneralConfig.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {DiffLayoutContext} from "../theme/diffLayoutContext.js";
import {parseUnifiedDiff} from "../utils/diff.js";
import type {BackendClient} from "../backend/client.js";

// Tool edits on Windows can mix LF patch headers with CRLF source lines.
const patch="--- a/sample.py\n+++ b/sample.py\n@@ -10,1 +20,1 @@\n-old_value = 1\r\n+new_value = 2\r\n";
function terminal(){
 const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
 const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:false,columns:100,rows:40});stdout.on('data',()=>{});
 const stderr:any=new PassThrough();stderr.on('data',()=>{});
 return {stdin,stdout,stderr};
}
function lines(stdout:any){const ink:any=instances.get(stdout),screen=ink.frontFrame.screen;return Array.from({length:screen.height},(_,y)=>Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||' ').join(''));}
const wait=()=>new Promise(r=>setTimeout(r,75));

test('General saves split/unified once and tool diffs update immediately',async()=>{
 const io=terminal(),saved:any[]=[];let layout='split';
 const client:BackendClient={ready:true,close(){},async callTool(op,args={}){
  if(op==='config.get')return {diff_layout:layout};
  if(op==='config.terminals')return {options:[],warnings:[]};
  if(op==='config.set'){saved.push(args);layout=String(args.value);return {ok:true};}
  return {};
 }};
 function Fixture(){const config=useGeneralConfig(client),input=useTextInput();return <InputProvider><DiffLayoutContext.Provider value={config.diffLayout}><Box flexDirection="column" height={40}>
  <GeneralTab client={client} project="test" cmdInput={input} initialSetting="diff_layout" contentFocused onFooter={()=>{}} report={()=>{}} shell={{back(){},goToTab(){},tabPrev(){},tabNext(){},leaveContent(){}}}/>
  <ToolCallDisplay expanded width={96} tool={{tool_name:'write_file',target:'sample.py',state:'completed',allowed:true,status_label:'OK',duration_ms:1,timestamp:'',diff:patch}}/>
 </Box></DiffLayoutContext.Provider></InputProvider>;}
 const root=renderSync(<Fixture/>,{...io,patchConsole:false,exitOnCtrlC:false});
 try{
  await wait();let frame=lines(io.stdout);
  expect(frame.some(line=>line.includes('old_value')&&line.includes('new_value'))).toBe(true);
  expect(frame.join('\n')).not.toMatch(/[┌┐└┘]─/u);
  io.stdin.write('\r');await wait();io.stdin.write('\x1b[C');await wait();io.stdin.write('\x1b');await wait();
  expect(saved).toHaveLength(0);expect(lines(io.stdout).some(line=>line.includes('old_value')&&line.includes('new_value'))).toBe(true);
  io.stdin.write('\r');await wait();io.stdin.write('\x1b[C');await wait();io.stdin.write('\r');await wait();await wait();
  expect(saved).toEqual([{key:'diff_layout',value:'unified'}]);frame=lines(io.stdout);
  const old=frame.findIndex(line=>line.includes('old_value')),next=frame.findIndex(line=>line.includes('new_value'));
  expect(old).toBeGreaterThanOrEqual(0);expect(next).toBe(old+1);
  expect(frame[old]).toMatch(/10\s+- old_value/);expect(frame[next]).toMatch(/20\s+\+ new_value/);
  expect(frame.filter(line=>line.includes('old_value'))).toHaveLength(1);expect(frame.filter(line=>line.includes('new_value'))).toHaveLength(1);
 }finally{root.unmount();root.cleanup();Object.values(io).forEach(stream=>stream.destroy());}
});

test('compact diffs bound content while full and narrow layouts keep real line numbers',async()=>{
 const io=terminal();const many='--- a/sample.py\n+++ b/sample.py\n@@ -100,8 +200,8 @@\n'+Array.from({length:8},(_,i)=>'-old_'+i+'\n').join('')+Array.from({length:8},(_,i)=>'+new_'+i+'\n').join('');
 const files=parseUnifiedDiff(many);
 const draw=(width:number,layout:'split'|'unified',bounded:boolean)=><Box height={40}><DiffView files={files} width={width} layout={layout} maxRows={bounded?6:undefined}/></Box>;
 const root=renderSync(draw(96,'unified',true),{...io,patchConsole:false,exitOnCtrlC:false});
 try{
  await wait();let frame=lines(io.stdout);expect(frame.join('\n')).toContain('additional changes omitted');expect(frame.join('\n')).not.toContain('old_7');
  root.rerender(draw(96,'unified',false));await wait();frame=lines(io.stdout);expect(frame.join('\n')).not.toContain('additional changes omitted');expect(frame.some(line=>/207\s+\+ new_7/.test(line))).toBe(true);
  root.rerender(draw(40,'split',false));await wait();frame=lines(io.stdout);expect(frame.findIndex(line=>line.includes('old_0'))).toBeLessThan(frame.findIndex(line=>line.includes('new_0')));
 }finally{root.unmount();root.cleanup();Object.values(io).forEach(stream=>stream.destroy());}
});

test("unified diffs merge context and use one gutter with the matching file's line number",async()=>{
 const io=terminal();
 const files=parseUnifiedDiff([
  "--- a/sample.py", "+++ b/sample.py", "@@ -10,3 +20,4 @@",
  " keep_before", "-old_value", "+new_value", "+extra_value", " keep_after",
  "@@ -100,2 +200,1 @@", "-remove_only", " context_tail", "",
 ].join("\n"));
 const draw=(width:number,layout:"split"|"unified")=>
  <Box width={width} height={40} flexDirection="column"><DiffView files={files} width={width} layout={layout}/></Box>;
 const root=renderSync(draw(96,"unified"),{...io,patchConsole:false,exitOnCtrlC:false});
 try{
  for(const [width,layout] of [[96,"unified"],[40,"split"]] as const){
   root.rerender(draw(width,layout));
   await wait();
   const rows=lines(io.stdout).filter(line=>/keep_|_value|remove_only|context_tail/.test(line))
    .map(line=>line.trim().replace(/\s+/g," "));
   expect(rows).toEqual([
    "20 keep_before", "11 - old_value", "21 + new_value", "22 + extra_value",
    "23 keep_after", "100 - remove_only", "200 context_tail",
   ]);
  }
 }finally{root.unmount();root.cleanup();Object.values(io).forEach(stream=>stream.destroy());}
});

test("operator edits retain both sides and context numbers in wide and narrow views",async()=>{
 const io=terminal();
 const files=parseUnifiedDiff("--- a/i.ts\n+++ b/i.ts\n@@ -1,2 +1,2 @@\n---index;\n+++index;\n keep();\n\\ No newline at end of file\n");
 const draw=(width:number)=><Box width={width} height={18}><DiffView files={files} width={width} layout="split"/></Box>;
 const root=renderSync(draw(96),{...io,patchConsole:false,exitOnCtrlC:false});
 try{
  await wait();
  expect(lines(io.stdout).join("\n")).toMatch(/1\s+- --index;\s+│\s+1\s+\+ \+\+index;\s+2\s+keep\(\);\s+│\s+2\s+keep\(\);/);
  root.rerender(draw(40));await wait();
  expect(lines(io.stdout).join("\n")).toMatch(/1\s+- --index;\s+1\s+\+ \+\+index;\s+2\s+keep\(\);/);
 }finally{root.unmount();root.cleanup();Object.values(io).forEach(stream=>stream.destroy());}
});

test("wrapped split and unified diffs keep code, signs and numbers in their allocated columns",async()=>{
 const previous=chalk.level;chalk.level=3;
 const io=terminal();
 const old='\tconst left = "开始段 '+ '旧值'.repeat(12) +' LEFT_TAIL";';
 const next='\tconst right = "新值 RIGHT_TAIL";';
 const files=parseUnifiedDiff(`--- a/wrap.ts\n+++ b/wrap.ts\n@@ -10,2 +20,3 @@\n-${old}\r\n+${next}\r\n keep_after_change();\r\n+only_on_right();\r\n`);
 const draw=(width:number)=><Box width={width} height={40} flexDirection="column"><DiffView files={files} width={96} layout="split"/></Box>;
 const root=renderSync(draw(80),{...io,patchConsole:false,exitOnCtrlC:false});
 try{
  await wait();
  let frame=lines(io.stdout);
  const first=frame.findIndex(line=>line.includes('const left'));
  const last=frame.findIndex(line=>line.includes('LEFT_TAIL'));
  const after=frame.findIndex(line=>line.includes('keep_after_change'));
  expect(first).toBeGreaterThanOrEqual(0);
  expect(last).toBeGreaterThan(first);
  expect(after).toBe(last+1);
  expect(frame[first]).toMatch(/10\s+-\s{9}const left/);
  expect(frame[first]).toMatch(/20\s+\+\s{9}const right/);
  const divider=frame[first]!.indexOf("│");
  expect(divider).toBeGreaterThan(0);
  expect(frame.slice(first,last+1).every(line=>line.includes("│"))).toBe(true);
  const startOfCode=frame[first]!.indexOf("const left")-8;
  const fullLeft=frame.slice(first,last+1).map(line=>line.slice(startOfCode,divider)).join("");
  expect(fullLeft.replace(/\s/gu,"")).toBe(old.replace(/\s/gu,""));
  const ink:any=instances.get(io.stdout),screen=ink.frontFrame.screen;
  const background=(x:number,y:number)=>ink.stylePool.get(cellAt(screen,x,y)!.styleId)
    .find((style:any)=>style.code.startsWith("\x1b[48;"))?.code;
  const panel=background(frame[after]!.indexOf("keep_after_change"),after);
  expect(panel).toBeDefined();
  expect(frame[after+1]).toMatch(/^\s+│\s+22\s+\+ only_on_right/);
  expect(background(startOfCode,after+1)).toBe(panel);
  for(let y=first;y<=after+1;y++){
   expect(frame[y]![divider]).toBe("│");
   for(const x of [divider-1,divider,divider+1]) expect(background(x,y)).toBe(panel);
  }
  const tailCell=cellAt(screen,frame[last]!.indexOf("LEFT_TAIL"),last)!;
  const tailStyles=ink.stylePool.get(tailCell.styleId).map((style:any)=>style.code);
  expect(tailStyles).toContain("\x1b[38;2;241;250;140m");
  expect(tailStyles).toContain("\x1b[48;2;35;23;25m");
  expect(frame[last]).not.toMatch(/10\s+-/);
  expect(frame[after]).toMatch(/11.+│\s+21\s/);
  expect(frame.join("\n")).not.toMatch(/[┌┐└┘]|…/u);
  root.rerender(draw(40));
  await wait();frame=lines(io.stdout);
  const start=frame.findIndex(line=>/10\s+-\s+const left/.test(line));
  const tail=frame.findIndex(line=>line.includes("LEFT_TAIL"));
  const added=frame.findIndex(line=>/20\s+\+\s+const right/.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(tail).toBeGreaterThan(start);
  expect(added).toBe(tail+1);
  expect(frame[frame.findIndex(line=>line.includes("keep_after_change"))]).toMatch(/^\s*21\s+keep_after_change/);
  expect(frame.join("\n")).toContain("RIGHT_TAIL");
  expect(frame.join("\n")).not.toMatch(/[│┌┐└┘]|…/u);
 }finally{root.unmount();root.cleanup();Object.values(io).forEach(stream=>stream.destroy());chalk.level=previous;}
});
