// A tool owns one result with a preview and an on-demand original.
import React, {useCallback,useEffect,useMemo,useState} from "react";
import {Box,Text} from "@anthropic/ink";
import type {ToolCallCard} from "../types.js";
import type {TraceBodyReader} from "../chat/traceSource.js";
import {colors,displayWidth,formatDuration,truncate} from "../theme/index.js";
import {Disclosure} from "./Disclosure.js";
import {TraceContent} from "./TraceContent.js";
import {DiffView} from "./DiffView.js";
import {parseUnifiedDiff} from "../utils/diff.js";
import {useSharedClock} from "../hooks/useSharedClock.js";
import {useCopy} from "../ui/PageFrame.js";
import {timelineFromTrace} from "../chat/turnTimeline.js";
import {actorLabelCopy} from "../daemon/agentLabels.js";
import {visibleSections,materializeToolDetail,toolArgumentSummary,toolDisplayText,toolSectionPrefix,toolDiagnostic} from "../chat/toolResult.js";
import {geometry} from "../theme/tokens.js";
import {useDisclosureState} from "../hooks/useDisclosureState.js";
import {DetailViewport} from "./DetailViewport.js";
import {TraceSourceText} from "./TraceSourceText.js";
import {VirtualContent} from "./VirtualContent.js";
import {VerbatimText} from "./VerbatimText.js";

function NativeRecovery({data, width}: {data: Record<string,unknown>; width: number}) {
  const t = useCopy();
  const fields = [
    ["launch_state", t({en:"Launch",zh:"是否启动"})], ["cleanup_state", t({en:"Cleanup",zh:"清理状态"})],
    ["effect_state", t({en:"Effect",zh:"效果状态"})], ["formal_effect_state", t({en:"Workspace effect",zh:"工作区效果"})],
    ["output_publication", t({en:"Output publication",zh:"候选发布状态"})],
  ] as const;
  const names: Record<string, string> = {
    unknown: t({en:"unknown",zh:"未知"}), not_started: t({en:"not started",zh:"未启动"}),
    started: t({en:"started",zh:"已启动"}), confirmed: t({en:"confirmed",zh:"已确认"}),
    unconfirmed: t({en:"unconfirmed",zh:"未确认"}), not_committed: t({en:"not committed",zh:"未提交"}),
    committed: t({en:"committed",zh:"已提交"}), partial: t({en:"partial",zh:"部分完成"}),
    ambiguous: t({en:"ambiguous",zh:"结果不确定"}),
  };
  const status = (value: unknown) => names[String(value)] ?? String(value);
  const facts = (source: Record<string,unknown>) => fields.flatMap(([key, label]) =>
    typeof source[key] === "string" ? [`${label} ${status(source[key])}`] : []).join(" · ");
  const earlier = Array.isArray(data.earlier_invocations) ? data.earlier_invocations.filter(item => item && typeof item === "object") : [];
  return <Box flexDirection="column" flexShrink={0}>
    <Text bold>{t({en:"Current invocation",zh:"本次调用"})}</Text>
    {facts(data) ? <Text>{facts(data)}</Text> : null}
    {earlier.length ? <Text bold>{t({en:"Earlier blocking invocations",zh:"历史阻塞调用"})}</Text> : null}
    {earlier.map((item, index) => <Text key={index}>{facts(item) || t({en:"Outcome unknown",zh:"结果未知"})}</Text>)}
    {typeof data.earlier_invocation_count === "number" && data.earlier_invocation_count > earlier.length
      ? <Text dimColor>{t({en:`${data.earlier_invocation_count} earlier invocations in total`,zh:`共 ${data.earlier_invocation_count} 个历史阻塞调用`})}</Text> : null}
    {typeof data.guidance === "string" && data.guidance ? <>
      <Text bold>{t({en:"Recovery guidance",zh:"恢复指引"})}</Text><VerbatimText content={data.guidance} width={width}/>
    </> : null}
  </Box>;
}

