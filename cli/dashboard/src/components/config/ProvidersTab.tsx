import React,{memo,useEffect,useMemo,useRef,useState} from "react";
import {Box,Text} from "@anthropic/ink";
import {ConfirmAction} from "../ConfirmBox.js";
import {ProviderEditor} from "./ProviderEditor.js";
import {SelectionText} from "../Selection.js";
import {NavigableListRow} from "../NavigableListRow.js";
import {EnumValue, FormFieldRow} from "../FormFieldRow.js";
import {FeedbackMessage} from "../FeedbackMessage.js";
import {useCopy} from "../../ui/PageFrame.js";
import {useManagedInput,useContentViewport,ScrollableInputLayer} from "../../input/runtime.js";
import {useListNavigation} from "../../hooks/useListNavigation.js";
import {useLLMConfig,type LLMProvider} from "../../hooks/useLLMConfig.js";
import {useFeedback} from "../../hooks/useFeedback.js";
import {matchChord,chordLabel} from "../../input/bindings.js";
import {cycleChoiceIndex} from "../../input/choice.js";
import {isCommandMode} from "../../input/commandInput.js";
import {useCommandChoices} from "../../hooks/useCommandChoices.js";
import {colors,truncate,usePanelSize} from "../../theme/index.js";
import {geometry} from "../../theme/tokens.js";
import type {ConfigTabProps} from "./types.js";
import type {Suggestion} from "../CommandBar.js";
import {ModuleHelpBoundary,useModuleHelp} from "../ModuleHelpBoundary.js";

type Row={id:string;owner:string;slot?:number};
type RouteEdit={owner:string;slot?:number;value:string;revision:string};

