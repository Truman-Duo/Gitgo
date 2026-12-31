import React from "react";
import {test,expect} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {InputProvider} from "../input/runtime.js";
import {PublishOperationDraft} from "./PublishOperationDraft.js";

for (const mouse of [false,true]) test("source-only tag preview is inert until explicit confirmation by "+(mouse?"double-click":"Enter"), async()=>{
  const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
  const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:true,columns:110,rows:28});stdout.on("data",()=>{});
  const stderr:any=new PassThrough();stderr.on("data",()=>{});
  const calls:unknown[]=[];
  const item:any={id:"formal",binding:"version",revision:3,operations:[
    {kind:"formal",state:"observed",binding:"version",integration_succeeded:true,result_oid:"a".repeat(40)}]};
  const root=renderSync(<InputProvider><PublishOperationDraft mode="tag" item={item} busy={false} status=""
    initialValues={{version:"v1.0.0",source_notes:"Restart recovery"}} onFooter={()=>{}} onDismiss={()=>{}}
    onSubmit={(op,args)=>calls.push([op,args])}/></InputProvider>,{stdin,stdout,stderr,patchConsole:false,exitOnCtrlC:false});
  const wait=()=>new Promise(resolve=>setTimeout(resolve,100));
  const send=async(text:string)=>{stdin.write(text);await wait();};
  try{
    const ink=instances.get(stdout)!;
    if(mouse){ink.setAltScreenActive(true);ink.onRender();}
    await wait();await send("\x13");await send("\r");
    expect(calls).toHaveLength(0);
    await send("\x13");
    if(mouse){
      const screen=(ink as any).frontFrame.screen;
      const lines=Array.from({length:screen.height},(_,y)=>
        Array.from({length:screen.width},(_,x)=>cellAt(screen,x,y)?.char||" ").join(""));
      const y=lines.findIndex(line=>line.includes("Confirm local creation")||line.includes("确认在本地创建"));
      expect(y).toBeGreaterThanOrEqual(0);
      const click="\x1b[<0;2;"+(y+1)+"M\x1b[<0;2;"+(y+1)+"m";
      await send(click);expect(calls).toHaveLength(0);
      await send(click);
    }else{
      await send("\x1b[B");expect(calls).toHaveLength(0);
      await send("\r");
    }
    expect(calls).toEqual([["tag",{source_only:true,package_id:"",version:"v1.0.0",notes:"Restart recovery",remote:""}]]);
  }finally{root.unmount();root.cleanup();stdin.destroy();stdout.destroy();stderr.destroy();}
});