function completedEdit(tool:ToolCallCard) {
  return tool.tool_name==="edit_file" && (tool.state==="completed" || !tool.state && tool.allowed && !tool.is_running);
}
function ToolBody({tool,width}: {tool:ToolCallCard;width:number}) {
  const t=useCopy();
  const files=useMemo(()=>tool.diff ? parseUnifiedDiff(tool.diff) : [],[tool.diff]);
  if(files.length)return <DiffView files={files} marginTop={0}/>;
  if(completedEdit(tool))return <Text dimColor>{t({en:"No file diff recorded",zh:"未记录文件差异"})}</Text>;
  const output=toolDisplayText(tool,t);
  return output ? <VerbatimText content={output} width={width}/> : null;
}
function ResolvedArguments({tool,onSummary}:{tool:ToolCallCard;onSummary:(summary:string)=>void}) {
 const summary=useMemo(()=>toolArgumentSummary(tool),[tool.arguments,tool.argument_preview,tool.target,tool.tool_name]);
 useEffect(()=>{if(summary)onSummary(summary);},[summary,onSummary]);
 return null;
}
type SavedBodyProps={tool:ToolCallCard;read:TraceBodyReader;width:number;onSummary:(summary:string)=>void;onEmpty:()=>void;onErrorText?:(text:string)=>void};

