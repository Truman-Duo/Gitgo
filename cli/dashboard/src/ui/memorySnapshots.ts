import type {Copy} from "./pageContract.js";
import type {FeedbackTone} from "../hooks/useFeedback.js";

export type SnapshotGroup = {timestamp:string;sources:string[]};
export const noBackup:Copy={
  en:"No backup location is configured for this project. Snapshots are unavailable.",
  zh:"此项目尚未配置备份位置，暂时无法创建或恢复快照。",
};
export function needsBackup(error:unknown):boolean {
  return typeof error==="object" && error!==null && "code" in error && error.code==="NO_BACKUP_CONFIGURED"
    || /^(?:Error: )?NO_BACKUP_CONFIGURED(?::|$)/.test(String((error as Error)?.message || error));
}

// The native restore operation selects every source at this timestamp.
export function snapshotGroups(rows:readonly {timestamp:string;source:string}[]):SnapshotGroup[] {
  const groups=new Map<string,Set<string>>();
  for(const {timestamp,source} of rows){
    if(!timestamp || !source) continue;
    const group=groups.get(timestamp) ?? new Set<string>();
    group.add(source);groups.set(timestamp,group);
  }
  return Array.from(groups,([timestamp,sources])=>({timestamp,sources:[...sources]}));
}
export function snapshotLabel(group:SnapshotGroup):string {
  const when=group.timestamp.replace(/^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)(?:_(\d{6})_[a-f\d]{12})?$/i,
    (_,year,month,day,h,m,s,part)=>`${year}-${month}-${day} ${h}:${m}:${s}${part ? "."+part : ""}`);
  return [when,...group.sources].join(" · ");
}

type SnapshotOutcome = {message:Copy;tone:FeedbackTone};
export function snapshotOutcome(kind:"snapshot"|"restore",value:unknown):SnapshotOutcome {
  const result=(value||{}) as Record<string,unknown>;
  const create=kind==="snapshot";
  const members=create ? result.snapped : result.restored;
  if(result.status==="no_sources") return {tone:"info",message:{
    en:"No tool memory files were found. No snapshot was created.",zh:"未找到工具记忆文件，没有创建快照。"}};
  if(result.effect_state==="partial") return {tone:"warning",message:{
    en:"Only part of the snapshot operation succeeded. Check the recorded sources before retrying.",
    zh:"只有部分来源处理成功，请先核对记录再决定是否重试。"}};
  if(result.effect_state==="ambiguous" || result.execution_state==="unknown")
    return {tone:"warning",message:{en:"The result is uncertain. Check the files before retrying.",zh:"操作结果未确定，请先核对文件，避免重复执行。"}};
  if(result.error){
    const code=String(result.error);
    return {tone:"error",message:create ? {en:`Snapshot failed (${code})`,zh:`创建快照失败（${code}）`}
      : {en:`Restore failed (${code})`,zh:`恢复快照失败（${code}）`}};
  }
  if(!create && result.changed===false) return {tone:"info",message:{
    en:"No files changed during restore.",zh:"此次恢复没有改动文件。"}};
  if(result.effect_state==="not_committed" || !Array.isArray(members) || !members.length)
    return {tone:"warning",message:{en:"The operation was not confirmed. Check the saved state.",zh:"尚未确认操作已生效，请核对保存状态。"}};
  if(Array.isArray(result.warnings) && result.warnings.length)
    return {tone:"warning",message:create
      ? {en:"Snapshot created. Check pending cleanup before repeating.",zh:"快照已创建，清理仍待核实，请勿重复创建。"}
      : {en:"Snapshot restored. Check pending cleanup before repeating.",zh:"快照已恢复，清理仍待核实，请勿重复恢复。"}};
  return {tone:"success",message:create ? {en:"Snapshot created",zh:"已创建快照"} : {en:"Snapshot restored",zh:"已恢复快照"}};
}
