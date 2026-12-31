import type {Copy} from "./pageContract.js";

export const legacyActions = {
  edit: {flag:"updated",label:{en:"Edit message",zh:"修改说明"},done:{en:"Message updated",zh:"已修改说明"}},
  delete: {flag:"deleted",label:{en:"Delete",zh:"删除"},done:{en:"Record deleted",zh:"已删除记录"}},
  dissolve: {flag:"dissolved",label:{en:"Dissolve",zh:"拆解"},done:{en:"Record dissolved",zh:"已拆解记录"}},
  accept: {flag:"triaged",label:{en:"Accept",zh:"接收"},done:{en:"Change accepted",zh:"已接收变更"}},
  promote: {flag:"triaged",label:{en:"Move to workspace",zh:"转入工作区"},done:{en:"Workspace branch created",zh:"已创建工作区分支"}},
  discard: {flag:"triaged",label:{en:"Discard",zh:"丢弃"},done:{en:"Change discarded",zh:"已丢弃变更"}},
} as const;
export type LegacyAction=keyof typeof legacyActions;

export function legacyIndex(text?:string) {
  if(!text || !/^\d+$/.test(text))return undefined;
  const index=Number(text);
  return Number.isSafeInteger(index) ? index : undefined;
}

// This older API uses a zero-based index for commands and echoes it on
// completion. A resolved request alone says nothing about the actual effect.
export function legacyReceipt(action:LegacyAction,index:number,raw:unknown,reviewed?:string):{
  message:Copy;tone:"success"|"warning"|"error";
} {
  const row=legacyActions[action];
  // Only the slash command addresses an index. A refreshed panel may
  // already have a different record there when its feedback is visible.
  const target=reviewed || `#${index}`;
  const result=raw && typeof raw==="object" ? raw as Record<string,unknown> : {};
  if(result.index!==index || (row.flag==="triaged" && result.action!==action) || typeof result[row.flag]!=="boolean"
    || (result[row.flag] && (result.stale===true || !!result.failure_code))) {
    return {tone:"warning",message:{
      en:`${target} · ${row.label.en} — outcome unconfirmed. Check the list before retrying.`,
      zh:`${target} · ${row.label.zh}结果未确认，请先核对记录再重试。`,
    }};
  }
  if (result.stale === true && !result[row.flag]) {
    if(reviewed)return {tone:"warning",message:{
      en:`${target} · No change made. Review the latest list before trying again.`,
      zh:`${target} · 未做更改。请重新核对列表后再操作。`,
    }};
    const command = row.flag === "triaged" ? "/runtime trial" : "/runtime formal";
    return {tone:"warning",message:{
      en:`#${index} · No change made. Review the current record in ${command} first.`,
      zh:`#${index} · 未做更改。请先在 ${command} 核对当前记录。`,
    }};
  }
  if ((action==="promote" || action==="accept") && result.failure_code==="GIT_REPOSITORY_EXTENSION_UNSUPPORTED") {
    return {tone:"error",message:{
      en:`${target} · Transfer blocked. Check both repositories for unsupported Git configuration.`,
      zh:`${target} · 传入受阻，请检查两端仓库是否使用了不支持的 Git 配置。`,
    }};
  }
  return result[row.flag] ? {tone:"success",message:{en:`${target} · ${row.done.en}`,zh:`${target} · ${row.done.zh}`}}
    : {tone:"error",message:{
        en:`${target} · ${row.label.en} did not complete. Check the record and its current state.`,
        zh:`${target} · ${row.label.zh}未完成，请核对记录和当前状态。`,
      }};
}
