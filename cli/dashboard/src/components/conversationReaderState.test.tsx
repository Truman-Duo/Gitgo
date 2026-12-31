import React,{createRef} from 'react';
import {expect,test} from 'bun:test';
import {PassThrough} from 'node:stream';
import {Box,renderSync,useTerminalSize,type ScrollBoxHandle} from '@anthropic/ink';
import instances from '../../vendor/ink/src/core/instances.js';
import {cellAt} from '../../vendor/ink/src/core/screen.js';
import {InputProvider} from '../input/runtime.js';
import {LanguageContext} from '../ui/PageFrame.js';
import type {ChatMessage} from '../types.js';
import {VirtualConversation} from './VirtualConversation.js';

const pause=(ms=60)=>new Promise(resolve=>setTimeout(resolve,ms));
// Explicit preview toggles animate through a clipped viewport. Scroll only
// after the virtual reader has committed the new document extent.
async function waitForExtent(view:ScrollBoxHandle, ready:(height:number)=>boolean) {
 const deadline=performance.now()+1600;
 while(!ready(view.getScrollHeight()) && performance.now()<deadline) await pause(20);
 expect(ready(view.getScrollHeight())).toBe(true);
}
const messages:ChatMessage[]=Array.from({length:300},(_,index)=>({role:'user',content:`OLD PROMPT ${index}`,message_id:`u${index}`,timestamp:'now'}));
const outcome:ChatMessage={role:'assistant',message_id:'result',turn_id:'latest',status:'completed',timestamp:'now',content:'FINAL ANSWER',
 activity:[{kind:'progress',text:'Saved public report',visibility:'public'},{kind:'tool',toolIndex:0}],
 tools:[{tool_call_id:'call1',process_id:'p',tool_name:'read_file',target:'source.txt',state:'completed',allowed:true,status_label:'OK',timestamp:'now',duration_ms:1,
 result_text:Array.from({length:100},(_,i)=>`SAVED FILE LINE ${i}`).join('\n')}]};
const history=[...messages,{role:'user',content:'LATEST PROMPT',message_id:'latest',turn_id:'latest',timestamp:'now'} as ChatMessage,outcome];

function fixture(initial:ChatMessage[]=history){
 const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
 const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:true,columns:90,rows:18});stdout.on('data',()=>{});
 const stderr:any=new PassThrough();stderr.on('data',()=>{});const scroll=createRef<ScrollBoxHandle>();
 function Reader({items}:{items:ChatMessage[]}){const {columns,rows}=useTerminalSize();return <InputProvider><LanguageContext.Provider value='en'>
  <Box width='100%' height={rows||18} flexDirection='column'><VirtualConversation messages={items} streaming={null} contentWidth={(columns||90)-4} scrollRef={scroll}/></Box>
 </LanguageContext.Provider></InputProvider>;}
 const root=renderSync(<Reader items={initial}/>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 const ink:any=instances.get(stdout);ink.setAltScreenActive(true);ink.onRender();
 const lines=()=>{const s=ink.frontFrame.screen;return Array.from({length:s.height},(_,y)=>Array.from({length:s.width},(_,x)=>cellAt(s,x,y)?.char||' ').join(''));};
 return {scroll,stdin,stdout,lines,ink,rerender:(items:ChatMessage[])=>root.rerender(<Reader items={items}/>),
  async click(label:string){const frame=lines(),row=frame.findIndex(line=>line.includes(label));expect(row).toBeGreaterThanOrEqual(0);
   const col=frame[row]!.indexOf(label);expect(col).toBeGreaterThanOrEqual(0);
   stdin.write(`\x1b[<0;${col+1};${row+1}M\x1b[<0;${col+1};${row+1}m`);await pause();return row;},
  close(){root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}};
}

test('asynchronously loaded history starts at latest; polling and resize respect a manual reading position',async()=>{
 const io=fixture([]);try{
  await pause();io.rerender(history);await pause(160);expect(io.lines().join('\n')).toContain('FINAL ANSWER');
  io.scroll.current!.scrollTo(0);await pause(160);expect(io.lines().join('\n')).toContain('OLD PROMPT 0');
  io.rerender([...history]);await pause();io.stdout.columns=55;io.stdout.rows=14;io.stdout.emit('resize');await pause(160);
  expect(io.scroll.current!.isSticky()).toBe(false);expect(io.lines().join('\n')).toContain('OLD PROMPT 0');
 }finally{io.close();}
});

test('opening a fully visible result keeps later turns in view without moving a scrolled reader',async()=>{
 const first=history.slice(-2);
 const more:ChatMessage[]=[{role:"user",content:"NEXT REQUEST",timestamp:"now",turn_id:"next",message_id:"new-user"},
  {role:"assistant",content:Array.from({length:40},(_,i)=>"Next reply "+i).join("\n"),timestamp:"now",
   status:"completed",turn_id:"next",message_id:"new-reply"}];
 const io=fixture(first);
 try{
  io.stdout.rows=32;io.stdout.emit('resize');await pause(150);
  await io.click("Completed");await pause(320);
  const view=io.scroll.current!;
  expect(io.lines().join("\n")).toContain("SAVED FILE LINE 0");
  expect(view.getScrollHeight()).toBeLessThanOrEqual(view.getViewportHeight());
  io.rerender([...first,more[0]!]);await pause();
  io.rerender([...first,...more]);await pause(200);
  expect(io.lines().join("\n")).toContain("Next reply 39");
  view.scrollTo(0);await pause(160);expect(io.lines().join("\n")).toContain("SAVED FILE LINE 0");
  io.rerender([...first,...more,{role:"user",turn_id:"last",message_id:"last",timestamp:"now",content:"Later user"}]);await pause(160);
  expect(view.isSticky()).toBe(false);
  expect(io.lines().join("\n")).toContain("SAVED FILE LINE 0");
 }finally{io.close();}
});

