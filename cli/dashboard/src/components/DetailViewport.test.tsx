import React,{createRef,useEffect,useState} from "react";
import {expect,test} from "bun:test";
import chalk from "chalk";
import {PassThrough} from "node:stream";
import {Box,Text,ScrollBox,renderSync,getElementRect,type DOMElement,type ScrollBoxHandle} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {InputProvider} from "../input/runtime.js";
import {ContentViewport,useContentViewport} from "../ui/ContentViewport.js";
import {DetailViewport} from "./DetailViewport.js";
import {TraceSourceText} from "./TraceSourceText.js";
import {ToolCallDisplay} from "./ToolCallDisplay.js";
import {geometry} from "../theme/tokens.js";
import {RequestContextRow} from "./RequestContextRow.js";
import {StageReport} from './StageReport.js';
import {TurnTimeline} from './TurnTimeline.js';
import {traceBodyReader} from "../chat/traceSource.js";
import {useManagedInput,useScrollInput} from "../input/runtime.js";
const wait=(ms=70)=>new Promise(resolve=>setTimeout(resolve,ms));
const collect=(node:any):any[]=>[node,...(node.childNodes||[]).flatMap(collect)];
const nodeText=(node:any):string=>node.nodeValue??(node.childNodes||[]).map(nodeText).join('');
async function clickAction(io:any,label:string){
 const node=collect(io.ink.rootNode).find(n=>n.attributes?.clickMode==='action'&&nodeText(n).includes(label));
 expect(node).toBeDefined();const r=getElementRect(node)!;
 io.stdin.write(`\x1b[<0;${r.x+1};${r.y+1}M\x1b[<0;${r.x+1};${r.y+1}m`);await wait(180);
}
async function clickText(io:ReturnType<typeof terminal>,label:string){
 const frame=io.frame(),row=frame.findIndex(line=>line.includes(label));
 expect(row).toBeGreaterThanOrEqual(0);
 const col=frame[row]!.indexOf(label);
 io.stdin.write(`\x1b[<0;${col+1};${row+1}M\x1b[<0;${col+1};${row+1}m`);
 await wait(230);
}
function terminal(element:React.ReactNode,width=90){
 const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
 const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:true,columns:width,rows:26});stdout.on("data",()=>{});
 const stderr:any=new PassThrough();stderr.on("data",()=>{});
 const root=renderSync(<InputProvider>{element}</InputProvider>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
 const ink:any=instances.get(stdout);ink.setAltScreenActive(true);ink.onRender();
 return {stdin,ink,rerender(element:React.ReactNode){root.rerender(<InputProvider>{element}</InputProvider>);},frame(){const s=ink.frontFrame.screen;return Array.from({length:s.height},(_,y)=>Array.from({length:s.width},(_,x)=>cellAt(s,x,y)?.char||" ").join(""));},
  close(){root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}};
}
test("an open detail grows from its loading row to the full short asynchronous result",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 let finish!:()=>void;
 const loaded=new Promise<void>(resolve=>{finish=resolve;});
 function Body(){
  const [ready,setReady]=useState(false);
  useEffect(()=>{void loaded.then(()=>setReady(true));},[]);
  return ready ? <><Text>RESULT START</Text><Text>RESULT MIDDLE</Text><Text>RESULT END</Text></>
   : <Text>LOADING SAVED RESULT</Text>;
 }
 const io=terminal(<Box width={90} height={24} flexDirection="column"><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   <DetailViewport framed={false} surface="tool" onClose={()=>{}}><Body/></DetailViewport>
   <Text>FOLLOWING RECORD</Text>
  </ScrollBox>
 </ContentViewport></Box>);
 try{
  await wait();expect(io.frame()[0]).toContain("LOADING SAVED RESULT");
  expect(io.frame()[1]).toContain("FOLLOWING RECORD");
  finish();await wait(180);
  const [first,middle,last,following]=io.frame();
  expect(first).toContain("RESULT START");
  expect(middle).toContain("RESULT MIDDLE");
  expect(last).toContain("RESULT END");
  expect(following).toContain("FOLLOWING RECORD");
 }finally{io.close();}
});
test("a detail passes the wheel to the conversation only when its entire body fits",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const cap=5;
 function Fixture({lines}:{lines:number}){
  useScrollInput(outer);
  return <Box width={90} height={24} flexDirection="column"><ContentViewport scrollRef={outer}>
   <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
    <Box height={12} flexShrink={0}><Text>EARLIER RECORD</Text></Box>
    <DetailViewport framed={false} maxRows={cap}>
     <Text>{Array.from({length:lines},(_,index)=>`DETAIL LINE ${index}`).join("\n")}</Text>
    </DetailViewport>
    <Box height={45} flexShrink={0}><Text>FOLLOWING RECORD</Text></Box>
   </ScrollBox>
  </ContentViewport></Box>;
 }
 const io=terminal(<Fixture lines={cap}/>);
 try{
  outer.current!.scrollTo(6);await wait();
  const row=io.frame().findIndex(line=>line.includes("DETAIL LINE 1"));
  expect(row).toBeGreaterThan(0);
  const wheel=async(direction:number)=>{io.stdin.write(`\x1b[<${direction};2;${row+1}M`);await wait();};
  io.stdin.write(`\x1b[<35;2;${row+1}M`);await wait(20);
  await wheel(65);
  expect(outer.current!.getScrollTop()).toBe(9);
  expect(io.frame()[row]).toContain("DETAIL LINE 4");
  await wheel(64);
  expect(outer.current!.getScrollTop()).toBe(6);
  expect(io.frame()[row]).toContain("DETAIL LINE 1");

  io.stdin.write("\x1b[6~");await wait();
  expect(outer.current!.getScrollTop()).toBe(16);
  io.stdin.write("\x1b[5~");await wait();
  expect(outer.current!.getScrollTop()).toBe(6);
  io.rerender(<Fixture lines={cap+1}/>);await wait();
  await wheel(65);
  expect(io.frame()[row]).toContain("DETAIL LINE 2");
  await wheel(65);
  expect(outer.current!.getScrollTop()).toBe(6);
  expect(io.frame()[row]).toContain("DETAIL LINE 2");
  await wheel(64);await wheel(64);
  expect(outer.current!.getScrollTop()).toBe(6);
  expect(io.frame()[row]).toContain("DETAIL LINE 1");

  io.rerender(<Fixture lines={2}/>);await wait();
  await wheel(64);
  expect(outer.current!.getScrollTop()).toBe(3);
 }finally{io.close();}
});