function EmptyToolBody({onEmpty}:{onEmpty:()=>void}) {
 useEffect(onEmpty,[onEmpty]);
 return null;
}
function PagedBody({tool,read,width,onSummary,onEmpty,onErrorText}:SavedBodyProps) {
 const t=useCopy();
 return <TraceContent detailRef={tool.detail_ref!} readDetail={read.recordSources}>
  {(saved:any)=>{
   if(!saved)return tool.diff ? <ToolBody tool={tool} width={width}/> : null;
   if(saved.has_diff || completedEdit(tool) || saved.dashboard!==true || !Array.isArray(saved.sources))
    return <RecordedBody tool={tool} read={read} width={width} onSummary={onSummary} onEmpty={onEmpty} onErrorText={onErrorText}/>;
   const sources=visibleSections(tool,saved.sources as Array<{source_index:number;total_chars:number;kind:string}>);
   return <Box flexDirection="column">
    <ResolvedArguments tool={{...tool,argument_preview:saved.argument_preview}} onSummary={onSummary}/>
    {!sources.length ? <EmptyToolBody onEmpty={onEmpty}/> : <VirtualContent itemKeys={sources.map(source=>String(source.source_index))} minimumItems={1} layoutKey={width}
     estimateRows={(_key,index)=>Math.max(1,Math.ceil(sources[index]!.total_chars/width))}>
     {index=>{
       const source=sources[index]!;
       const prefix=toolSectionPrefix(source.kind,source.total_chars>0,t);
       return source.total_chars ? <TraceSourceText reference={tool.detail_ref!} index={source.source_index} read={read.recordSource!}
        width={width} totalChars={source.total_chars} prefix={prefix}
        onCompleteText={source.kind==="error" ? onErrorText : undefined}
        formatComplete={source.kind==="error" ? text=>toolDiagnostic(tool.tool_name,text,t) : undefined}/> : <Text dimColor>{prefix}</Text>;
     }}
    </VirtualContent>}
   </Box>;
  }}
 </TraceContent>;
}
function RecordedBody({tool,read,width,onSummary,onEmpty,onErrorText}:SavedBodyProps) {
  return <TraceContent references={tool.detail_ref ? undefined : tool.trace_refs} read={read}>{events=>{
    const exact=events ? timelineFromTrace(events,tool.process_id).tools.find(item=>item.tool_call_id===tool.tool_call_id && item.process_id===tool.process_id) : undefined;
    const recorded=exact ? {...tool,...exact,
      ...(tool.state === "unresolved" ? {state:tool.state,blocked_reason:tool.blocked_reason,allowed:false,is_running:false} : {})} : tool;
    if(!tool.detail_ref && recorded.detail_ref && read.recordSources && read.recordSource)
      return <PagedBody tool={recorded} read={read} width={width} onSummary={onSummary} onEmpty={onEmpty} onErrorText={onErrorText}/>;
    return <TraceContent detailRef={recorded.detail_ref || ""} readDetail={read?.detail}>
      {(detail:unknown)=>{
        const full=materializeToolDetail(recorded,detail);
        const awaiting=Boolean(read?.detail && recorded.detail_ref && !detail);
        return <><ResolvedArguments tool={full} onSummary={onSummary}/>
          {awaiting && !full.diff && full.source_text===undefined ? null : <ToolBody tool={full} width={width}/>}
        </>;
      }}
    </TraceContent>;
  }}</TraceContent>;
}
export function ToolCallDisplay({tool,expanded:defaultExpanded=false,width,displayName,count=1,countUnit="calls",readBody,children}: {
  tool:ToolCallCard;expanded?:boolean;width?:number;displayName?:string;count?:number;
  countUnit?:"calls"|"requests"|"pages";
  readBody?:TraceBodyReader;children?:React.ReactNode;
}) {
  const t=useCopy();
  const [expanded,setExpanded]=useDisclosureState(defaultExpanded,'tool:'+JSON.stringify([tool.process_id,
    tool.tool_call_id||tool.detail_ref||[tool.tool_name,tool.timestamp,tool.target],Boolean(children)]));
  const identity=JSON.stringify([tool.process_id,tool.tool_call_id,tool.detail_ref,tool.trace_refs]);
  const [loadedSummary,setLoadedSummary]=useState<{identity:string;summary:string}>();
  const [emptyIdentity,setEmptyIdentity]=useState<string>();
  // Keep the standalone reason until this exact saved error has actually
  // loaded. Metadata, unrelated output and incomplete pages cannot replace it.
  const [shownReason,setShownReason]=useState<{identity:string;reason:string}>();
  const onErrorText=useCallback((text:string)=>{
    if(text && text===tool.blocked_reason)setShownReason(prev=>
      prev?.identity===identity && prev.reason===text ? prev : {identity,reason:text});
  },[identity,tool.blocked_reason]);
  const onEmpty=useCallback(()=>setEmptyIdentity(identity),[identity]);
  const [previewOverflow,setPreviewOverflow]=useState(false);
  const onSummary=useCallback((summary:string)=>setLoadedSummary(previous=>previous?.identity===identity && previous.summary===summary
    ? previous : {identity,summary}),[identity]);
  const projectedArguments=useMemo(()=>toolArgumentSummary(tool),[tool.argument_preview,tool.tool_name]);
  const argumentsText=loadedSummary?.identity===identity ? loadedSummary.summary : projectedArguments;
  const state=tool.state ?? (tool.is_running ? "running" : tool.allowed ? "completed" : "error");
  const running=state==="running";
  const now=useSharedClock(100,running);
  const started=Date.parse(tool.timestamp) || now;
  const duration=running ? Math.max(0,now-started) : Math.max(0,tool.duration_ms || 0);
  const showDuration=running || duration>0;
  const durationLabel=showDuration ? formatDuration(duration) : "";
  const stateLabel=state==="unresolved" ? t({en:"Unconfirmed",zh:"状态未确认"})
    : state==="cancelled" ? t({en:"Cancelled",zh:"已取消"})
    : state==="blocked" ? t({en:"Blocked",zh:"未放行"}) : "";
  const budget = Math.max(0,(width || 80) - displayWidth(displayName || tool.tool_name) - displayWidth(durationLabel)
    - displayWidth(stateLabel) - (tool.actor_label ? displayWidth(t(actorLabelCopy(tool.actor_label)))+3 : 0) - 8);
  const argumentLabel = budget > 0 ? truncate(argumentsText,budget) : "";
  const exclude = tool.argument_preview?.version === 1 && typeof tool.argument_preview.exclude === "string"
    ? t({en:`Exclude ${tool.argument_preview.exclude}`,zh:`排除 ${tool.argument_preview.exclude}`}) : "";
  const supplemental = [argumentLabel !== argumentsText ? argumentsText : "", exclude].filter(Boolean).join(" · ");
  // A declined invocation produced no tool output. Its error body is guidance for the agent.
  const declined=state==="blocked" && tool.approval==="denied" && !tool.recovery && !tool.diff;
  const saved = !declined && !running && state !== "pending" && Boolean(readBody && (
    tool.trace_refs?.length || tool.detail_ref && (readBody.detail || readBody.recordSources && readBody.recordSource)));
  const resultText=declined ? undefined : toolDisplayText(tool,t);
  const hasBody = Boolean(resultText || tool.diff || completedEdit(tool));
  const readSaved = saved && (expanded || !tool.diff && tool.source_text === undefined);
  const status = running ? t({en:"Running…",zh:"正在执行…"}) : "";
  const savedBodyPending = saved && emptyIdentity!==identity && tool.display_preview===undefined;
  const preview = !children && Boolean(supplemental || hasBody || savedBodyPending || status || tool.recovery);
  const expandable = Boolean(children || preview && (expanded || previewOverflow));
  const msg=children ? "" : tool.approval==="approved" ? t({en:"AUTO approval granted",zh:"AUTO 审批通过"})
    : tool.approval==="approved_then_blocked" ? t({en:"Approved, blocked by current rules before launch",zh:"已批准，当前规则阻止执行，未启动"})
    : tool.approval==="denied" ? t({en:"Permission declined, not started",zh:"授权已拒绝，未启动"})
    : tool.approval==="blocked" ? t({en:"AUTO blocked",zh:"AUTO 已阻止"}) : "";
  const resultInBody = !tool.diff ? resultText : undefined;
  const reason=!declined && tool.blocked_reason && toolDiagnostic(tool.tool_name,tool.blocked_reason,t);
  const reasonInBody = !children && reason && (resultInBody?.includes(reason) ||
    (readSaved && shownReason?.identity===identity && shownReason.reason===tool.blocked_reason));
  const note=[msg,reasonInBody ? undefined : reason].filter(Boolean).join(" · ");
  // Disclosure reserves one indent for the activity marker. Nest the guide under the label.
  const guideInset=2*geometry.record.indent;
  const railWidth=guideInset+geometry.record.indent;
  const rail=<Box width={railWidth} paddingLeft={guideInset} flexShrink={0}><Text dimColor>└</Text></Box>;
  return <><Disclosure expanded={expanded && expandable} expandable={expandable} preview={preview}
    running={running} focusable clickHeader={Boolean(children)} onToggle={()=>setExpanded(current=>!current)} label={<>
      {tool.actor_label ? <Text color={colors.chat.reasoningFg}>{t(actorLabelCopy(tool.actor_label))} · </Text> : null}
      <Text color={state==="error" ? colors.danger : colors.chat.reasoningFg}>{displayName || tool.tool_name}{count>1
        ? countUnit==="pages" ? t({en:` ${count} web pages`,zh:` ${count} 个网页`})
        : countUnit==="requests" ? t({en:` · ${count} requests`,zh:` ${count} 次`})
        : t({en:` · ${count} calls`,zh:` ${count} 次调用`}) : ""}</Text>
      {argumentLabel ? <Text color={colors.chat.reasoningFg}>({argumentLabel})</Text> : null}
      {stateLabel ? <Text dimColor> · {stateLabel}</Text> : null}
      {showDuration ? <Text dimColor>  {durationLabel}</Text> : null}
    </>}>
    {toggle=>children || (preview ? <Box minWidth={0}>{rail}<Box flexGrow={1} minWidth={0} flexDirection="column">
      <DetailViewport mode={expanded ? "full" : "preview"} onClose={expanded ? toggle : undefined}
        onToggleReading={toggle} onPreviewOverflowChange={setPreviewOverflow} deferRead={readSaved && !expanded}
        width={Math.max(1,(width||80)-railWidth)} framed={false} surface="tool">
        {(bodyWidth,visible)=><>
          {supplemental ? <Text dimColor wrap="wrap">{supplemental}</Text> : null}
          {tool.recovery ? <NativeRecovery data={tool.recovery} width={bodyWidth}/> : null}
          {readSaved && visible
            ? tool.detail_ref && readBody?.recordSources && readBody.recordSource
              ? <PagedBody tool={tool} read={readBody} width={bodyWidth} onSummary={onSummary} onEmpty={onEmpty} onErrorText={onErrorText}/>
              : <RecordedBody tool={tool} read={readBody!} width={bodyWidth} onSummary={onSummary} onEmpty={onEmpty} onErrorText={onErrorText}/>
            : readSaved ? <Text dimColor>{t({en:"Loading recorded content…",zh:"正在读取已记录正文…"})}</Text>
              : hasBody ? <ToolBody tool={tool} width={bodyWidth}/>
              : status ? <Text dimColor>{status}</Text> : null}
        </>}
      </DetailViewport>
    </Box></Box> : null)}
  </Disclosure>
  {note ? <Box>{rail}<Box minWidth={0} paddingLeft={geometry.record.toolDetailPaddingX}>
    <Text color={tool.approval==="approved" ? colors.chat.reasoningFg : undefined} dimColor
      wrap="truncate-end">{note}</Text></Box></Box> : null}</>;
}