/** One provider page; each root owns exactly its own two ordered backup slots. */
export const ProvidersTab=memo(function ProvidersTab(props:ConfigTabProps){return <ModuleHelpBoundary onFooter={props.onFooter}>{onFooter=><ScrollableInputLayer><ProvidersTabBody key={props.project} {...props} onFooter={onFooter}/></ScrollableInputLayer>}</ModuleHelpBoundary>;});
function ProvidersTabBody({client,project,cmdInput,onFooter,report,shell,contentFocused}:ConfigTabProps){
 const t=useCopy(),{w}=usePanelSize({widthOffset:4});
 const {providers,activeProvider,failoverEnabled,failoverRoutes,failoverRevision,configureFailover,routesUnverified,readFailover,error,health,loading,switchProvider,deleteProvider,fetchStatus}=useLLMConfig(client,project);
 const [editing,setEditing]=useState(false),[seed,setSeed]=useState<LLMProvider>(),[local,setLocal]=useState(false),[startModels,setStartModels]=useState(false),[startProbe,setStartProbe]=useState(false);
 const [selected,setSelected]=useState("enabled"),[routeEdit,setRouteEdit]=useState<RouteEdit|null>(null),[saving,setSaving]=useState(false),mutation=useRef(false);
 const [suggestionIdx,setSuggestionIdx]=useState(0),feedback=useFeedback({kind:"page",id:`config/providers:${project}`}),viewport=useContentViewport();
 const rows=useMemo<Row[]>(()=>[{id:"enabled",owner:""},...providers.flatMap(p=>[{id:"api:"+p.id,owner:p.id},{id:`backup:${p.id}:0`,owner:p.id,slot:0},{id:`backup:${p.id}:1`,owner:p.id,slot:1}])],[providers]);
 const current=rows.find(row=>row.id===selected)||rows[0]!;
 const move=useListNavigation(rows.map(row=>({id:row.id,enabled:true})),current.id,setSelected,viewport || {current:null});
 const owner=providers.find(p=>p.id===current.owner);
 // A route slot is a reference, never the target of a connection mutation.
 const selectedProvider=current.slot===undefined ? owner : undefined;
 const [deleting,setDeleting]=useState<LLMProvider>();
 const help=useModuleHelp();
 const activate=async(id:string)=>{
  if(mutation.current)return;
  if(id===activeProvider){feedback.show(t({en:"Already the current API",zh:"已是当前 API"}),{tone:"info"});return;}
  mutation.current=true;setSaving(true);feedback.clear();
  try{if(await switchProvider(id))feedback.show(t({en:`Switched to ${providers.find(p=>p.id===id)?.name||id}`,zh:`已切换至 ${providers.find(p=>p.id===id)?.name||id}`}),{tone:"success"});}
  finally{mutation.current=false;setSaving(false);}
 };
 useEffect(()=>{void fetchStatus();},[fetchStatus]);
 const choosingCommand = cmdInput.value.startsWith("/");
 useEffect(()=>{report({sub:Boolean(routeEdit||deleting||saving||choosingCommand),fullscreen:editing});},
   [editing,report,routeEdit,deleting,saving,choosingCommand]);
 const open=(p?:LLMProvider,kind:"remote"|"local"="remote",models=false,probe=false)=>{setSeed(p);setLocal(kind==="local");setStartModels(models);setStartProbe(probe);cmdInput.setValue("");setEditing(true);};
 const runCommand=(command:string)=>{
  const name=command.replace(/^[:\/]\s*/,"").trim();cmdInput.setValue("");feedback.clear();
  if(name==="help")help?.open("providers");else if(name==="new")open();else if(name==="local")open(undefined,"local");
  else if(name==="edit"&&selectedProvider)open(selectedProvider);
  else if(name==="models"&&selectedProvider)open(selectedProvider,"remote",true);
  else if(name==="test"&&selectedProvider)open(selectedProvider,"remote",false,true);
  else if(name==="delete"&&selectedProvider)setDeleting(selectedProvider);
  else if(name==="switch"&&selectedProvider)void activate(selectedProvider.id);
  else feedback.show(t({en:"Select an API connection first",zh:"请先选择 API 连接"}),{tone:"warning"});
 };
 const suggestions:Suggestion[]=cmdInput.value.startsWith("/")?[
  {label:t({en:"/help",zh:"/help"}),description:t({en:"Help",zh:"帮助"}),inputMode:"execute" as const},
  {label:t({en:"/new",zh:"/new"}),description:t({en:"Create provider",zh:"创建 Provider"}),inputMode:"execute" as const},
  {label:t({en:"/local",zh:"/local"}),description:t({en:"Create local API provider",zh:"创建本地 API Provider"}),inputMode:"execute" as const},
  {label:t({en:"/edit",zh:"/edit"}),description:t({en:"Edit selected provider",zh:"编辑所选 Provider"}),inputMode:"execute" as const},
  {label:t({en:"/delete",zh:"/delete"}),description:t({en:"Delete selected provider",zh:"删除所选 Provider"}),inputMode:"execute" as const},
 ].filter(item=>(selectedProvider||!["/edit","/delete"].includes(item.label))&&item.label.startsWith(cmdInput.value.toLowerCase())):[];
 const choices=useCommandChoices(cmdInput,suggestions,suggestionIdx,setSuggestionIdx,runCommand,
   contentFocused && !editing && !routeEdit && !deleting && !saving);
 useEffect(()=>{
  if(editing)return;
  if(!contentFocused || !choosingCommand || routeEdit || deleting || saving){
   onFooter({hidden:true}); return ()=>onFooter(null);
  }
  onFooter({kind:"command",cmdInput,suggestions,suggestionIdx:choices.index,onSuggestionSelect:setSuggestionIdx,onSuggestionActivate:choices.activate,
   cmdResult:"",statusText:""});return()=>onFooter(null);
 },[editing,contentFocused,routeEdit,deleting,selectedProvider,cmdInput,choosingCommand,onFooter,suggestionIdx,t,saving]);
 const beginRoute=(target:Row=current)=>{
  if(routeEdit || choosingCommand || mutation.current || loading)return;
  feedback.clear();
  setSelected(target.id);
  if(routesUnverified){
   mutation.current=true;setSaving(true);
   void readFailover().then(current=>{
    if(!current)feedback.show(t({en:"Still unable to read the saved queue",zh:"暂时仍无法读取备用顺序"}),{tone:"error"});
   }).finally(()=>{mutation.current=false;setSaving(false);});
   return;
  }
  setRouteEdit({owner:target.owner,slot:target.slot,
   value:target.slot===undefined?(failoverEnabled?"on":"off"):failoverRoutes[target.owner]?.[target.slot]||"",revision:failoverRevision});
 };
 const stepRoute=(direction:-1|1)=>{
  if(!routeEdit || mutation.current)return;
  const {owner,slot,value}=routeEdit;
  const other=slot===undefined?[]:(failoverRoutes[owner]||[]).filter((_,i)=>i!==slot);
  const choices=slot===undefined?["off","on"]:["",...providers.filter(p=>p.id!==owner&&!other.includes(p.id)).map(p=>p.id)];
  setRouteEdit({...routeEdit,value:choices[cycleChoiceIndex(choices.indexOf(value),direction,choices.length)]!});
 };
 const saveRoute=async()=>{
  if(!routeEdit||mutation.current)return;
  mutation.current=true;setSaving(true);feedback.clear();
  const edit=routeEdit,order=edit.slot===undefined?undefined:[...(failoverRoutes[edit.owner]||[])];
  if(order&&edit.slot!==undefined)order[edit.slot]=edit.value;
  try {
   const result=await configureFailover(edit.slot===undefined?edit.value==="on":failoverEnabled,order?.filter(Boolean),edit.owner||undefined,edit.revision);
   if(result.state!=="saved"){
    if(result.state!=="failed")setRouteEdit(null);
    feedback.show(result.state==="changed"
     ? t({en:"Settings changed. Check the current queue before editing again.",zh:"配置已变化，请核对当前顺序后再编辑"})
     : result.state==="unconfirmed"
       ? t({en:"Could not verify the saved queue. Enter reads it again.",zh:"未能核实备用顺序，按 Enter 重新读取"})
       : t({en:"Save failed. Check the queue before retrying.",zh:"保存失败，请核对备用顺序后重试"}),{tone:"error"});
    return;
   }
   setRouteEdit(null);
   const slot=edit.value?result.queue.indexOf(edit.value):-1;
   if(slot>=0)setSelected("backup:"+edit.owner+":"+slot);
   const moved=edit.slot===0&&!edit.value&&result.queue.length>0;
   feedback.show(moved
    ? t({en:"First backup cleared. The next backup moved up.",zh:"已清空第一项，后一项已前移"})
    : t({en:"Failover configuration saved",zh:"备用配置已保存"}),{tone:"success"});
  } finally {mutation.current=false;setSaving(false);}
 };
 useManagedInput((input,key)=>{
  if(!contentFocused||editing)return false;if(mutation.current)return true;
  if(routeEdit){
   if(matchChord("escape",input,key)){setRouteEdit(null);return true;}
   if(matchChord("left",input,key)||matchChord("right",input,key)){
    stepRoute(matchChord("right",input,key)?1:-1);
   }else if(matchChord("enter",input,key))void saveRoute();
   return true;
  }
  if(matchChord("escape",input,key)){if(cmdInput.value)cmdInput.setValue("");else shell.leaveContent();return true;}
  if(isCommandMode(cmdInput.value,input)){
   choices.handle(input,key);return true;
  }
  if(matchChord("up",input,key)||matchChord("shiftTab",input,key))move(-1);
  else if(matchChord("down",input,key)||matchChord("tab",input,key))move(1);
  else if(matchChord("enter",input,key)){
   if(current.id==="enabled"||current.slot!==undefined)beginRoute();
   else if(owner)void activate(owner.id);
  }
  return true;
 },{isActive:contentFocused&&!editing&&!deleting,clipboard:!routeEdit,inputTarget:routeEdit?"route-edit":"provider-commands"});
 if(deleting){
  const affected=providers.filter(p=>failoverRoutes[p.id]?.includes(deleting.id)).map(p=>p.name).join(", ");
  const next=providers.find(p=>p.id!==deleting.id)?.name ?? t({en:"none",zh:"无"});
  const impact=[affected?t({en:`Remove backup from ${affected}`,zh:`移除以下连接的备用项 · ${affected}`}) : "",
    deleting.id===activeProvider?t({en:`Next active connection · ${next}`,zh:`删除后启用 · ${next}`}) : ""].filter(Boolean).join(" · ");
  return <ConfirmAction title={t({en:`Delete connection ${deleting.name}?`,zh:`删除连接「${deleting.name}」？`})} danger={impact}
    onDecide={ok=>{
      setDeleting(undefined);if(!ok||mutation.current||selectedProvider?.id!==deleting.id)return;
      mutation.current=true;setSaving(true);
      void deleteProvider(deleting.id).then(done=>{if(done)setSelected("enabled");}).finally(()=>{mutation.current=false;setSaving(false);});
    }}/>;
 }
 if(editing)return <ProviderEditor client={client} project={project} cmdInput={cmdInput} onFooter={onFooter} seed={seed} local={local} initialModels={startModels} initialTest={startProbe} onDone={(saved,message)=>{setEditing(false);cmdInput.setValue("");feedback.show(message || "");if(saved)void fetchStatus();}}/>;
 const routeStatus=(id:string)=>{const state=health[id]?.breaker_state;const labels:Record<string,string>={closed:t({en:"routing enabled",zh:"路由已启用"}),open:t({en:"paused after failures",zh:"失败后暂时停用"}),half_open:t({en:"checking recovery",zh:"正在检查恢复"}),unavailable:t({en:"runtime status unavailable",zh:"运行时状态不可用"})};return state && labels[state] ? " · "+labels[state] : "";};
 const enabledLabel=t({en:"Automatic failover",zh:"自动备用切换"});
 const unknown=t({en:"Unverified",zh:"待核实"});
 const selectRow=(id:string)=>(contentFocused||shell.focusContent)&&!routeEdit&&!saving&&!choosingCommand
   ? ()=>{shell.focusContent?.();setSelected(id);} : undefined;
 return <Box flexDirection="column" minHeight={0}>
  <FormFieldRow label={enabledLabel} selected={contentFocused&&current.id==="enabled"} editing={Boolean(routeEdit&&routeEdit.slot===undefined)}
    enumField onSelect={selectRow("enabled")} onActivate={()=>beginRoute(rows[0])}>
    <EnumValue onStep={routeEdit && routeEdit.slot===undefined && !saving ? stepRoute : undefined} editing={Boolean(routeEdit&&routeEdit.slot===undefined)} value={routesUnverified ? unknown : (routeEdit&&routeEdit.slot===undefined ? routeEdit.value==="on" : failoverEnabled)
      ? t({en:"on",zh:"开启"}) : t({en:"off",zh:"关闭"})}/>
  </FormFieldRow>
  {routesUnverified&&!saving&&!feedback.message?<Text dimColor>{t({en:"On a failover row, Enter reads the saved order again.",zh:"选中备用设置后按 Enter 重新读取顺序。"})}</Text>:null}
  {loading?<Text dimColor>{t({en:"Loading…",zh:"正在读取…"})}</Text>:null}
  {!loading&&!providers.length?<Text dimColor>{t({en:"No API connections; use /new to add one",zh:"尚无 API 连接，输入 /new 添加"})}</Text>:null}
  {providers.map(p=><Box key={p.id} flexDirection="column" flexShrink={0}>
   <NavigableListRow selected={contentFocused&&current.id==="api:"+p.id} onSelect={selectRow("api:"+p.id)} onActivate={()=>void activate(p.id)}>
    <Text color={p.id===activeProvider?colors.success:undefined} dimColor={p.id!==activeProvider}>{p.id===activeProvider?"● ":"○ "}</Text>
    <SelectionText wrap="truncate-end">{p.name}{routeStatus(p.id)}</SelectionText>
   </NavigableListRow>
   {[0,1].map(slot=>{
     const edit=routeEdit?.owner===p.id&&routeEdit.slot===slot;
     const id=edit?routeEdit!.value:failoverRoutes[p.id]?.[slot];
     const value=routesUnverified?unknown:providers.find(candidate=>candidate.id===id)?.name || t({en:"not configured",zh:"未配置"});
     const focused=contentFocused&&current.id===`backup:${p.id}:${slot}`&&!choosingCommand;
     const position=slot===1&&!failoverRoutes[p.id]?.[0]
       ? t({en:"Empty slots are skipped · first backup",zh:"跳过空位，保存后排第一"})
       : slot===0 ? t({en:"First backup",zh:"第 1 备用位"}) : t({en:"Second backup",zh:"第 2 备用位"});
     const hint=focused&&!routesUnverified?[p.name,position,failoverEnabled
       ? t({en:"Auto failover on",zh:"自动备用已开启"}) : t({en:"Auto failover off",zh:"自动备用已关闭"})].join(" · "):"";
     return <Box key={slot} paddingLeft={geometry.field.gap} flexDirection="column" flexShrink={0}>
       <FormFieldRow label="" suffix="" muted={!failoverEnabled} selected={contentFocused&&current.id===`backup:${p.id}:${slot}`} editing={edit}
        enumField onSelect={selectRow(`backup:${p.id}:${slot}`)} onActivate={()=>beginRoute({id:`backup:${p.id}:${slot}`,owner:p.id,slot})}>
         <Box flexDirection={w<80?"column":"row"} minWidth={0}>
          <EnumValue value={value} editing={edit} onStep={edit && !saving ? stepRoute : undefined}
            maxWidth={focused&&w>=80?Math.floor(w/3):Math.max(3,w-geometry.field.gap)}/>
          {hint?<Box paddingLeft={w<80?0:geometry.field.gap} minWidth={0}><Text dimColor>{hint}</Text></Box>:null}
         </Box>
       </FormFieldRow>
     </Box>;
   })}
  </Box>)}
  {saving?<Text dimColor>{t(routesUnverified?{en:"Reading backup order…",zh:"正在读取备用顺序…"}:{en:"Applying…",zh:"正在应用…"})}</Text>:null}
  <FeedbackMessage feedback={feedback.message}/>{error?<Text color={colors.danger}>{error}</Text>:null}
 </Box>;
}