test("batched wheel events retain the entire pending movement in a capped tool result",async()=>{
 const outer=createRef<ScrollBoxHandle>(),bounds=createRef<DOMElement>();
 const rows=Array.from({length:54},(_,i)=>"FILE LINE "+String(i).padStart(2,"0"));
 function Fixture({extra=0}:{extra?:number}) {
  useScrollInput(outer);
  return <Box width={90} height={24} flexDirection="column">
   <ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
    <Text>OUTER START</Text><Box ref={bounds} flexDirection="column" flexShrink={0}>
     <DetailViewport surface="tool" framed={false} mode="preview" maxRows={8}>
      <Text>{[...rows,...(extra?["APPENDED"]:[])].join("\n")}</Text>
     </DetailViewport>
    </Box><Box height={50} flexShrink={0}><Text>MORE</Text></Box>
   </ScrollBox></ContentViewport>
  </Box>;
 }
 const io=terminal(<Fixture/>);
 try {
  await wait(150);
  const r=getElementRect(bounds.current!)!;
  const tick=(code:number)=>"\x1b[<"+code+";"+(Math.floor(r.x)+4)+";"+(Math.floor(r.y)+2)+"M";
  const file=()=>io.frame().filter(line=>line.includes("FILE LINE")).map(line=>line.trim());
  expect(file()).toEqual(rows.slice(0,8));
  io.stdin.write(tick(65).repeat(17));await wait(360);
  expect(file()).toEqual(rows.slice(-8));
  expect(outer.current!.getScrollTop()).toBe(0);
  io.stdin.write(tick(65).repeat(2)+tick(64));await wait(160);
  expect(file()).toEqual(rows.slice(-11,-3));
  io.stdin.write(tick(65));await wait(160);
  io.rerender(<Fixture extra={1}/>);await wait(190);
  expect(io.frame().join("\n")).toContain("APPENDED");
  expect(outer.current!.getScrollTop()).toBe(0);
 } finally {io.close();}
});

