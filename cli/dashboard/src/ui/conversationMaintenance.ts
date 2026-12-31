import type {Copy} from "./pageContract.js";

// Host/daemon errors may carry process ids after the operation code. The
// command and its drawer should describe the same recovery action.
const failures:Record<string,Copy>={
 SESSION_UNDO_UNAVAILABLE:{en:"No saved turn is available to rewind.",zh:"没有可撤回的历史轮次。"},
 SESSION_UNDO_PROCESS_TREE_ACTIVE:{en:"Finish or stop the task and its subprocesses before rewinding.",zh:"请先结束或停止任务及其子进程，再撤回对话。"},
 SESSION_UNDO_STALE_PREVIEW:{en:"The conversation changed. Open /undo again to review the current turn.",zh:"对话已变化，请重新打开 /undo 核对当前轮次。"},
 SESSION_UNDO_CHECKPOINT_NOT_FOUND:{en:"That turn is no longer available. Open /undo again.",zh:"该轮次已不可用，请重新打开 /undo。"},
 SESSION_UNDO_SNAPSHOT_INVALID:{en:"The saved conversation could not be read.",zh:"无法读取已保存的对话。"},
 SESSION_UNDO_STORAGE_UNAVAILABLE:{en:"Conversation storage is unavailable.",zh:"对话存储暂不可用。"},
 PROCESS_NOT_FOUND:{en:"No saved conversation was found for this task.",zh:"未找到此任务的已存对话。"},
 PROCESS_BUSY:{en:"Finish the current task before confirming compaction.",zh:"请等待当前任务结束后再确认压缩。"},
 CONTEXT_LIMIT_CONFIGURATION_INVALID:{en:"Check the model's context limit in /config before retrying.",zh:"请在 /config 核对模型上下文上限后再重试。"},
};

export function maintenanceIssue(error:unknown): Copy | undefined {
 const detail=String(error instanceof Error?error.message:error);
 for(const code of detail.split(/:\s*/,3)){
  if(Object.hasOwn(failures,code))return failures[code];
  if(code.startsWith("LLM not configured."))return {en:"Configure a model in /config before compacting.",zh:"请先在 /config 配置模型，再压缩上下文。"};
  if(code.startsWith("Compaction approval is missing or stale"))return {en:"This confirmation has expired. Open /compact again.",zh:"压缩确认已过期，请重新打开 /compact。"};
 }
 return undefined;
}