test('a jump on the first full paint keeps the expanded result in the virtual window',async()=>{
 const later:ChatMessage[]=Array.from({length:20},(_,i)=>({
  role:'user',content:`LATER PROMPT ${i}`,message_id:`later-${i}`,timestamp:'now',
 }));
 const io=fixture([...history,...later]);
 let stop:undefined|(()=>void);
 try{
  await pause(150);
  const view=io.scroll.current!;
  for(let i=0;i<16&&!io.lines().some(line=>line.includes('Completed'));i++){
   view.scrollBy(-6);await pause();
  }
  await io.click('Completed');
  const initial=view.getScrollHeight();
  let jumped=false;
  stop=view.subscribeMetrics(()=>{
   if(jumped || view.getScrollHeight()<initial+90)return;
   const title=io.lines().findIndex(line=>line.includes('read_file'));
   if(title<0)return;
   jumped=true;
   view.scrollTo(view.getRenderedScrollTop()+title-view.getViewportTop()+90);
  });
  await io.click('SAVED FILE LINE 0');
  await waitForExtent(view,()=>jumped);
  await pause(180);
  expect(io.lines().join('\n')).toContain('SAVED FILE LINE 99');
  expect(view.getScrollHeight()).toBeGreaterThanOrEqual(initial+90);
 }finally{stop?.();io.close();}
});

test('Escape restores the tool title when a long result closes in the middle of history',async()=>{
 const later:ChatMessage[]=Array.from({length:20},(_,index)=>({
  role:'user',content:`LATER PROMPT ${index}`,message_id:`later-${index}`,timestamp:'now',
 }));
 const io=fixture([...history,...later]);
 try{
  await pause(150);
  const view=io.scroll.current!;
  for(let i=0;i<16&&!io.lines().some(line=>line.includes('Completed'));i++){
   view.scrollBy(-6);await pause();
  }
  await io.click('Completed');
  const previewHeight=view.getScrollHeight();
  await io.click('SAVED FILE LINE 0');
  await waitForExtent(view,height=>height>=previewHeight+90);
  const row=io.lines().findIndex(line=>line.includes('read_file'));
  expect(row).toBeGreaterThanOrEqual(0);
  view.scrollTo(view.getRenderedScrollTop()+row-view.getViewportTop()+90);
  await pause(180);
  const frame=io.lines();
  const end=frame.findIndex(line=>line.includes('SAVED FILE LINE 99'));
  expect(end).toBeGreaterThanOrEqual(0);
  expect(frame.join('\n')).not.toContain('read_file');
  const col=frame[end]!.indexOf('SAVED FILE LINE 99');
  io.stdin.write(`\x1b[<35;${col+1};${end+1}M`);await pause();
  io.stdin.write('\x1b');await pause(180);
  expect(io.lines().join('\n')).toContain('read_file');
  expect(io.lines().join('\n')).not.toContain('SAVED FILE LINE 99');
 }finally{io.close();}
});

for(const status of ['completed','failed'])test(`long ${status} reader retains choices through reflow, virtual eviction and repeated toggles`,async()=>{
 const io=fixture([...history.slice(0,-1),{...outcome,status}]);const label=status==='failed'?'Failed':'Completed';try{
  await pause(150);const headerRow=await io.click(label);
  expect(io.lines().findIndex(line=>line.includes(label))).toBeLessThanOrEqual(headerRow);
  io.scroll.current!.scrollBy(5);await pause();
  const toolOffset=io.scroll.current!.getRenderedScrollTop();
  expect(io.lines().join('\n')).toContain('read_file');await io.click('SAVED FILE LINE 0');
  expect(io.lines().join('\n')).toContain('SAVED FILE LINE 0');
  io.stdout.columns=55;io.stdout.rows=22;io.stdout.emit('resize');await pause(180);
  io.scroll.current!.scrollToBottom();await pause();
  expect(io.lines().join('\n')).toContain('SAVED FILE LINE 99');
  io.scroll.current!.scrollTo(0);await pause(120);expect(io.lines().join('\n')).toContain('OLD PROMPT 0');
  io.scroll.current!.scrollToBottom();await pause(180);
  expect(io.lines().join('\n')).toContain('SAVED FILE LINE 99');
  const fullHeight=io.scroll.current!.getScrollHeight();
  for(let index=0;index<6;index++){
   io.scroll.current!.scrollTo(toolOffset);await pause();
   await io.click('SAVED FILE LINE 0');
   await waitForExtent(io.scroll.current!,height=>index%2===1 ? height===fullHeight : height<=fullHeight-90);
   io.scroll.current!.scrollToBottom();await pause();
   expect(io.lines().join('\n')).toContain(index%2===1?'SAVED FILE LINE 99':'SAVED FILE LINE 0');
  }
 }finally{io.close();}
});