test("detail retains wheel and keyboard scrolling at the boundary until focus returns outside",async()=>{
 const outer=createRef<ScrollBoxHandle>(),bounds=createRef<DOMElement>();let inner:ScrollBoxHandle|null=null,closed=0;
 const original=Array.from({length:16000},(_,index)=>"SOURCE "+index+" 原文 👩‍💻 e\u0301").join("\n")+"\nSOURCE ORIGINAL END";
 const points=Array.from(original),requests:any[]=[];
 const client:any={async callTool(_name:string,args:any){requests.push(args);
  const end=Math.min(points.length,args.offset+8192);
  return {detail:{representation:"trace_record_source_page",source_index:0,offset:args.offset,next_offset:end,
   total_chars:points.length,has_more:end<points.length,text:points.slice(args.offset,end).join(""),
   before:points.slice(Math.max(0,args.offset-64),args.offset).join(""),after:points.slice(end,end+64).join("")}};
 }};
 const read=traceBodyReader(client,"fixture","turn");
 function Capture(){const value=useContentViewport();useEffect(()=>{inner=value!.current;});return null;}
 function Fixture(){useScrollInput(outer);return <Box width={90} height={24} flexDirection="column">
  <ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   <Text>OUTER PREFIX</Text><Box ref={bounds} flexDirection="column" flexShrink={0}>
    <DetailViewport onClose={()=>closed++}>
     {bodyWidth=><><Capture/><TraceSourceText reference="immutable" index={0} totalChars={points.length} read={read.recordSource!} width={bodyWidth}/></>}
    </DetailViewport>
   </Box><Box height={50} flexShrink={0}><Text>OUTER FOLLOWING</Text></Box>
  </ScrollBox></ContentViewport></Box>;}
 const io=terminal(<Fixture/>);
 try{
  await wait(150);expect(inner).not.toBeNull();expect(inner!.getViewportHeight()).toBeLessThanOrEqual(8);
  expect(requests.length).toBeGreaterThan(0);expect(requests.length).toBeLessThan(8);
  const wheel=async(direction:number)=>{const r=getElementRect(bounds.current!)!;
   io.stdin.write("\x1b[<"+direction+";"+(Math.floor(r.x)+2)+";"+(Math.floor(r.y)+2)+"M");await wait();};
  await wheel(65);expect(inner!.getScrollTop()).toBeGreaterThan(0);expect(outer.current!.getScrollTop()).toBe(0);
  inner!.scrollToBottom();await wait(220);
  expect(io.frame().join("\n")).toContain("SOURCE ORIGINAL END");
  expect(requests.length).toBeLessThan(12);
  const end = inner!.getScrollTop();
  inner!.scrollTo(end - 1);await wait();
  await wheel(65);expect(inner!.getScrollTop()).toBe(end);
  for(let tick=0;tick<3;tick++)await wheel(65);
  expect(outer.current!.getScrollTop()).toBe(0);
  const r=getElementRect(bounds.current!)!;
  io.stdin.write("\x1b[<35;"+(Math.floor(r.x)+2)+";"+(Math.floor(r.y)+2)+"M");await wait(20);
  io.stdin.write("\x1b[6~");await wait();
  expect(outer.current!.getScrollTop()).toBe(0);
  io.stdin.write("\x1b[<35;2;1M\x1b[<65;2;1M");await wait();
  expect(outer.current!.getScrollTop()).toBeGreaterThan(0);
  expect(inner!.getScrollTop()).toBe(end);
  outer.current!.scrollTo(0);await wait();
  const returned=getElementRect(bounds.current!)!;
  io.stdin.write("\x1b[<35;"+(Math.floor(returned.x)+2)+";"+(Math.floor(returned.y)+2)+"M");await wait(20);
  io.stdin.write("\x1b");await wait();expect(closed).toBe(1);
  outer.current!.scrollTo(0);inner!.scrollTo(0);await wait();
  const entry=getElementRect(bounds.current!)!;
  io.stdin.write("\x1b[<35;"+(Math.floor(entry.x)+2)+";"+(Math.floor(entry.y)+2)+"M");await wait(20);
  // Typing gives keyboard navigation back to the original conversation owner.
  io.stdin.write("a\x1b[6~");await wait();
  expect(inner!.getScrollTop()).toBe(0);expect(outer.current!.getScrollTop()).toBeGreaterThan(0);
  expect(collect(io.ink.rootNode).length).toBeLessThan(160);
 }finally{io.close();}
});

test("wheel scrolling repaints all visible rows of a partially clipped injected source",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const original=Array.from({length:500},(_,index)=>`PROMPT ROW ${index} source text`).join("\n");
 const points=[...original];
 const read=traceBodyReader({async callTool(_name:string,args:any){
  if(args.view==="input_sources")return {detail:{representation:"canonical_provider_input_sources",
   input_provenance:{schema_version:1,sources:[{message_index:0,sections:[{name:"Example source",version:"saved"}]}]}}};
  const end=Math.min(points.length,args.offset+8192);
  return {detail:{representation:"canonical_provider_input_source_page",source_index:0,offset:args.offset,next_offset:end,
   total_chars:points.length,has_more:end<points.length,text:points.slice(args.offset,end).join("")}};
 }} as any,"fixture","turn");
 const io=terminal(<Box width={90} height={22} flexDirection="column"><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   <Box height={3} flexShrink={0}><Text>PREFIX</Text></Box>
   <RequestContextRow request={{event:"provider_request_started",detail_ref:"example"}} readBody={read} width={88}/>
   <Box height={30} flexShrink={0}><Text>FOLLOWING RECORD</Text></Box>
  </ScrollBox>
  <Text>FIXED FOOTER</Text>
 </ContentViewport></Box>);
 const shown=()=>io.frame().flatMap(line=>[...line.matchAll(/PROMPT ROW (\d+)/g)].map(match=>Number(match[1])));
 try{
  await wait();await clickAction(io,"Injected context");await clickAction(io,"Example source");
  outer.current!.scrollTo(12);await wait(160);
  const before=shown();
  expect(before.length).toBeGreaterThan(5);
  for(const direction of [65,65,64]){
   const expected=shown().map(value=>value+(direction===65?3:-3));
   io.stdin.write(`\x1b[<${direction};20;3M`);await wait(120);
   expect(shown()).toEqual(expected);
   expect(outer.current!.getScrollTop()).toBe(12);
   expect(io.frame().join("\n")).toContain("FIXED FOOTER");
  }
 }finally{io.close();}
});

