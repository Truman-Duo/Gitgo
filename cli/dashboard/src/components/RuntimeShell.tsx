import type {Copy} from "../ui/pageContract.js";

export const RUNTIME_TABS = [
  { id: "lesson" },
  { id: "contract" },
  { id: "governance" },
  { id: "memory" },
  { id: "context" },
  { id: "tools" },
  { id: "mechanisms" },
] as const;

export function runtimeTabs(t:(value:Copy)=>string, pendingCount=0) {
 const labels=[t({en:"experience",zh:"经验"}),t({en:"contract",zh:"契约"}),t({en:"governance",zh:"治理"}),
  t({en:"snapshots",zh:"记忆快照"}),t({en:"context",zh:"上下文"}),t({en:"actions",zh:"自定义动作"}),t({en:"mechanisms",zh:"任务机制"})];
 return RUNTIME_TABS.map((item,index)=>({...item,label:
   item.id==="lesson" && pendingCount > 0 ? `${labels[index]} (${pendingCount})` : labels[index]!}));
}
