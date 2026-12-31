import type {RequestInputEvent,StreamActivity} from "../types.js";
import type {InputSourcePage,TraceInputSourceReader} from "./traceSource.js";

import type {Copy} from "../ui/pageContract.js";
import {label} from "../ui/runtimeLabels.js";

const sourceTypes:Record<string,Copy>={
  host_context_seed:{en:"Initial context",zh:"初始上下文"},
  host_context_update:{en:"Context update",zh:"上下文更新"},
  host_dynamic_envelope:{en:"Current task context",zh:"本轮任务上下文"},
  host_steering_delta:{en:"New runtime guidance",zh:"新增运行引导"},
  runtime_policy:{en:"Runtime policy",zh:"运行规则"},
};

export function inputSourceLabel(value:unknown,t:(copy:Copy)=>string) {
  const key=String(value ?? "");
  if (Object.hasOwn(sourceTypes,key)) return t(sourceTypes[key]!);
  if (key.startsWith("Tool details: ")) return t({en:"Tool details: ",zh:"工具详情："})+key.slice("Tool details: ".length);
  return label(key,t);
}

export const inputRecord=(value:unknown):Record<string,any> =>
  value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,any> : {};

/** Source metadata and content come from the saved dispatch snapshot only.
 * Missing snapshots remain unknown; current files/config never fill history. */
export function recordedInputSources(detail:unknown) {
  const saved=inputRecord(detail), provenance=inputRecord(saved.input_provenance);
  const exact=["canonical_provider_input","canonical_provider_input_sources"].includes(saved.representation) && provenance.schema_version===1;
  const messages=Array.isArray(saved.messages) ? saved.messages : [];
  const sources=exact && Array.isArray(provenance.sources)
    ? provenance.sources.flatMap((source:unknown,index:number)=>source && typeof source==="object" && !Array.isArray(source) ? [{
        id:`source-${index}`,source:source as Record<string,any>,source_index:index,
        content:Number.isInteger((source as any).message_index) ? inputRecord(messages[(source as any).message_index]).content : undefined,
      }] : []) : [];
  return {exact,provenance,sources};
}

/** The stats reader keeps its 12k display chunks while sharing the bounded
 * trace protocol with the main timeline. Positions count Unicode scalars. */
export const requestChunkSize=12000;
export async function readRequestChunk(read:TraceInputSourceReader,ref:string,index:number,offset:number,signal:AbortSignal):Promise<InputSourcePage> {
  const first=await read(ref,index,offset,signal);
  if(!first.has_more)return first;
  const next=await read(ref,index,first.next_offset,signal);
  if(first.total_chars!==next.total_chars)throw new Error("TRACE_INPUT_PAGE_INVALID");
  const chars=Array.from(first.text+next.text),end=Math.min(chars.length,requestChunkSize);
  return {...first,text:chars.slice(0,end).join(""),next_offset:offset+end,
    has_more:offset+end<first.total_chars,after:chars.slice(end,end+64).join("")};
}

/** Stable request identity is shared by live and original-trace projections. */
export function contextActivity(request:RequestInputEvent,ordinal:number,actor?:string) {
  const process_id=String(request.process_id || "");
  return {kind:"context" as const,request,process_id,actor_label:actor,
    record_id:`context:${request.trace_id || request.task_id || ""}:${process_id}:${request.seq ?? request.detail_ref ?? ordinal}`};
}

function samePreparation(start:RequestInputEvent, dispatch:RequestInputEvent) {
  return start.event==="provider_request_started" && !start.request_parameters
    && (start.process_id || "")===(dispatch.process_id || "")
    && ["trace_id","task_id","model","route_key","provider_id","request_id","step"].every(key=>
      start[key] == null || start[key] === "" || dispatch[key] == null || dispatch[key] === "" || start[key]===dispatch[key]);
}

/** Trace pages can start or end halfway through a request. Keep orphans,
 * and only pair a dispatch with the open preparation of its own process. */
export function recordedRequests<T extends RequestInputEvent>(events:readonly T[]):T[] {
  const rows:T[]=[];
  const prepared=new Map<string,number>();
  for(const event of events){
    const process=event.process_id || "";
    if(event.event==="provider_request_started"){
      if(event.request_parameters)prepared.delete(process);
      else prepared.set(process,rows.length);
      rows.push(event);
    }else if(event.event==="provider_request_parameters"){
      const at=prepared.get(process);
      prepared.delete(process);
      if(at!==undefined && samePreparation(rows[at]!,event)){
        rows[at]={...rows[at]!,...event};
      }else rows.push(event);
    }else if(["provider_request_failed","provider_response_completed","provider_response_incomplete","provider_usage"].includes(event.event)){
      prepared.delete(process);
    }
  }
  return rows;
}

/** A prepared request may be followed by its exact dispatch-parameter record.
 * Replace that preparation in place rather than drawing two context cards. */
export function withRequestContext(activity:StreamActivity[],request:RequestInputEvent,actor?:string):StreamActivity[] {
  const item=contextActivity(request,activity.length,actor);
  const duplicate=activity.findIndex(previous=>previous.kind==="context" && previous.record_id===item.record_id);
  if(duplicate>=0)return activity;
  if(request.event==="provider_request_parameters"){
    const index=activity.findLastIndex(previous=>previous.kind==="context" && previous.process_id===item.process_id);
    const previous=activity[index];
    if(previous?.kind==="context" && samePreparation(previous.request,request)){
      const result=activity.slice();
      result[index]={...previous,request:{...previous.request,...request}};
      return result;
    }
  }
  return [...activity,item];
}