for(const width of [34,90])test(`framed details fit the physical parent and preserve the first and last line (${width})`,async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const io=terminal(<Box width={width} height={10} flexDirection="column"><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexGrow={1} flexDirection="column">
   <Text>TOOL HEADER</Text><Box paddingLeft={2} flexDirection="column" flexShrink={0}>
    <DetailViewport onClose={()=>{}} width={90}>{bodyWidth=><Box width={bodyWidth} flexDirection="column" flexShrink={0}>
     {Array.from({length:100},(_,index)=><Text key={index}>{index===99?'ORIGINAL LAST LINE':`ORIGINAL LINE ${index}`}</Text>)}
    </Box>}</DetailViewport>
   </Box><Text>FOLLOWING ANSWER</Text>
  </ScrollBox></ContentViewport></Box>,width);
 try{
  await wait();
  const frame=collect(io.ink.rootNode).find(node=>node.style?.borderStyle==='single');
  const rect=getElementRect(frame)!;
  expect(rect.x+rect.width).toBeLessThanOrEqual(width);
  expect(io.frame().join('\n')).toContain('ORIGINAL LINE 0');
  const corners=()=>io.frame().filter(line=>line.includes('┐')||line.includes('┘'));
  expect(corners()).toHaveLength(2);
  expect(corners().every(line=>line.trimEnd().endsWith('┐')||line.trimEnd().endsWith('┘'))).toBe(true);
  io.stdin.write(`\x1b[<35;${Math.floor(rect.x)+2};${Math.floor(rect.y)+2}M`);await wait(20);
  io.stdin.write('\x1b[F');await wait();
  expect(io.frame().join('\n')).toContain('ORIGINAL LAST LINE');
  expect(io.frame().join('\n')).toContain('FOLLOWING ANSWER');
  expect(outer.current!.getScrollTop()).toBe(0);
 }finally{io.close();}
});

test('a large unframed context source list stays virtual without eager source reads',async()=>{
 const outer=createRef<ScrollBoxHandle>(),calls:any[]=[];
 const client:any={async callTool(_name:string,args:any){calls.push(args);
  expect(args.view).toBe('input_sources');
  return {detail:{representation:'canonical_provider_input_sources',input_provenance:{schema_version:1,
   sources:Array.from({length:200},(_,index)=>({message_index:index,sections:[{name:'source-'+index,version:'saved'}]}))}}};
 }};
 const read=traceBodyReader(client,'fixture','turn');
 const io=terminal(<Box width={90} height={24}><ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexGrow={1} flexDirection='column'>
  <RequestContextRow request={{event:'provider_request_started',detail_ref:'saved'}} readBody={read} width={86}/>
 </ScrollBox></ContentViewport></Box>);
 try{
  await wait();expect(calls).toHaveLength(0);
  const action=collect(io.ink.rootNode).find(node=>node.attributes?.clickMode==='action'&&node._eventHandlers?.onClick);
  const rect=getElementRect(action)!;
  io.stdin.write(`\x1b[<0;${rect.x+1};${rect.y+1}M\x1b[<0;${rect.x+1};${rect.y+1}m`);await wait(300);
  expect(calls).toHaveLength(1);
  const windows=collect(io.ink.rootNode).filter(node=>node.style?.borderStyle==='single');
  expect(windows).toHaveLength(0);
  outer.current!.scrollToBottom();await wait(180);
  expect(io.frame().join('\n')).toContain('source-199');expect(calls).toHaveLength(1);
  expect(outer.current!.getScrollTop()).toBeGreaterThan(0);expect(collect(io.ink.rootNode).length).toBeLessThan(500);
 }finally{io.close();}
});
test("read_file previews recorded text inside its background and opens by clicking that text",async()=>{
 const outer=createRef<ScrollBoxHandle>(),requests:any[]=[];
 const content="const exact_original = '文件正文';\n".repeat(5000)+"EXACT FILE END";
 const points=Array.from(content);
 const client:any={async callTool(_name:string,args:any){requests.push(args);
  if(args.view==="record_sources")return {detail:{representation:"trace_record_sources",dashboard:true,sources:[{source_index:0,kind:"content",total_chars:points.length}]}};
  expect(args.view).toBe("record_source");
  const end=Math.min(points.length,args.offset+8192);
  return {detail:{representation:"trace_record_source_page",source_index:0,offset:args.offset,next_offset:end,total_chars:points.length,
   has_more:end<points.length,text:points.slice(args.offset,end).join(""),before:points.slice(Math.max(0,args.offset-64),args.offset).join(""),after:points.slice(end,end+64).join("")}};
 }};
 const read=traceBodyReader(client,"fixture","turn");
 const previous=chalk.level;chalk.level=3;
 const io=terminal(<Box width={90} height={24} flexDirection="column"><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   <ToolCallDisplay tool={{tool_name:"read_file",tool_call_id:"read",target:"",argument_preview:{version:1,path:"src/file.ts",offset:10,limit:20},
    detail_ref:"saved",allowed:true,status_label:"OK",duration_ms:11,timestamp:""}} width={86} readBody={read}/>
  </ScrollBox></ContentViewport></Box>);
 try{
  await wait(180);expect(requests.length).toBeGreaterThan(0);
  const row=io.frame().findIndex(line=>line.includes("read_file")),col=io.frame()[row]!.indexOf("read_file");
  expect(io.frame()[row]).toContain("read_file(src/file.ts:11–30)");
  const windows=()=>collect(io.ink.rootNode).filter(n=>n.style?.overflowY==="scroll").length;
  expect(windows()).toBe(2);
  await clickText(io,"read_file");
  expect(windows()).toBe(2);
  await clickText(io,"const exact_original");
  expect(windows()).toBe(1);
  const frame=io.frame(),screen=frame.join("\n");expect(screen).toContain("exact_original");
  const guideRow=frame.findIndex(line=>line.includes("└"));
  const bodyRow=frame.findIndex(line=>line.includes("exact_original"));
  const guide = col + geometry.record.indent;
  expect(frame[guideRow]!.indexOf("└")).toBe(guide);
  const background = (x:number,y:number) => {
   const cell=cellAt(io.ink.frontFrame.screen,x,y)!;
   return io.ink.stylePool.get(cell.styleId).find((style:any)=>style.code.startsWith("\x1b[48;"))?.code;
  };
  const panelStart = guide + geometry.record.indent;
  const panel = background(panelStart,bodyRow);
  expect(panel).toBeDefined();
  expect(background(frame[bodyRow]!.indexOf("exact_original"),bodyRow)).toBe(panel);
  expect(background(80,bodyRow)).toBe(panel);
  expect(background(col,row)).toBeUndefined();
  for (let x=col;x<panelStart;x++) expect(background(x,guideRow)).toBeUndefined();
  expect(frame[bodyRow]!.indexOf("const exact_original")).toBe(panelStart + geometry.record.toolDetailPaddingX);
  expect(screen).not.toContain("Arguments");expect(screen).not.toContain('"content"');
  expect(requests.every(request=>request.view==="record_sources"||request.view==="record_source")).toBe(true);
  expect(requests.length).toBeLessThan(8);
  // The reading action must still allow dragging over the full body.
  const start=frame[bodyRow]!.indexOf("const exact_original");
  io.stdin.write(`\x1b[<0;${start+1};${bodyRow+1}M\x1b[<32;${start+8};${bodyRow+1}M\x1b[<0;${start+8};${bodyRow+1}m`);
  await wait();
  expect(windows()).toBe(1);
 }finally{io.close();chalk.level=previous;}
});

