import React,{useEffect,useRef,useState} from "react";
import {Box,Text} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {rememberLegacyRows,formalList,formalDelete,formalDissolve,trialList,trialTriage} from "../backend/tools.js";
import {useManagedInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {resolveFormalKey} from "../input/overlays/formal.js";
import {resolveTrialKey} from "../input/overlays/trial.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {legacyActions,legacyReceipt,type LegacyAction} from "../ui/legacyChanges.js";
import {useCopy} from "../ui/PageFrame.js";
import {PageActions} from "../ui/PageActions.js";
import {label} from "../ui/runtimeLabels.js";
import {colors,usePanelSize,truncate} from "../theme/index.js";
import {NavigableListRow} from "./NavigableListRow.js";
import {SelectionText} from "./Selection.js";
import {ConfirmBox} from "./ConfirmBox.js";
import {FeedbackMessage} from "./FeedbackMessage.js";

export type LegacyProps={client:BackendClient;project:string;cols:number;onDismiss:()=>void};
type RecordRow={index:number;revision?:string;message:string;hash?:string;author?:string;triage?:string;
  prefix?:string;number?:number;created_at?:string;pushed?:boolean;synced?:boolean};

// Restore the user's place only. Every action still requires a fresh choice,
// confirmation and the exact revision supplied by the refreshed list.
function relocatedIndex(rows:RecordRow[],previous:RecordRow,trial:boolean) {
  const matches=(row:RecordRow)=>trial ? !!previous.hash && row.hash===previous.hash
    : !!previous.prefix && previous.number!==undefined && row.prefix===previous.prefix
      && row.number===previous.number && row.created_at===previous.created_at && row.message===previous.message;
  const first=rows.findIndex(matches);
  return first>=0 && rows.findLastIndex(matches)===first ? first : -1;
}
type Action=Exclude<LegacyAction,"edit">;
const effects={
  delete:{en:"Removes this legacy record.",zh:"将移除这条旧版正式记录。"},
  dissolve:{en:"Removes this record and releases its source commits for reuse.",zh:"将移除这条记录，来源提交可重新使用。"},
  accept:{en:"Applies this change to the configured release repository.",zh:"将此变更应用到已配置的发布仓库。"},
  promote:{en:"Creates an incoming branch in the workspace.",zh:"将在工作区创建传入分支。"},
  discard:{en:"Marks this incoming change as discarded.",zh:"将此传入变更标记为已丢弃。"},
};

/** The legacy sync session and /publish report separate histories. The
 * numeric index matters only here because the old commands require it. */
export function LegacyChangesPanel({kind,client,project,onDismiss}:LegacyProps & {kind:"trial"|"formal"}){
  const trial=kind==="trial";
  const t=useCopy(),{w}=usePanelSize({minWidth:20,widthOffset:4});
  const [items,setItems]=useState<RecordRow[]>([]),[selected,setSelected]=useState(0);
  const [loading,setLoading]=useState(true),[error,setError]=useState(""),[reload,refresh]=useState(0);
  const [choice,setChoice]=useState<Action>(),[busy,setBusy]=useState(false);
  const [confirm,setConfirm]=useState<{item:RecordRow;action:Action}>();
  const [answer,setAnswer]=useState(1);
  const pending=useRef(false);
  const reviewed=useRef<RecordRow|undefined>(undefined);
  const help=useLocalHelpCommand(kind,undefined,!busy&&!confirm);
  const feedback=useFeedback({kind:"page",id:kind+"/"+project});
  const actions:Action[]=trial?["accept","promote","discard"]:["delete","dissolve"];
  const active=items[selected];
  const describe=(item:RecordRow)=>trial ? (item.hash||"").slice(0,10) : `[${item.prefix}-${item.number}]`;
  const summary=(item:RecordRow)=>{
    const tag=describe(item)+" ";
    return !trial && item.message.startsWith(tag) ? item.message.slice(tag.length) : item.message;
  };
  const state=(item:RecordRow)=>trial ? item.triage==="accepted"?t({en:"Accepted",zh:"已接收"}):
    item.triage==="promoted"?t({en:"Moved to workspace",zh:"已转入工作区"}):label(item.triage,t)
    : item.pushed?t({en:"Pushed",zh:"已推送"}):item.synced?t({en:"Synced",zh:"已同步"}):t({en:"Local",zh:"本地"});
  useEffect(()=>{
    let current=true;
    rememberLegacyRows(client,project,kind,[]);
    setLoading(true);setError("");setChoice(undefined);setConfirm(undefined);
    void (trial?trialList:formalList)(client,project).then((result:any)=>{
      const records=Array.isArray(result)?result:result?.[trial?"incoming":"formal_commits"];
      if(!current)return;
      if(!Array.isArray(records) || !records.every(row=>Number.isSafeInteger(row?.index)&&row.index>=0))
        throw Error(t({en:"Could not verify the returned list.",zh:"无法核对返回的记录列表。"}));
      rememberLegacyRows(client,project,kind,records);
      const position=reviewed.current ? relocatedIndex(records,reviewed.current,trial) : -1;
      reviewed.current=undefined;
      setItems(records);setSelected(i=>position>=0?position:Math.max(0,Math.min(records.length-1,i)));
    }).catch(reason=>{if(current){setItems([]);setError(String(reason?.message||reason));}})
      .finally(()=>{if(current)setLoading(false);});
    return ()=>{current=false;};
  },[client,project,trial,reload]);

  function ask(action:Action) {
    if(active && actions.includes(action) && !busy && !loading && !help.active){
      setAnswer(1);setConfirm({item:active,action});
    }
  }
  async function decide(index:number) {
    if(!confirm || pending.current)return;
    setConfirm(undefined);
    if(index!==0)return;
    const {item,action}=confirm;
    pending.current=true;setBusy(true);
    try{
      const revision=item.revision ?? "";
      const raw=await (action==="delete" ? formalDelete(client,project,item.index,revision)
        : action==="dissolve" ? formalDissolve(client,project,item.index,revision)
        : trialTriage(client,project,item.index,action,revision));
      const result=legacyReceipt(action,item.index,raw,describe(item));
      feedback.show(t(result.message),{tone:result.tone});
    } catch(reason:any) {
      feedback.show(String(reason?.message||reason),{tone:"error"});
    } finally {
      reviewed.current=item;
      pending.current=false;setBusy(false);setLoading(true);refresh(i=>i+1);
    }
  }
  useManagedInput((input,key)=>{
    if(help.handle(input,key) || busy)return;
    if(confirm && (matchChord("left",input,key)||matchChord("right",input,key))){
      setAnswer(matchChord("left",input,key)?0:1);return;
    }
    if(!confirm && active && !loading){
      if(matchChord("enter",input,key)){if(choice)ask(choice);else setChoice(actions[0]);return;}
      if(choice && (matchChord("left",input,key)||matchChord("right",input,key))){
        const delta=matchChord("left",input,key)?-1:1;
        setChoice(actions[(actions.indexOf(choice)+actions.length+delta)%actions.length]);return;
      }
    }
    for(const event of (trial?resolveTrialKey:resolveFormalKey)(!!confirm,input,key)){
      switch(event.type){
        case "dismiss": if(choice)setChoice(undefined);else onDismiss(); break;
        case "move": if(!loading){setChoice(undefined);setSelected(i=>Math.max(0,Math.min(items.length-1,i+event.delta)));}break;
        case "triage": ask(event.action);break;
        case "delete":case "dissolve": ask(event.type);break;
        case "confirmMove":setAnswer(event.index);break;
        case "confirmCancel":setConfirm(undefined);break;
        case "confirmYes":void decide(answer);break;
      }
    }
  },{bindingContext:confirm?"":kind});

  if(confirm) return <ConfirmBox confirmSel={answer} onSelect={setAnswer} onActivate={index=>void decide(index)}
    title={t(legacyActions[confirm.action].label)+" · "+describe(confirm.item)+" · "+summary(confirm.item)}
    danger={t(effects[confirm.action])}/>;
  const enabled=!help.active && !busy && !loading;
  return <Box flexDirection="column" padding={1}>
    <Text bold>{t(trial?{en:"Legacy incoming changes",zh:"旧版试验传入变更"}:{en:"Legacy formal records",zh:"旧版正式记录"})} · {project}</Text>
    <FeedbackMessage feedback={feedback.message}/>
    {busy||loading?<Text dimColor>{t(busy?{en:"Working…",zh:"正在处理…"}:{en:"Reading…",zh:"正在读取…"})}</Text>
      :error?<Text color={colors.danger}>{error}</Text>
      :!items.length?<Text dimColor>{t(trial?{en:"No incoming changes.",zh:"尚无传入变更。"}:{en:"No legacy formal records.",zh:"尚无旧版正式记录。"})}</Text>
      :choice && active?<Box flexDirection="column">
        <Text bold>{describe(active)} · {state(active)}</Text>
        <Text>{summary(active)}</Text>
        {active.author?<Text dimColor>{active.author}</Text>:null}
        <PageActions items={actions.map(id=>({id,label:legacyActions[id].label,enabled}))} selected={choice}
          focused={enabled} onSelect={enabled?setChoice:undefined} onActivate={ask}/>
      </Box>:items.map((it,i)=>
        <NavigableListRow key={it.revision||it.index} selected={selected===i} onSelect={enabled?()=>setSelected(i):undefined}
          onActivate={()=>setChoice(actions[0])}>
          <SelectionText wrap="truncate-end">{truncate(`#${it.index}  ${describe(it)}  ${state(it)}  ${summary(it)}`,w)}</SelectionText>
        </NavigableListRow>)}
  </Box>;
}
