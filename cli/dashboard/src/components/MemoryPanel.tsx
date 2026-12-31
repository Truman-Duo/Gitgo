import {useRuntimePointer} from "./runtimePointer.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {needsBackup, noBackup, snapshotGroups, snapshotLabel, snapshotOutcome, type SnapshotGroup} from "../ui/memorySnapshots.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import {PageActions} from "../ui/PageActions.js";
import React,{memo,useEffect,useRef,useState,useCallback} from "react";
import {Box,ScrollBox,Text,type DOMElement,type ScrollBoxHandle} from "@anthropic/ink";
import {useManagedInput as useInput,useScrollInput} from "../input/runtime.js";
import type {BackendClient} from "../backend/client.js";
import {memoryList,memorySnapshot,memoryRestore} from "../backend/tools.js";
import {colors} from "../theme/index.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages,standardKey,moveSelection,reconcileSelection} from "../ui/pageContract.js";
type Props={client:BackendClient;project:string;cols:number;onDismiss:()=>void;interactive?:boolean};
export const MemoryPanel=memo(function MemoryPanel({client,project,onDismiss,interactive=true}:Props){
 const t=useCopy(),scroll=useRef<ScrollBoxHandle>(null),alive=useRef(true),generation=useRef(0),mutation=useRef<symbol|null>(null);
 const [snaps,setSnaps]=useState<SnapshotGroup[]>([]),[selected,setSelected]=useState(0);
 const [load,setLoad]=useState<"loading"|"ready"|"unconfigured"|"failed">("loading");
 const [focus,setFocus]=useState<"list"|"actions">("list"),[action,setAction]=useState(0);
 const [confirm,setConfirm]=useState<SnapshotGroup|null>(null),[choice,setChoice]=useState(0),[busy,setBusy]=useState(false);
 const feedback=useFeedback({kind:"page",id:"memory:"+project});
 const selectedRow=useRef<DOMElement>(null);
 const rows=confirm ? [{id:0,enabled:true,label:{en:"Cancel",zh:"取消"}},
   {id:1,enabled:true,label:{en:"Restore",zh:"确认恢复"}}] : [
   {id:0,enabled:!busy,label:{en:"Create snapshot",zh:"创建快照"}},
   {id:1,enabled:!busy&&Boolean(snaps[selected]),label:{en:"Restore selected",zh:"恢复选中快照"}}];
 const current=reconcileSelection(rows,confirm?choice:action)??0;
 useScrollInput(scroll,interactive&&!confirm);
 useEffect(()=>{
   if(selectedRow.current)scroll.current?.scrollIntoView(selectedRow.current);
 },[selected,snaps]);

 const refresh=useCallback(async()=>{
  const seq=++generation.current;
  try {
   const result:any=await memoryList(client,project);
   if(!alive.current || seq!==generation.current)return;
   const groups=snapshotGroups(Array.isArray(result)?result:result?.snapshots||[]);
   setSnaps(groups);setSelected(v=>Math.max(0,Math.min(v,groups.length-1)));setLoad("ready");
   if(!groups.length)setFocus("actions");
  }catch(e:any){
   if(!alive.current || seq!==generation.current)return;
   setSnaps([]);setLoad(needsBackup(e)?"unconfigured":"failed");
   if(!needsBackup(e))feedback.show(String(e.message||e),{tone:"error"});
  }
 },[client,project,feedback.show]);
 useEffect(()=>{
   alive.current=true;setLoad("loading");setConfirm(null);setSelected(0);setFocus("list");setAction(0);
   mutation.current=null;setBusy(false);void refresh();
   return()=>{alive.current=false;generation.current++;};
 },[refresh]);
 const perform=async(kind:"snapshot"|"restore",snapshot?:SnapshotGroup)=>{
  if(mutation.current || load!=="ready" || (kind==="restore"&&!snapshot))return;
  const owner=Symbol();mutation.current=owner;setBusy(true);feedback.clear();
  const seq=generation.current;
  try {
   const result=kind==="snapshot" ? await memorySnapshot(client,project)
     : await memoryRestore(client,project,snapshot!.timestamp);
   if(alive.current && generation.current===seq){
     const notice=snapshotOutcome(kind,result);
     feedback.show(t(notice.message),{tone:notice.tone});
     setSelected(0);await refresh();
   }
  }catch(e:any){
   if(alive.current&&generation.current===seq){
     if(needsBackup(e)){setLoad("unconfigured");setSnaps([]);}
     else feedback.show(String(e.message||e),{tone:"error"});
   }
  }finally{
    if(alive.current && mutation.current===owner){mutation.current=null;setBusy(false);}
  }
 };
 const menuHelp=useLocalHelpCommand("memory",undefined,interactive);
 const pointer=useRuntimePointer(interactive,busy||load!=="ready"||menuHelp.active);
 const canSelect=!!pointer;
 const selectAction=(id:number)=>{
  if(confirm)setChoice(id);
  else {setAction(id);setFocus("actions");}
 };
 const activateAction=(id:number)=>{
  if(!canSelect || !rows[id]?.enabled)return;
  if(confirm){
   setConfirm(null);
   if(id===1)void perform("restore",confirm);
  }else if(id===0)void perform("snapshot");
  else if(snaps[selected]){setChoice(0);setConfirm(snaps[selected]!);}
 };
 useInput((input,key)=>{
  if(menuHelp.handle(input,key))return;
  const command=standardKey(input,key);
  if(command==="back"){if(confirm)setConfirm(null);else onDismiss();return;}
  if(!canSelect)return;
  if(!confirm&&(command==="next"||command==="previous")){
    setFocus(v=>v==="list" || !snaps.length?"actions":"list");return;
  }
  if(confirm||focus==="actions"){
   if(command==="left"||command==="right")selectAction(moveSelection(rows,current,command==="left"?-1:1)??current);
   else if(!confirm&&command==="up"&&snaps.length)setFocus("list");
   else if(command==="activate")activateAction(current);
   return;
  }
  if(command==="up")setSelected(v=>Math.max(0,v-1));
  else if(command==="down"){if(selected>=snaps.length-1)setFocus("actions");else setSelected(v=>v+1);}
  else if(command==="activate"&&snaps[selected])selectAction(1);
 },{isActive:interactive});
 return <PageFrame page={pages.runtime}>
  <Text bold>{t({en:"Memory snapshots",zh:"记忆快照"})} · {project}</Text>
  {confirm?<Text color={colors.warning}>{t({en:"Restore all listed sources from this snapshot?",zh:"恢复这份快照中列出的全部来源？"})} {snapshotLabel(confirm)}</Text>:null}
  <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} minHeight={0}>
   {load==="loading"?<Text dimColor>{t({en:"Loading snapshots…",zh:"正在读取快照…"})}</Text>
    :load==="unconfigured"?<Text dimColor>{t(noBackup)}</Text>
    :load==="failed"?<Text dimColor>{t({en:"Snapshots could not be loaded. Reopen to retry.",zh:"未能读取快照，请重新打开后重试。"})}</Text>
    :!snaps.length?<Text dimColor>{t({en:"No snapshots yet. Select Create snapshot.",zh:"尚无快照，请选择创建快照。"})}</Text>:snaps.map((sn,i)=>
    <SelectionRow key={sn.timestamp} ref={i===selected?selectedRow:undefined} selected={i===selected} focused={interactive&&!confirm&&focus==="list"} highlight={false}
      onSelect={!confirm ? pointer?.(()=>{setSelected(i);setFocus("list");}) : undefined}
      onActivate={()=>selectAction(1)}>
      <SelectionText highlight>{snapshotLabel(sn)}</SelectionText>
    </SelectionRow>)}
  </ScrollBox>
  <FeedbackMessage feedback={feedback.message}/>
  {load==="ready" ? <PageActions items={rows} selected={current} focused={interactive&&(Boolean(confirm)||focus==="actions")}
    onSelect={pointer?.(selectAction)} onActivate={activateAction}/> : null}
 </PageFrame>;
});