test("a newly exposed saved preview starts reading even when its parent metrics do not change",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const draw=(opened:boolean)=><Box width={90} height={24}><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   {opened ? <DetailViewport mode="preview" surface="tool" framed={false} deferRead>
    {(_width,visible)=><Text>{visible?"VISIBLE BODY":"WAITING FOR PAINT"}</Text>}
   </DetailViewport> : <Text>CLOSED</Text>}
  </ScrollBox>
 </ContentViewport></Box>;
 const io=terminal(draw(false));
 try{
  const stop=outer.current!.subscribeMetrics(()=>{});
  await wait(100);
  const height=outer.current!.getScrollHeight();
  // Production paint is throttled; unlike test mode it may follow layout effects.
  const immediate=io.ink.rootNode.onImmediateRender;
  io.ink.rootNode.onImmediateRender=()=>{};
  try{io.rerender(draw(true));await wait(40);}
  finally{io.ink.rootNode.onImmediateRender=immediate;}
  io.ink.onRender();await wait(180);
  expect(outer.current!.getScrollHeight()).toBe(height);
  expect(io.frame().join("\n")).toContain("VISIBLE BODY");
  stop();
 }finally{io.close();}
});

test("a saved tool preview waits for its visible viewport before reading the original",async()=>{
 const outer=createRef<ScrollBoxHandle>(),views:string[]=[];
 const original="ORIGINAL VISIBLE RESULT";
 const read=traceBodyReader({async callTool(_name:string,args:any){
  views.push(args.view);
  if(args.view==="record_sources")return {detail:{representation:"trace_record_sources",dashboard:true,
   sources:[{source_index:0,kind:"content",total_chars:original.length}]}};
  return {detail:{representation:"trace_record_source_page",source_index:0,total_chars:original.length,
   offset:0,next_offset:original.length,has_more:false,text:original}};
 }} as any,"fixture","turn");
 const io=terminal(<Box width={90} height={24}><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
   <Box height={70} flexShrink={0}><Text>EARLIER CONVERSATION</Text></Box>
   <ToolCallDisplay tool={{tool_name:"read_file",tool_call_id:"visible",target:"",allowed:true,state:"completed",
    status_label:"",timestamp:"",duration_ms:0,detail_ref:"saved"}} readBody={read}/>
  </ScrollBox>
 </ContentViewport></Box>);
 try{
  await wait(160);expect(views).toEqual([]);
  outer.current!.scrollToBottom();await wait(200);
  expect(io.frame().join("\n")).toContain(original);
  expect(views).toEqual(["record_sources","record_source"]);
  const window=collect(io.ink.rootNode).filter(node=>node.style?.overflowY==="scroll").at(-1);
  const frame=io.frame();
  await clickText(io,original);
  expect(collect(io.ink.rootNode).filter(node=>node.style?.overflowY==="scroll").at(-1)===window).toBe(true);
  expect(io.frame()).toEqual(frame);
  expect(views).toEqual(["record_sources","record_source"]);
 }finally{io.close();}
});

