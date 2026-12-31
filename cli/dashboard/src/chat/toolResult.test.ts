import {expect,test} from "bun:test";
import {materializeToolDetail,toolArgumentSummary,toolDisplayText,toolResultFacts,permissionStop} from "./toolResult.js";
import type {ToolCallCard} from "../types.js";
const approvalStop = {
  event:"tool_result" as const, seq:2, time:"", process_id:"worker", task_id:"task-a",
  tool_name:"read_file", tool_call_id:"second", is_error:true,
  receipt:{tool_name:"read_file", succeeded:false, error_code:"TASK_EXECUTION_POLICY_DENIED",
    execution_state:"not_started", approval_before_policy_denial:{
      tool_call_id:"second", task_id:"task-a", decision_id:"grant", user_action:"allow_once",
      execution_state:"not_started", policy_revision:2}},
};

test("only the matching Host receipt can describe a granted but prevented call", () => {
  const {receipt}=approvalStop;
  const proof=receipt.approval_before_policy_denial;
  expect(permissionStop(approvalStop)).toBe("approved_then_blocked");
  expect(permissionStop({...approvalStop,receipt:{...receipt,approval_before_policy_denial:
    {...proof,user_action:"allow_task"}}})).toBe("approved_then_blocked");
  for (const diff of [{rolled_back:true},{is_error:false},{task_id:"other"},{tool_name:"write_file"},
    {tool_call_id:"other"},{receipt:undefined},{receipt:{...receipt,approval_before_policy_denial:undefined}},
    {receipt:{...receipt,execution_state:"unknown"}},{receipt:{...receipt,succeeded:true}},
    {receipt:{...receipt,native_invocations:[{}]}},{receipt:{...receipt,launch_state:"started"}},
    {receipt:{...receipt,approval_before_policy_denial:{...proof,user_action:"deny"}}},
    {receipt:{...receipt,approval_before_policy_denial:{...proof,decision_id:""}}}]) {
    expect(permissionStop({...approvalStop,...diff})).toBeUndefined();
  }
  expect(permissionStop({...approvalStop,receipt:{tool_name:"read_file",succeeded:false,
    execution_state:"not_started",error_code:"TOOL_PERMISSION_DENIED"}})).toBe("denied");
  const textOnly={...approvalStop,receipt:{},error:"TOOL_PERMISSION_DENIED"};
  expect(permissionStop(textOnly)).toBeUndefined();
});

const patch="--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-old\n+new\n";
test("only Gitgo capability errors are localized, never a document or recorded program output",()=>{
 const text="Auto search needs either provider-hosted search or a configured SearXNG endpoint.";
 const card:ToolCallCard={tool_name:"configure_capability",target:"",allowed:false,status_label:"",duration_ms:1,timestamp:"",
   display_preview:[{kind:"error",text}]};
 const zh=(copy:{zh:string})=>copy.zh;
 expect(toolDisplayText(card,zh)).toContain("SearXNG 端点");
 expect(toolDisplayText(card,copy=>copy.en)).toBe("Error · "+text);
 expect(toolDisplayText({...card,tool_name:"read_file"},zh)).toContain(text);
 expect(toolDisplayText({...card,source_text:text},zh)).toBe(text);
 expect(toolDisplayText({...card,display_preview:[{kind:"stderr",text}]},zh)).toContain(text);
 expect(toolDisplayText({...card,display_preview:[{kind:"error",text:text+" details"}]},zh)).toContain(text+" details");
});

