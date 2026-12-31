import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Box, ScrollBox, Text, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import stripAnsi from "strip-ansi";
import type {BackendClient} from "../backend/client.js";
import {formatExperienceIndexHint} from "../backend/experiencePending.js";
import {changeLibrary, readLibrary, searchLibrary, type Change, type Cursor, type Page, type SavedCase, type Outgoing,
  type Discovery, type Route} from "../backend/experienceLibrary.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {useListNavigation} from "../hooks/useListNavigation.js";
import {applyTextOp,useTextInput} from "../hooks/useTextInput.js";
import {resolveDialogSelectKey} from "../input/overlays/dialogSelect.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import type {ExperiencePending} from "../hooks/useExperiencePending.js";
import {InputLayer, InputViewport, useManagedInput, useScrollInput} from "../input/runtime.js";
import {PageFrame, useCopy} from "../ui/PageFrame.js";
import {pages, reconcileSelection, standardKey} from "../ui/pageContract.js";
import {useOutcomeLabels} from "../ui/experienceUseCopy.js";
import {NavigableListRow} from "./NavigableListRow.js";
import {SelectionText} from "./Selection.js";
import {usageTime} from "./usagePresentation.js";
import {DecisionCardFrame, DecisionOption} from "./DecisionSummary.js";
import {useRuntimePointer} from "./runtimePointer.js";
import {ExperiencePendingPanel} from "./ExperiencePendingPanel.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import type {FooterConfig} from "./CommandBar.js";

type Props = {client:BackendClient; project:string; pending:ExperiencePending; cols:number; search?:string;
  onOpen:(page:"pending"|"legacy")=>void; interactive:boolean; onDismiss:()=>void; onFooter?:(config:FooterConfig|null)=>void};
type Detail = {kind:"saved"; item:SavedCase; requestId:string} | {kind:"outgoing"; item:Outgoing; route:Route|null}
  | {kind:"discovery"; state:Discovery};