test("tool text that fits the row limit opens only after wrapping creates overflow",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const output=["READABLE START "+"x".repeat(55),...Array.from({length:6},(_,i)=>`ROW ${i}`),"READABLE END"].join("\n");
 const tool={tool_name:"read_file",tool_call_id:"wrapping",target:"",allowed:true,state:"completed" as const,
  status_label:"",timestamp:"",duration_ms:0,source_text:output};
 const draw=(width:number)=><Box width={width} height={24}><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexGrow={1} flexDirection="column">
   <ToolCallDisplay tool={tool} width={width}/>
   <Text>FOLLOWING RECORD</Text>
  </ScrollBox>
 </ContentViewport></Box>;
 const io=terminal(draw(90));
 const windows=()=>collect(io.ink.rootNode).filter(node=>node.style?.overflowY==="scroll");
 const screen=()=>io.frame().join("\n");
 const canClickStart=()=>{
  const frame=io.frame(),row=frame.findIndex(line=>line.includes("READABLE START"));
  expect(row).toBeGreaterThanOrEqual(0);
  return io.ink.isActionAt(frame[row]!.indexOf("READABLE START"),row);
 };
 try{
  await wait();expect(screen()).toContain("READABLE END");
  expect(windows().at(-1).yogaNode.getComputedHeight()).toBe(geometry.record.detailMaxRows);
  const frame=io.frame(),window=windows().at(-1);
  expect(canClickStart()).toBe(false);
  await clickText(io,"READABLE START");
  expect(windows().at(-1)===window).toBe(true);expect(io.frame()).toEqual(frame);
  io.rerender(draw(42));await wait();
  expect(screen()).not.toContain("READABLE END");
  expect(canClickStart()).toBe(true);
  await clickText(io,"READABLE START");
  expect(windows()).toHaveLength(1);expect(screen()).toContain("READABLE END");
  await clickText(io,"READABLE START");
  expect(windows()).toHaveLength(2);expect(screen()).not.toContain("READABLE END");
  io.rerender(draw(90));await wait();
  const fitted=io.frame(),preview=windows().at(-1);
  expect(canClickStart()).toBe(false);
  await clickText(io,"READABLE START");
  expect(windows().at(-1)===preview).toBe(true);expect(io.frame()).toEqual(fitted);
 }finally{io.close();}
});

test("a capped detail opens and closes through intermediate heights without remounting its body",async()=>{
 const outer=createRef<ScrollBoxHandle>();
 let mounts=0;
 function Body(){
  useEffect(()=>{mounts++;},[]);
  return <Text>{Array.from({length:17},(_,index)=>`ANIMATED LINE ${index}`).join("\n")}</Text>;
 }
 function Fixture(){
  const [full,setFull]=useState(false);
  return <Box width={90} height={24}><ContentViewport scrollRef={outer}>
   <ScrollBox ref={outer} flexDirection="column" flexGrow={1}>
    <DetailViewport framed={false} mode={full?"full":"preview"} onToggleReading={()=>setFull(value=>!value)}>
     <Body/>
    </DetailViewport>
    <Text>FOLLOWING RECORD</Text>
   </ScrollBox>
  </ContentViewport></Box>;
 }
 const io=terminal(<Fixture/>);
 const following=()=>io.frame().findIndex(line=>line.includes("FOLLOWING RECORD"));
 const transition=async()=>{
  const click=clickText(io,"ANIMATED LINE 0");
  const frames:number[]=[];
  for(let i=0;i<20;i++){await wait(12);frames.push(following());}
  await click;
  return frames;
 };
 try{
  await wait();
  const cap=geometry.record.detailMaxRows;
  expect(following()).toBe(cap);
  const opening=await transition();
  expect(opening.some(row=>row>cap && row<17)).toBe(true);
  expect(following()).toBe(17);
  const closing=await transition();
  expect(closing.some(row=>row>cap && row<17)).toBe(true);
  expect(following()).toBe(cap);
  expect(mounts).toBe(1);
 }finally{io.close();}
});

test('context sources have independent framed windows and closing one keeps the list and sibling open',async()=>{
 const outer=createRef<ScrollBoxHandle>(),calls:any[]=[];
 const content=Array.from({length:1000},(_,i)=>`original line ${i}`).join('\n')+'\nSOURCE END';
 const points=Array.from(content);
 const client:any={async callTool(_name:string,args:any){calls.push(args);
  if(args.view==='input_sources')return {detail:{representation:'canonical_provider_input_sources',input_provenance:{schema_version:1,
   sources:[0,1].map(i=>({message_index:i,sections:[{name:'part-'+i,version:'v1'}]}))}}};
  const end=Math.min(points.length,args.offset+8192);return {detail:{representation:'canonical_provider_input_source_page',
   source_index:args.source_index,offset:args.offset,next_offset:end,total_chars:points.length,has_more:end<points.length,text:points.slice(args.offset,end).join('')}};
 }};
 const read=traceBodyReader(client,'fixture','turn');
 const io=terminal(<Box width={90} height={50}><ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexDirection='column' flexGrow={1}>
  <RequestContextRow request={{event:'provider_request_started',detail_ref:'saved'}} readBody={read} width={86}/>
 </ScrollBox></ContentViewport></Box>);
 try{
  await wait();await clickAction(io,'Injected context');expect(calls).toHaveLength(1);
  await clickAction(io,'part-0');await clickAction(io,'part-1');
  const frames=collect(io.ink.rootNode).filter(n=>n.style?.borderStyle==='single');expect(frames).toHaveLength(2);
  const windows=frames.map(frame=>collect(frame).find(n=>n.style?.overflowY==='scroll'));
  for(const window of windows){expect(window.yogaNode.getComputedHeight()).toBeLessThanOrEqual(16);expect(window.yogaNode.getComputedHeight()).toBeGreaterThan(8);}
  const area=getElementRect(frames[0])!;
  io.stdin.write(`\x1b[<35;${area.x+2};${area.y+2}M`);await wait(20);io.stdin.write('\x1b[F');await wait(200);
  expect(io.frame().join('\n')).toContain('SOURCE END');expect(outer.current!.getScrollTop()).toBe(0);
  io.stdin.write('\x1b');await wait(200);
  expect(collect(io.ink.rootNode).filter(n=>n.style?.borderStyle==='single')).toHaveLength(1);
  expect(io.frame().join('\n')).toContain('part-0');expect(io.frame().join('\n')).toContain('part-1');
 }finally{io.close();}
});

