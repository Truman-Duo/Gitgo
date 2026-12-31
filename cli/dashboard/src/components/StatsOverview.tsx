import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {PageActions} from "../ui/PageActions.js";
import {SelectionRow,SelectionText} from "./Selection.js";
import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Box,ScrollBox,Text,type DOMElement,type ScrollBoxHandle} from "@anthropic/ink";
import {useManagedInput as useInput,useScrollInput} from "../input/runtime.js";
import type {BackendClient} from "../backend/client.js";
import {runtimeUsage} from "../backend/tools.js";
import {colors,truncate,padEndWidth} from "../theme/index.js";
import {PageHeader} from "../ui/PageHeader.js";
import {StatsPanel} from "./StatsPanel.js";
import {recordedTaskDuration} from "../chat/roundTrajectory.js";
import {label} from "../ui/runtimeLabels.js";
import {usageUnavailable,usageTime,heatCalendar,localDay,tokenTotal,moveCalendarCell} from "./usagePresentation.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages,standardKey} from "../ui/pageContract.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";

type Props={client:BackendClient;cols:number;onDismiss:()=>void};
export function StatsOverview({client,cols,onDismiss}:Props){
 const t=useCopy();
 const [data,setData]=useState<any>(null),[queryState,setQueryState]=useState<"loading"|"ready"|"failed">("loading");
 const [view,setView]=useState(0),[focus,setFocus]=useState<"header"|"content"|"actions">("header");
 const feedback=useFeedback({kind:"page",id:`usage:${view}`});
 const [selected,setSelected]=useState(0),[action,setAction]=useState(0);
 const [day,setDay]=useState(localDay()),[metric,setMetric]=useState<"tokens"|"requests">("tokens");
 const [refresh,setRefresh]=useState(0);
 const [detail,setDetail]=useState<{project:string;taskId?:string} | null>(null);
 const row=useRef<DOMElement>(null);
 const scroll=useRef<ScrollBoxHandle>(null);
 useScrollInput(scroll,!detail && focus==="content");

 useEffect(()=>{
  let alive=true;setQueryState("loading");feedback.clear();
  // The query owns the feedback publisher from the visit that started it.
  // Navigating shares its data, without replaying its alert in another visit.
  runtimeUsage(client).then(value=>{
   if(!alive)return;
   setData(value);setQueryState("ready");
   if(value.complete===false)feedback.show(t({en:"Partial totals; some projects are unavailable.",zh:"部分项目不可用，汇总尚不完整。"}),{tone:"warning"});
  }).catch(e=>{if(alive){setQueryState("failed");feedback.show(String(e.message||e),{tone:"error"});}});
  return()=>{alive=false;};
 },[client,refresh]);
 const tasks=data?.tasks||[],projects=data?.projects||[],list=view===1?tasks:projects;
 const weeks=Math.max(4,Math.min(53,Math.floor((cols-12)/2)));
 const calendar=heatCalendar(data?.daily||[],localDay(),weeks,metric);
 const firstDay=calendar[0]![0]!.date;
 useEffect(()=>{setDay(v=>v<firstDay?firstDay:v);},[firstDay]);
 useEffect(()=>{setSelected(value=>Math.max(0,Math.min(value,list.length-1)));},[list.length,view]);
 useLayoutEffect(()=>{
  if(!detail && focus==="content" && row.current)scroll.current?.scrollIntoView(row.current);
 },[selected,view,focus,detail,cols,data]);
 const menuHelp=useLocalHelpCommand("usage",undefined,!detail);
 const activateAction=(index:number)=>{if(index===0)setMetric(m=>m==="tokens"?"requests":"tokens");else setRefresh(n=>n+1);};
 const inspect=(index:number)=>{
  const target=list[index];
  if(!target?.project || target.error || queryState==="loading")return;
  if(view===1 && !target.task_id){
   feedback.show(t({en:"This task has no recorded identifier.",zh:"该任务未记录定位信息。"}),{tone:"warning"});
   return;
  }
  setSelected(index);setFocus("content");
  setDetail({project:target.project,taskId:view===1?target.task_id:undefined});
 };
 const selectRow=(index:number)=>{setFocus("content");setSelected(index);};
  useInput((input,key)=>{
    if(menuHelp.handle(input,key))return;
  const command=standardKey(input,key);
  if(command==="back"){if(focus==="header")onDismiss();else setFocus("header");return;}
  if(focus==="header"){
   if(command==="left"||command==="right"){
    setView(v=>Math.max(0,Math.min(2,v+(command==="left"?-1:1))));
    setSelected(0);scroll.current?.scrollTo(0);
   }else if(command==="activate")setFocus("content");
   return;
  }
  if(command==="next"||command==="previous"){const order=["header","content","actions"] as const;setFocus(f=>order[(order.indexOf(f)+(command==="previous"?2:1))%3]);return;}
  if(focus==="actions"){
   if(command==="left"||command==="right")setAction(v=>Math.max(0,Math.min(1,v+(command==="left"?-1:1))));
   else if(command==="up")setFocus("content");
   else if(command==="activate")activateAction(action);
   return;
  }
  if(view===0){
   if(command==="left"||command==="right"||command==="up"||command==="down")
    setDay(v=>moveCalendarCell(calendar,v,command));
  }else{
   if(command==="up"||command==="down"){
    const delta=command==="up"?-1:1;
    if(delta>0&&selected>=list.length-1){setFocus("actions");return;}
    setSelected(v=>Math.max(0,Math.min(list.length-1,v+delta)));
   }else if(command==="activate")inspect(selected);
  }
 },{isActive:!detail});
 if(detail)return <StatsPanel client={client} cols={cols} project={detail.project} initialTaskId={detail.taskId}
  onDismiss={()=>setDetail(null)}/>;
 const summary=data?.summary||{},selectedDay=(data?.daily||[]).find((v:any)=>v.date===day);
 const metricLabel=metric==="tokens"?t({en:"Input + output tokens",zh:"输入与输出词元"}):t({en:"Provider requests",zh:"模型请求次数"});
 const labels=[t({en:"Daily activity",zh:"每日用量"}),t({en:"Recent tasks",zh:"最近任务"}),t({en:"Projects",zh:"项目汇总"})];
 const amount=(v:any)=>{
  const requests=Number(v?.provider_calls||0), count=Number(v?.task_count||0);
  return t({en:`${tokenTotal(v).toLocaleString()} tokens · ${requests} request${requests===1?"":"s"} · ${count} task${count===1?"":"s"}`,
    zh:`${tokenTotal(v).toLocaleString()} 词元 · ${requests} 次请求 · ${count} 项任务`});
 };
 return <PageFrame page={pages.usage} header={<>
  <Text bold>{t(pages.usage.title)}</Text>
  <PageHeader items={labels.map((label,id)=>({id:String(id),label}))} selected={view} width={cols-4} contentFocused={focus!=="header"}
    onSelect={menuHelp.active?undefined:index=>{setView(index);setFocus("header");setSelected(0);scroll.current?.scrollTo(0);}} onActivate={()=>setFocus("content")}/>
  {!data?<Text dimColor>{queryState==="loading"?t({en:"Loading recorded usage…",zh:"正在读取用量记录…"}):t({en:"Usage not loaded",zh:"用量尚未读取"})}</Text>:<Text>
   {queryState==="failed"?t({en:"Last read · ",zh:"上次读取 · "}):""}{data.complete===false?t({en:"Recorded subtotal · ",zh:"已读取合计 · "}):""}
   {amount(summary)} · {t({en:"cache reads",zh:"缓存读取"})} {Number(summary.cache_read_tokens||0).toLocaleString()}</Text>}
  <FeedbackMessage feedback={feedback.message}/>
 </>} footer={<PageActions items={[{id:0,label:{en:`Metric: ${metricLabel}`,zh:`统计口径：${metricLabel}`},enabled:true},
   {id:1,label:{en:"Refresh",zh:"刷新"},enabled:true}]} selected={action} focused={focus==="actions"}
   onSelect={!menuHelp.active ? index=>{setFocus("actions");setAction(index);} : undefined} onActivate={activateAction}/>}>
  <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} minHeight={0} marginTop={1}>
   {!data?<Text dimColor>{queryState==="failed"?t({en:"Refresh to retry reading usage.",zh:"可刷新以重新读取用量。"}):t({en:"Usage will appear after the query completes.",zh:"查询完成后显示用量。"})}</Text>:view===0?<>
    <Text bold>{metricLabel} · {t({en:`last ${weeks} weeks`,zh:`最近 ${weeks} 周`})}</Text>
    <Text dimColor>{calendar[0]![0]!.date} — {localDay()} · UTC{Number(data.day_offset_minutes||0)>=0?"+":""}{Number(data.day_offset_minutes||0)/60}</Text>
    {Array.from({length:7},(_,weekday)=><Text key={weekday}>
     <Text dimColor>{t({en:["Mo","Tu","We","Th","Fr","Sa","Su"][weekday]!,zh:["一","二","三","四","五","六","日"][weekday]!})} </Text>
     {calendar.map((week,index)=>{const cell=week[weekday]!,active=cell.date===day&&focus==="content";return <React.Fragment key={index}><SelectionText selected={active} variant="block"
      color={colors.usage.heat[cell.level]} >{cell.future?" ":"■"}</SelectionText><Text> </Text></React.Fragment>;})}
    </Text>)}
    <Text dimColor>{t({en:"Less",zh:"少"})} {colors.usage.heat.map((color,i)=><Text color={color} key={i}>■ </Text>)} {t({en:"More",zh:"多"})}</Text>
    <Text>{day} · {amount(selectedDay)}</Text>

    <Text dimColor>{t({en:"Cost unrecorded",zh:"费用未记录"})}</Text>
    {data.undated_tasks?<Text dimColor>{t({en:`${data.undated_tasks} tasks have no valid date.`,zh:`${data.undated_tasks} 项任务没有有效日期。`})}</Text>:null}
   </>:view===1?<>

    {tasks.map((task:any,index:number)=><SelectionRow ref={index===selected?row:undefined} selected={index===selected} focused={focus==="content"} key={task.project+task.task_id}
     onSelect={menuHelp.active?undefined:()=>selectRow(index)} onActivate={()=>inspect(index)}><SelectionText>
     {padEndWidth(truncate(task.project,18),18)} {usageTime(task.created_at,t)} · {label(task.task_kind||"Task",t)}{task.status?" · "+label(task.status,t):""} · {tokenTotal(task).toLocaleString()} {t({en:"tokens",zh:"词元"})} · {recordedTaskDuration(task.status, task.duration_ms, task.duration_recorded)??"—"}
    </SelectionText></SelectionRow>)}
   </>:projects.map((project:any,index:number)=><SelectionRow ref={index===selected?row:undefined} selected={index===selected} focused={focus==="content"} key={project.project}
     onSelect={menuHelp.active?undefined:()=>selectRow(index)} onActivate={()=>inspect(index)}><SelectionText>
    {padEndWidth(truncate(project.project,22),22)} {project.error?usageUnavailable(project.error,t):project.alias_of?t({en:`Shared with ${project.alias_of}; counted once`,zh:`与 ${project.alias_of} 共用记录，仅计一次`}):amount(project)}
   </SelectionText></SelectionRow>)}
  </ScrollBox>
 </PageFrame>;
}