type Row = {id:string; label:string; enter:()=>void};
const safe=(s:string)=>stripAnsi(s).replace(/\r\n?/g,"\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,"");
const line=(s:string)=>safe(s).split("\n")[0];

export function ExperienceLibrary(props:Props) {
  return <InputLayer priority={100}><LibraryBody {...props}/></InputLayer>;
}

function LibraryBody({client,project,pending,interactive,onDismiss,cols,onFooter,search,onOpen}:Props) {
  const t=useCopy();
  const query=useTextInput(search??"");
  const [term,setTerm]=useState(search?.trim());
  const typing=term==="";
  const [kind,setKind]=useState<Page["kind"]>("saved");
  const [history,setHistory]=useState<Cursor[]>([null]);
  const [page,setPage]=useState<Page>();
  const [failed,setFailed]=useState(false);
  const [detail,setDetail]=useState<Detail>();
  const [selection,select]=useState("");
  const [action,choose]=useState("back");
  const [ticket,setTicket]=useState<string>();
  const [refresh,setRefresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const mounted=useRef(false);
  const viewport=useRef<ScrollBoxHandle>(null);
  const option=useRef<DOMElement>(null);
  const {message,show,clear}=useFeedback({kind:"page",id:"experience-library"});
  const help=useLocalHelpCommand("experience-library",onFooter,interactive&&!ticket&&!busy&&!typing);
  const enabled=interactive&&!ticket&&!busy&&!help.active;
  const pointer=useRuntimePointer(interactive,!!ticket||busy||help.active||typing);
  const projectId=pending.projectId;
  useScrollInput(viewport,interactive&&!ticket);
  useLayoutEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  useEffect(()=>{
    if(!typing || !interactive || !onFooter)return;
    onFooter({kind:"normal",cmdInput:query,statusText:"",suggestions:[],suggestionIdx:0,cmdResult:""});
    return ()=>onFooter(null);
  },[typing,interactive,onFooter,query]);
  useEffect(()=>{
    if(ticket || typing)return;
    let current=true;
    setPage(undefined);setFailed(false);
    const scope={project,expected_project_id:projectId},cursor=history.at(-1)??null;
    const read=term ? searchLibrary(client,scope,term,cursor,()=>current) : readLibrary(client,scope,kind,cursor);
    void read
      .then(result=>{if(current)setPage(result);})
      .catch(()=>{if(current)setFailed(true);});
    return ()=>{current=false;};
  },[client,project,projectId,kind,history,refresh,ticket,term,typing]);
  useLayoutEffect(()=>{
    if(detail&&action!=="back"&&option.current)viewport.current?.scrollIntoView(option.current);
  },[detail,action]);

  function navigate(target:Page["kind"], stack:Cursor[]=[null]) {
    clear();select("");setDetail(undefined);setPage(undefined);setKind(target);setHistory(stack);
    viewport.current?.scrollTo(0);
  }
  function back(){
    clear();
    if(detail){setDetail(undefined);return;}
    if(history.length>1)navigate(kind,history.slice(0,-1));
    else if(kind==="outgoing")navigate("saved");
    else if(term){navigate("saved");setTerm("");setFailed(false);}
    else onDismiss();
  }
  function inspect(next:Detail){
    clear();choose("back");setDetail(next);
  }
  async function submit(change:Change){
    if(lock.current)return;
    lock.current=true;setBusy(true);clear();
    try {
      const id=await changeLibrary(client,{project,expected_project_id:projectId},change);
      if(!mounted.current)return;
      if(id){setTicket(id);pending.refresh();}
      else show(t({en:"Access updated.",zh:"访问设置已更新。"}),{tone:"success"});
    } catch {
      if(mounted.current)show(t({en:"Change unconfirmed. Check the refreshed state before retrying.",
        zh:"变更未确认，请核对刷新后的状态再重试。"}),{tone:"error"});
    } finally {
      lock.current=false;
      if(mounted.current){setBusy(false);setDetail(undefined);setPage(undefined);setRefresh(n=>n+1);}
    }
  }
  const rows:Row[]=[];
  if(!detail && kind==="saved" && term===undefined && history.length===1){
    const n=pending.items.length;
    rows.push({id:"pending",label:t(n?{en:`Pending (${n})`,zh:`待处理 (${n})`}:{en:"Pending",zh:"待处理"}),enter:()=>onOpen("pending")},
      {id:"search",label:t({en:"Search",zh:"搜索"}),enter:()=>{navigate("saved");setTerm("");}},
      {id:"legacy",label:t({en:"Legacy lessons",zh:"旧经验"}),enter:()=>onOpen("legacy")});
  }
  if(detail){
    rows.push({id:"back",label:t({en:"Back",zh:"返回"}),enter:back});
    if(detail.kind==="saved" && !detail.item.needs_review && pending.review?.revise)
      rows.push({id:"suggest",label:t({en:"Prepare sharing draft",zh:"起草共享提案"}),
        enter:()=>void submit({...detail,kind:"suggest"})});
    if(detail.kind==="discovery")rows.push({id:"discovery",label:detail.state.enabled
      ? t({en:"Turn off discovery",zh:"关闭检索"}) : t({en:"Enable discovery",zh:"允许检索"}),
      enter:()=>void submit(detail)});
    if(detail.kind==="outgoing"){
      const {item,route}=detail;
      if(item.provider_id)rows.push({id:"deny",label:t({en:"Withdraw model access",zh:"撤回模型读取许可"}),
        enter:()=>void submit({kind:"deny",item})});
      else if(item.excerpt && route)rows.push({id:"allow",label:t({en:"Allow this model to read the excerpt",zh:"允许此模型读取摘录"}),
        enter:()=>void submit({kind:"allow",item,route})});
      rows.push({id:"revoke",label:t({en:"Revoke sharing for this project",zh:"撤回对此项目的共享"}),
        enter:()=>void submit({kind:"revoke",item})});
    }
  } else if(failed)rows.push({id:"retry",label:t({en:"Could not load. Retry",zh:"读取失败，重新读取"}),enter:()=>setRefresh(n=>n+1)});
  else if(page){
    if(page.kind==="saved"){
      if(!term){
        rows.push({id:"outgoing",label:t({en:"Shared with other projects",zh:"已对外共享"}),enter:()=>navigate("outgoing")});
        rows.push({id:"discovery",label:t({en:"Discover approved excerpts",zh:"检索获准摘录"})+" · "+
          (page.discovery.enabled?t({en:"On",zh:"开启"}):t({en:"Off",zh:"关闭"})),
          enter:()=>inspect({kind:"discovery",state:page.discovery})});
      }
      for(const item of page.items)rows.push({id:item.case_id,
        label:(item.needs_review?t({en:"Needs review",zh:"待复核"})+" · ":"")+line(item.question||item.reason||item.created_at),
        enter:()=>inspect({kind:"saved",item,requestId:crypto.randomUUID()})});
    } else {
      for(const item of page.items)rows.push({id:item.share_id+item.target_project_id,
        label:line(item.project)+" · "+line(item.title),enter:()=>inspect({kind:"outgoing",item,route:page.route})});
    }
    if(page.next)rows.push({id:"next",label:term?t({en:"Search older cases",zh:"继续搜索更早记录"}):t({en:"Next page",zh:"下一页"}),enter:()=>navigate(kind,[...history,page.next])});
  }
  const options=rows.map(({id})=>({id,enabled:true}));
  const selected=reconcileSelection(options,detail?action:selection)??"";
  const selectRow=detail?choose:select;
  const move=useListNavigation(options,selected,selectRow,viewport);
  useManagedInput((input,key)=>{
    if(typing){
      for(const event of resolveDialogSelectKey(input,key)){
        if(event.type==="dismiss"){navigate("saved");setTerm(undefined);select("search");return;}
        else if(event.type==="confirm" && query.materialize().trim())setTerm(query.materialize().trim());
        else if(event.type==="text")applyTextOp(event.op,query);
      }
      return;
    }
    if(help.handle(input,key))return;
    if(lock.current)return;
    const command=standardKey(input,key);
    if(command==="back")back();
    else if(command==="activate")rows.find(r=>r.id===selected)?.enter();
    else if(command==="up"||command==="previous")move(-1);
    else if(command==="down"||command==="next")move(1);
    else return false;
  },{isActive:interactive&&!ticket,inputTarget:typing?"library-search":"library",clipboard:typing});

  if(ticket)return <ExperiencePendingPanel client={client} project={project} cols={cols} interactive={interactive}
    pending={pending} initialPendingId={ticket} onDismiss={()=>setTicket(undefined)} onFooter={onFooter}/>;
  return <PageFrame page={pages.lessons} header={<>
    <Text bold>{term!==undefined?t({en:"Search saved experience",zh:"搜索已存经验"}):kind==="saved"?t({en:"Saved experience",zh:"已存经验"})
      :t({en:"Shared with other projects",zh:"已对外共享"})} · {safe(project)}</Text>
    {term && <Text dimColor wrap="truncate-end">{line(term)}</Text>}
  </>}
    footer={<FeedbackMessage feedback={message}/>}>
    <InputViewport.Provider value={viewport}>
      <ScrollBox key={detail?.kind??"list"} ref={viewport} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
        {detail?<DecisionCardFrame>
          <Details detail={detail}/>
          <Box flexDirection="column" marginTop={1}>{rows.map((r,index)=><DecisionOption key={r.id} index={index}
            label={r.label} disabled={busy} selected={enabled&&selected===r.id} rowRef={selected===r.id?option:undefined}
            onSelect={pointer?.(()=>choose(r.id))} onActivate={r.enter}/>)}</Box>
        </DecisionCardFrame>:<>
          {!typing&&!page&&!failed&&<Text dimColor>{t({en:"Loading…",zh:"正在读取…"})}</Text>}
          {rows.map(r=><NavigableListRow key={r.id} selected={r.id===selected} focused={enabled}
            onSelect={pointer?.(()=>select(r.id))} onActivate={r.enter}>
            <SelectionText wrap="truncate-end">{r.label}</SelectionText></NavigableListRow>)}
          {page&&!page.items.length&&<Text dimColor>{term?(page.next?t({en:"No matches on these pages.",zh:"本批记录未匹配。"})
            :history.length>1?t({en:"No more matches.",zh:"没有更多匹配项。"}):t({en:"No matching saved cases.",zh:"没有匹配的已存经验。"}))
            :kind==="saved"?t({en:"No saved cases.",zh:"暂无已存案例。"})
            :t({en:"No active shares.",zh:"暂无有效共享。"})}</Text>}
        </>}
      </ScrollBox>
    </InputViewport.Provider>
  </PageFrame>;
}

function Details({detail}:{detail:Detail}){
  const t=useCopy();
  if(detail.kind==="discovery")return <Text>{t({en:"For this receiving project, the working model can search shared excerpts approved for its exact configuration. This switch grants no new access. Explicit task bindings remain separate.",
    zh:"允许当前项目的工作模型查找已对该模型配置授权的共享摘录。开关不授予新的读取权限，单独绑定的任务材料不受影响。"})}</Text>;
  if(detail.kind==="saved"){
    const c=detail.item;
    return <>
      <Text dimColor>{usageTime(c.created_at,t)}</Text>
      {c.question&&<Text bold>{safe(c.question)}</Text>}
      {c.outcome&&<Text>{t(useOutcomeLabels[c.outcome])}</Text>}
      <Text>{safe(c.reason)}</Text>
      <Text dimColor>{c.needs_review?t({en:"Evidence needs review before sharing.",zh:"依据待复核，暂不能共享。"})
        :t({en:"Drafts are private until you choose recipients and confirm.",zh:"草稿仅本项目可见，选择接收项目并确认后才会共享。"})}</Text>
    </>;
  }
  const s=detail.item;
  const route=detail.route;
  const granted=s.provider_id && s.provider_id===route?.provider_id && s.provider_revision===route.provider_revision;
  return <>
    <Text bold>{safe(s.title)}</Text>
    <Text>{safe(s.project)} · {t(s.access==="discover"?{en:"Discover only",zh:"仅发现"}:s.access==="excerpt"?
      {en:"Excerpt",zh:"可读摘录"}:{en:"Selected originals",zh:"可读指定原件"})}</Text>
    {s.excerpt&&<>
      <Text>{safe(s.excerpt)}</Text>
      {s.index_hints.map((h,i)=><Text dimColor key={i}>{safe(formatExperienceIndexHint(h))}</Text>)}
      <Text bold>{s.provider_id?t({en:"Model permission",zh:"已许可的模型配置"}):t({en:"No model permission",zh:"尚未许可模型读取"})}</Text>
      {s.provider_id&&!granted?<Text>{safe(s.provider_id)} · {s.provider_revision}</Text>:route?
        <Text>{safe(route.provider_id)} · {safe(route.model)} · {safe(route.endpoint)}{"\n"}{route.provider_revision}</Text>
        :<Text dimColor>{t({en:"No active remote model.",zh:"当前未选择远端模型。"})}</Text>}
      <Text dimColor>{t({en:"Access covers this excerpt for this project and model revision only. The receiving project controls discovery.",
        zh:"模型读取许可仅限本摘录、此接收项目及该模型配置版本。接收项目另行决定是否允许检索。"})}</Text>
    </>}
  </>;
}