test("both verbose modes bound the tool preview and keep its full result open across live updates",async()=>{
 const outer=createRef<ScrollBoxHandle>(),reads:string[]=[];
 const editorInput:string[]=[];
 function Editor(){
  useManagedInput((input,key)=>{
   if(input!=="x"&&!key.return)return false;
   editorInput.push(key.return?"Enter":input);
   return true;
  });
  return null;
 }
 const output=Array.from({length:100},(_,i)=>`Tool output line ${i}.`).join('\n');
 const client={async callTool(_name:string,args:any){
  reads.push(args.detail_ref);
  return {detail:{formatted_result:output+'\nSAVED TOOL END'}};
 }};
 const read=traceBodyReader(client as any,"fixture","turn");
 const readLegacy=Object.assign(read,{recordSources:undefined,recordSource:undefined});
 const detail=(verbose:boolean,completed=false,started=true)=><Box width={90} height={24}><ContentViewport scrollRef={outer}>
  <Editor/>
  <ScrollBox ref={outer} flexGrow={1} flexDirection="column">
   <TurnTimeline activity={[{kind:"tool",toolIndex:0}]} tools={[{tool_name:"read_file",tool_call_id:"live",
     target:"",allowed:true,status_label:"",state:completed?"completed":"running",timestamp:"",duration_ms:0,
     result_text:started?output:undefined,detail_ref:completed?"saved":"arguments"}]}
     notices={[]} verbose={verbose} width={86} readBody={readLegacy}/>
  </ScrollBox>
 </ContentViewport></Box>;
 const io=terminal(detail(false,false,false));
 const windows=()=>collect(io.ink.rootNode).filter(n=>n.style?.overflowY==="scroll");
 const screen=()=>io.frame().join("\n");
 try{
  await wait();expect(screen()).toContain("Running…");expect(windows().at(-1).yogaNode.getComputedHeight()).toBe(1);
  io.rerender(detail(false));await wait();expect(windows().at(-1).yogaNode.getComputedHeight()).toBe(8);
  io.rerender(detail(true));await wait();expect(windows().at(-1).yogaNode.getComputedHeight()).toBe(8);
  expect(screen()).toContain("Tool output line 7.");expect(screen()).not.toContain("Tool output line 8.");
  expect(reads).toHaveLength(0);
  await clickText(io,"Tool output line 0.");
  expect(windows()).toHaveLength(1);expect(screen()).toContain("Tool output line 8.");expect(reads).toHaveLength(0);
  io.rerender(detail(false,true));await wait(180);
  expect(windows()).toHaveLength(1);expect(reads).toHaveLength(1);
  outer.current!.scrollToBottom();await wait(180);
  expect(screen()).toContain("SAVED TOOL END");expect(screen()).not.toContain("read_file");
  io.stdin.write('\x1b');
  for(let frame=0;frame<50 && (windows().length!==2 || !screen().includes("read_file"));frame++)await wait(30);
  expect(screen()).toContain("read_file");expect(screen()).not.toContain("SAVED TOOL END");
  expect(windows()).toHaveLength(2);expect(windows().at(-1).yogaNode.getComputedHeight()).toBe(8);
  expect(reads).toHaveLength(1);
  await clickText(io,"Tool output line 0.");
  const header=collect(io.ink.rootNode).find(n=>n.attributes?.tabIndex===0&&nodeText(n).includes("read_file"));
  io.ink.rootNode.focusManager.handleClickFocus(header);
  await wait();
  io.stdin.write('x');await wait();
  expect(editorInput).toEqual(["x"]);
  io.stdin.write('\r');await wait();
  expect(editorInput).toEqual(["x","Enter"]);expect(windows()).toHaveLength(1);
 }finally{io.close();}
});