test("file parameters are a readable inline path and requested range; body stays original source",()=>{
  const tool:ToolCallCard={tool_name:"read_file",target:"",allowed:true,status_label:"OK",duration_ms:1,timestamp:"",
    arguments:{path:"src/中文.ts",offset:10,limit:20},
    argument_preview:{version:1,path:"src/中文.ts",offset:10,limit:20}};
  expect(toolArgumentSummary(tool)).toBe("src/中文.ts:11–30");
  expect(materializeToolDetail(tool,{arguments:tool.arguments,formatted_result:'{"content":"wrapped"}',
    data:{content:"const original = '正文';"}}).source_text).toBe("const original = '正文';");
});
test("multi-range headers retain request order while each result labels its own returned lines",()=>{
  const tool:ToolCallCard={tool_name:"read_file",target:"",allowed:true,status_label:"OK",duration_ms:1,timestamp:"",
    argument_preview:{version:1,path:"src/file.ts",ranges:[{offset:2,limit:5},{offset:0,limit:1}]},
    display_preview:[{kind:"read_range",text:"3–4"},{kind:"content",text:"三\nfour"},
      {kind:"read_range",text:"1–1"},{kind:"content",text:"one"}]};
  expect(toolArgumentSummary(tool)).toBe("src/file.ts:3–7, 1–1");
  expect(toolDisplayText(tool,copy=>copy.zh)).toBe("行号 · 3–4\n三\nfour\n行号 · 1–1\none");
  expect(toolArgumentSummary({...tool,argument_preview:{version:1,path:"src/file.ts",ranges:[{offset:-1,limit:5}]}})).toBe("src/file.ts");
});

test("full recorded arguments/result/diff replace transport previews without changing the source objects",()=>{
  const tool:ToolCallCard={tool_name:"edit_file",target:"",allowed:true,status_label:"OK",duration_ms:1,timestamp:"",result_text:"preview"};
  const saved={arguments:{path:"original.py"},formatted_result:"full saved result",data:{diff:patch}};
  const original=JSON.stringify([tool,saved]);
  expect(materializeToolDetail(tool,{legacy_detail:saved})).toMatchObject({arguments:saved.arguments,result_text:saved.formatted_result,diff:patch});
  expect(JSON.stringify([tool,saved])).toBe(original);
});

test("approval belongs to the exact call and preserves an independent rule refusal",()=>{
  const tool_approval={decision_id:"decision-a",tool_call_id:"a",mode:"auto",user_action:"allow_once"};
  const receipt={error_code:"TASK_EXECUTION_POLICY_DENIED",execution_state:"not_started",tool_approval};
  const diagnostics={native_recovery:{launch_state:"not_started",cleanup_state:"confirmed"},error_info:{message:"Rule rejected this operation"}};
  expect(toolResultFacts({is_error:true,tool_call_id:"a",receipt,diagnostics})).toMatchObject({
    approval:"approved_then_blocked",state:"blocked",blocked_reason:"Rule rejected this operation",
    recovery:{launch_state:"not_started",cleanup_state:"confirmed"},
  });
  expect(toolResultFacts({is_error:true,tool_call_id:"other",receipt}).approval).toBeUndefined();
  expect(toolResultFacts({is_error:false,tool_call_id:"a",receipt:{tool_approval:{...tool_approval,mode:"manual"}}}).approval).toBeUndefined();
  expect(toolResultFacts({is_error:true,receipt:{error_code:"TOOL_CANCELLED"}}).state).toBe("cancelled");
  expect(toolResultFacts({is_error:true,receipt:{error_code:"NATIVE_OUTCOME_UNCONFIRMED"}}).state).toBe("unresolved");
});

test("semantic tools distinguish requested scope from observed files and co-change from references",()=>{
 const tool:any={tool_name:"dependency_query",display_preview:[
   {kind:"dependency_target",text:"shelf.py"},{kind:"reference_candidates",text:"catalog.py"},
   {kind:"cochanged_only",text:"test_release.py"}]};
 expect(toolDisplayText(tool,t=>t.zh)).toBe("查询文件 · shelf.py\n引用线索 · catalog.py\n仅共同变更 · test_release.py");
 expect(toolDisplayText(tool,t=>t.en)).toContain("Changed together only · test_release.py");
 const dossier={tool_name:"code_dossier",display_preview:[{kind:"dossier_files",text:"1"},{kind:"requested_files",text:"a.py\nb.py"}]} as any;
 expect(toolDisplayText(dossier,t=>t.zh)).toBe("代码概览文件数 · 1\n请求范围 · a.py\nb.py");
});