test('Thinking keeps its 16-row preview, opens inline, and restores the title after Escape',async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const original=Array.from({length:3000},(_,i)=>`DETAIL ${i} 原文`).join('\n')+'\nTHOUGHT END';
 const draw=(verbose=true,detail:string|undefined=original)=><Box width={90} height={26}><ContentViewport scrollRef={outer}>
  <ScrollBox ref={outer} flexGrow={1} flexDirection='column'>
   <StageReport verbose={verbose} identity='stage1' detail={detail} width={86}><Text>One public report.</Text></StageReport>
  </ScrollBox></ContentViewport></Box>;
 const io=terminal(draw());
 try{
  await wait(180);const screen=io.frame().join('\n');
  expect(screen).toContain('One public report.');expect(screen).toContain('└─');expect(screen).not.toContain('├');
  expect(screen).not.toMatch(/[┌▾▸]/);expect(screen).toContain('Thinking');
  const windows=collect(io.ink.rootNode).filter(n=>n.style?.overflowY==='scroll');
  const inner=windows.find(n=>n!==windows[0])!;expect(inner.yogaNode.getComputedHeight()).toBe(16);
  expect(screen).toContain('DETAIL 15');expect(screen).not.toContain('DETAIL 16');
  await clickText(io,'Thinking');expect(io.frame().join('\n')).not.toContain('DETAIL 16');
  await clickText(io,'DETAIL 0');expect(io.frame().join('\n')).toContain('DETAIL 16');
  await clickText(io,'DETAIL 0');expect(io.frame().join('\n')).not.toContain('DETAIL 16');
  await clickText(io,'DETAIL 0');
  outer.current!.scrollToBottom();await wait(180);expect(io.frame().join('\n')).toContain('THOUGHT END');
  const tailRow=io.frame().findIndex(line=>line.includes('THOUGHT END'));
  io.stdin.write(`\x1b[<35;8;${tailRow+1}M`);await wait(30);
  io.stdin.write('\x1b');await wait(260);
  expect(io.frame().join('\n')).toContain('Thinking');expect(io.frame().join('\n')).toContain('DETAIL 15');
  expect(io.frame().join('\n')).not.toContain('THOUGHT END');
  io.rerender(draw(false));await wait();expect(io.frame().join('\n')).not.toMatch(/DETAIL|Thinking/);
  io.rerender(draw());await wait();expect(io.frame().join('\n')).toContain('DETAIL');
  io.rerender(draw(true,''));await wait();expect(io.frame().join('\n')).toContain('One public report.');expect(io.frame().join('\n')).not.toContain('DETAIL');
 }finally{io.close();}
});

test('the single Thinking detail belongs below the matching public report',async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const stage={id:'p:1',process_id:'p',reasoning:'CURRENT DETAIL'};
 const activity:any[]=[{kind:'progress',text:'Other process report',visibility:'public',process_id:'q',stage_id:'p:1'},
  {kind:'progress',text:'Matching public report',visibility:'public',process_id:'p',stage_id:'p:1'}];
 const draw=(active=true,verbose=true)=><Box width={90} height={26}><ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexDirection='column' flexGrow={1}>
  <TurnTimeline activity={activity} tools={[]} notices={[]} verbose={verbose} width={86} active={active} stage={stage} thinking/>
 </ScrollBox></ContentViewport></Box>;
 const io=terminal(draw());
 try{await wait();const screen=io.frame().join('\n');expect(screen).toMatch(/Other process report *\n *Matching public report *\n *Thinking/);
  expect(screen).toContain('CURRENT DETAIL');expect(screen.match(/Thinking/g)).toHaveLength(1);
  io.rerender(draw(true,false));await wait();expect(io.frame().join('\n')).not.toContain('CURRENT DETAIL');expect(io.frame().join('\n')).toContain('Matching public report');
  io.rerender(draw(false));await wait();expect(io.frame().join('\n')).not.toContain('CURRENT DETAIL');
 }finally{io.close();}
});

test('a long public report is not height capped and a short thought does not fill sixteen rows',async()=>{
 const outer=createRef<ScrollBoxHandle>();
 const report=Array.from({length:45},(_,i)=>`PUBLIC ${i}`).join('\n')+'\nPUBLIC REPORT END';
 const io=terminal(<Box width={34} height={14}><ContentViewport scrollRef={outer}><ScrollBox ref={outer} flexDirection='column' flexGrow={1}>
  <StageReport identity='long-report' verbose detail='SHORT DETAIL' width={32}><Text>{report}</Text></StageReport>
 </ScrollBox></ContentViewport></Box>,34);
 try{await wait();const textNode=collect(io.ink.rootNode).find(node=>node.nodeName==='ink-text'&&nodeText(node)===report);
  expect(textNode).toBeDefined();expect(textNode.yogaNode.getComputedHeight()).toBeGreaterThan(16);
  outer.current!.scrollToBottom();await wait(180);const screen=io.frame().join('\n');
  expect(screen).toContain('PUBLIC REPORT END');expect(screen).toContain('SHORT DETAIL');expect(screen).toContain('└─');
  const windows=collect(io.ink.rootNode).filter(node=>node.style?.overflowY==='scroll');
  expect(windows.at(-1).yogaNode.getComputedHeight()).toBeLessThan(16);
  const frame=io.frame(),preview=windows.at(-1);
  await clickText(io,"SHORT DETAIL");
  expect(collect(io.ink.rootNode).filter(node=>node.style?.overflowY==="scroll").at(-1)===preview).toBe(true);
  expect(io.frame()).toEqual(frame);
 }finally{io.close();}
});
