import {expect, test} from "bun:test";
import {decisionInputOptions, projectRuntimeDecision} from "./decisionCopy.js";
import type {PendingDecision} from "../types.js";
import {permissionPresentation} from "./permissionPresentation.js";
import {pendingDecisionFromOutcome} from "../chat/sendChat.js";
import type {Copy} from "./pageContract.js";

function card(template:string,actions:string[]):PendingDecision {
  return {decision_id:"same-card",task_id:"same-task",process_id:"same-process",display_template:template,
    question:"Original question",why_user_must_decide:"Original evidence",allow_free_form:false,
    permission_request:{purpose:"read notes",tool_name:"read_file",resource:"C:/fixture/notes.txt",effect:"read",
      approval_scope:"exact_read_object_and_arguments"},
    options:actions.map(action=>({action,label:action,principle:"Original principle",immediate_effect:"Original effect",
      downstream_effect:"Original next",risks:"Original risk",reversibility:"Original recovery",recommended:false}))};
}

test.each([
  ["permission",["allow_once","allow_task","deny"]],
  ["context_force_compaction",["force_compact","stop"]],
  ["context_compaction_maintenance",["force_compact","stop"]],
  ["completion_exception",["continue","accept_partial","stop"]],
  ["completion_exception",["continue","amend_scope","stop"]],
  ["engineering_amendment",["accept_engineering_amendment","keep_engineering_workflow"]],
] as [string,string[]][])("%s translates all fixed fields without changing authorization or evidence",(template,actions)=>{
  const source=card(template,actions);
  source.display_context={reason:"用户原话",changes:{nodes:[{id:"actual-node",before:"original",after:"proposed"}]}};
  const before=JSON.stringify(source);
  for(const language of ["zh","en","zh"] as const){
    const shown=projectRuntimeDecision(source,(copy:Copy)=>copy[language]);
    expect(shown.decision_id).toBe(source.decision_id);expect(shown.task_id).toBe(source.task_id);
    expect(shown.process_id).toBe(source.process_id);expect(shown.permission_request).toBe(source.permission_request);
    expect(shown.options.map(option=>option.action)).toEqual(actions);
    expect(shown.question).not.toContain("Original question");
    for(const option of shown.options)for(const field of ["label","principle","immediate_effect","downstream_effect","risks","reversibility"] as const){
      expect(option[field]).toBeTruthy();expect(option[field]).not.toMatch(/^Original /u);
      if(language==="zh")expect(option[field]).toMatch(/[\u4e00-\u9fff]/u);
    }
    expect(JSON.stringify(source)).toBe(before);
  }
});

test("search permission explains a known setting and preserves raw evidence for other invocations",()=>{
  const original=card("permission",["allow_once","deny"]);
  const request={resource:"C:/test/config:provider-capabilities",tool_name:"configure_capability",effect:"process",
    purpose:"use configure_capability to continue the current task",arguments_preview:'{"capability":"web_search","mode":"disabled"}'};
  const source={...original,kind:"permission",permission_request:request};
  const zh=(text:Copy)=>text.zh,shown=projectRuntimeDecision(source,zh);
  expect(shown.question).toContain("网页搜索");expect(shown.question).toContain("已禁用");
  expect(shown.question).not.toContain("configure_capability");
  expect(shown.why_user_must_decide).toContain("仍会保留");
  expect(shown.permission_request).toBe(request);
  const host=projectRuntimeDecision({...source,display_context:{purpose_template:"use_tool",approval_reason:"tool_contract"}},zh);
  expect(host.permission_request).toBe(request);
  expect(host.question).toBe(shown.question);
  expect(permissionPresentation(host.permission_request!,zh).setting).toBeTruthy();
  expect(projectRuntimeDecision(source,c=>c.en).question).toContain("Disabled");
  for(const patch of [
    {purpose:"Ask to change the endpoint"},{resource:"C:/important.txt"},
    {arguments_preview:'{"capability":"web_search","mode":"auto","endpoint":"intranet"}'},
    {arguments_preview:'{"capability":"web_search","mode":…'},
    {arguments_preview:'{"capability":"web_search","mode":"unknown"}'},
  ])expect(permissionPresentation({...request,...patch},zh).setting).toBeUndefined();
});

test("manual step and its recorded answer use the same language and original action order",()=>{
  const unit={tool_name:"configure_capability",unit_id:"opaque-id",scope_id:"scope",revision:1,
    arguments:{capability:"web_search",mode:"auto"}};
  const raw={...card("",["run_once","skip"]),permission_request:undefined,
    kind:"manual_execution",manual_unit:unit,question:"Run the next work unit?"};
  const question=pendingDecisionFromOutcome({metadata:{pending_decision:raw}})!;
  expect(question.manual_unit).toEqual(unit);
  for(const source of [raw,question]){
    const view=projectRuntimeDecision(source,c=>c.zh);
    expect(view.question).toContain("网页搜索");
    expect(view.options.map(o=>o.label)).toEqual(["执行这一步","跳过本次调用"]);
    expect(view.options.map(o=>o.action)).toEqual(["run_once","skip"]);
    expect(view.question).not.toContain("opaque-id");
  }
});

test("ordinary questions, historical text and unknown templates remain verbatim",()=>{
  for(const template of ["","future-template"]){
    const source=card(template,["unchanged"]);
    expect(projectRuntimeDecision(source,copy=>copy.zh)).toBe(source);
  }
});

test.each([
  ["use_tool", "read_file", "use read_file to continue the current task", "使用 read_file 继续当前任务"],
  ["web_search", "web_search", "search the public web for “甲✿beta” to continue the current task", "在公开网络中搜索“甲✿beta”以继续当前任务"],
  ["publish_changes", "promote_agent_changes", "publish the selected child changes into your project", "将选定的子任务更改发布到你的项目"],
])("only the Host identifies a %s purpose for translation", (template, tool, original, chinese) => {
  const source = card("permission", ["allow_once", "deny"]);
  source.permission_request = {...source.permission_request, tool_name:tool, purpose:original};
  for (const context of [undefined, {purpose_template:"future"}]) {
    source.display_context = context;
    const shown = projectRuntimeDecision(source, copy=>copy.zh);
    expect(shown.question).toBe(`是否允许 Gitgo ${original}？`);
    expect(shown.permission_request).toBe(source.permission_request);
  }
  source.display_context = {purpose_template:template, purpose_query:"甲✿beta"};
  const zh = projectRuntimeDecision(source, copy=>copy.zh);
  expect(zh.question).toBe(`是否允许 Gitgo ${chinese}？`);
  expect(zh.permission_request?.purpose).toBe(chinese);
  const en = projectRuntimeDecision(source, copy=>copy.en);
  expect(en.question).toBe(`Allow Gitgo to ${original}?`);
  expect(en.permission_request).toBe(source.permission_request);
  expect(source.permission_request?.purpose).toBe(original);
});

test.each([
  ["task_rule", "当前任务的执行规则"],
  ["file_read", "读取所示文件"],
  ["resource_scope", "目标超出当前项目范围"],
  ["tool_contract", "该工具要求"],
  ["explicit_request", "Gitgo 请求"],
])("permission card uses the Runtime's %s reason", (reason, expected) => {
  const source = card("permission", ["allow_once", "deny"]);
  source.display_context = {approval_reason: reason};
  const shown = projectRuntimeDecision(source, copy => copy.zh);
  expect(shown.why_user_must_decide).toContain(expected);
  expect(shown.options.map(option => option.action)).toEqual(["allow_once", "deny"]);
});

test("a restored task-rule read uses its rule reason", () => {
  const source = card("permission", ["allow_once", "deny"]);
  source.permission_request!.task_approval = "same-task/2";
  source.display_context = {read_approval: true};
  expect(projectRuntimeDecision(source, copy => copy.zh).why_user_must_decide).toContain("当前任务的执行规则");
});

test("execution rules show the restored tool range, sample match and unavailable tool",()=>{
  const source = card("task_execution_policy",["apply","cancel"]);
  source.display_context = {
    previous_parameters:{include_children:true,allow_only:["read_file"],rules:[]},
    parameters:{include_children:true,allow_only:null,rules:[{tool:"shell_script",action:"deny",arguments:{cwd:"fixture"}}]},
    not_mounted_tools:["shell_script"],
    match_example:{tool:"shell_script",arguments:{cwd:"fixture"}},
  };
  const shown = projectRuntimeDecision(source,copy=>copy.zh);
  expect(shown.question).toContain("当前\n当前任务及子任务\nread_file");
  expect(shown.question).toContain("拟生效\n当前任务及子任务\n默认工具范围");
  expect(shown.question).toContain('匹配示例 · shell_script {"cwd":"fixture"}');
  expect(shown.question).toContain("其他调用按各自的规则和权限处理");
  expect(shown.question).toContain("当前进程未挂载 · shell_script");
  expect(shown.options.map(option=>option.action)).toEqual(["apply","cancel"]);
});

test("named file rules ask whether their limited coverage is acceptable in both locales",()=>{
  const source = card("task_execution_policy",["apply","cancel"]);
  const reader = {tool:"read_file",action:"ask",arguments:{path:"notes.txt"}};
  source.display_context = {
    parameters:{include_children:false,allow_only:null,rules:[reader]},
    match_example:{tool:reader.tool,arguments:reader.arguments},
  };
  // Older stored cards carry the match example. New cards can flag a named read
  // even when another rule is used for the example.
  expect(projectRuntimeDecision(source,copy=>copy.en).question).toContain("Other tools and other spellings for the same file");
  source.display_context = {
    ...source.display_context,has_named_read_rule:true,
    parameters:{include_children:false,allow_only:null,rules:[{tool:"list_files",action:"ask"},reader]},
    match_example:{tool:"list_files",arguments:null},
  };
  const shown = projectRuntimeDecision(source,copy=>copy.zh);
  expect(shown.question).toContain("通过其他工具或用另一种路径写法读取同一文件");
  expect(shown.question).toContain("是否接受所示范围");
  expect(shown.options.map(option=>option.action)).toEqual(["apply","cancel"]);
});

test("maintenance cancellation and a live-task stop retain distinct consequences",()=>{
  const stop=(template:string)=>projectRuntimeDecision(card(template,["stop"]),copy=>copy.zh).options[0]!;
  expect(stop("context_compaction_maintenance").immediate_effect).toContain("保持会话不变");
  expect(stop("context_force_compaction").immediate_effect).toContain("停止当前任务");
});

test("the legacy typed permission contract localizes history without changing its original evidence",()=>{
  const source = {...card("", ["allow_once", "allow_task", "deny"]), kind:"permission"};
  const before = JSON.stringify(source);
  const shown = projectRuntimeDecision(source, copy=>copy.zh);
  expect(shown.question).toContain("是否允许");
  expect(shown.why_user_must_decide).toContain("所示工具、资源和访问范围");
  expect(shown.options.map(option=>option.action)).toEqual(source.options.map(option=>option.action));
  expect(shown.options[0]!.principle).toContain("本次");
  expect(shown.permission_request).toBe(source.permission_request);
  expect(JSON.stringify(source)).toBe(before);
  const future = {...source, options:[...source.options, {...source.options[0]!, action:"future-permission"}]};
  expect(projectRuntimeDecision(future, copy=>copy.zh)).toBe(future);
});

test.each(["read_binding_lost", "expired"])("inactive permission %s keeps its actionable denial at the original index", reason => {
  const raw = card("permission", ["allow_once", "allow_task", "deny"]);
  raw.kind = "permission";
  raw.options[0]!.recommended = true;
  raw.allow_free_form = true;
  raw.display_context = {approval_unavailable:reason};
  const before = structuredClone(raw);
  for (const lang of ["en","zh"] as const) {
    const visible = projectRuntimeDecision(raw, copy => copy[lang]);
    expect(visible.question).toContain(lang === "zh" ? "失效" : "unavailable");
    expect(visible.why_user_must_decide).toContain(lang === "zh" ? "拒绝" : "Deny");
    expect(visible.options.some(item => item.recommended)).toBe(false);
    expect(visible.options[2]!.action).toBe("deny");
    expect(visible.permission_request?.resource).toBe(raw.permission_request?.resource);
  }
  expect(decisionInputOptions(raw)).toEqual({decisionOptionLabels:[null, null, "deny"], decisionAllowFreeForm:false});
  expect(raw).toEqual(before);
  raw.display_context = {};
  expect(decisionInputOptions(raw).decisionOptionLabels).toEqual(["allow_once","allow_task","deny"]);
});

test.each(["publish", "remote_delete", "archive", "delete"])("saved branch plan %s identifies its actual effect", action => {
  const raw = card("permission", ["allow_once", "deny"]);
  raw.kind = "permission";
  const commit = "a".repeat(40);
  raw.permission_request = {tool_name:"publish_branch_apply", purpose:"verified branch operation"};
  raw.display_context = {purpose_template:"publish_branch", branch_action:action,
    branch_source:"refs/heads/work/candidate", branch_oid:commit, branch_remote:"upstream", branch_ref:"refs/heads/reviewed"};
  const before = structuredClone(raw);
  const view = projectRuntimeDecision(raw, copy => copy.zh);
  expect(view.question).toContain(commit);
  expect(view.question).toContain(action === "publish" ? "发布到远端" :
    action === "remote_delete" ? "删除远端" : action === "archive" ? "归档本地分支" : "归档并删除本地分支");
  expect(view.question).toContain(action === "publish" || action === "remote_delete" ?
    "upstream 的 refs/heads/reviewed" : "refs/heads/work/candidate");
  expect(view.options.map(o => o.action)).toEqual(["allow_once", "deny"]);
  expect(view.options[0]!.immediate_effect).toContain("计划改变后须重新授权");
  expect(view.options[0]!.risks).toContain(action === "publish" ? "此提交及其历史" :
    action === "remote_delete" ? "其他协作者" : action === "archive" ? "原分支不变" : "只删除本地分支");
  const english = projectRuntimeDecision(raw, copy => copy.en);
  expect(english.question).toContain("verified branch operation");
  expect(english.options[0]!.risks).not.toContain("effect=");
  expect(english.options[0]!.immediate_effect).toContain("one attempt");
  expect(raw).toEqual(before);
});

test("search configuration shows its cross-project effect and the selected mode", () => {
  const raw = card("permission", ["allow_once","deny"]);
  raw.kind = "permission";
  raw.permission_request = {tool_name:"configure_capability", purpose:"set web search to disabled for all projects"};
  raw.display_context = {approval_reason:"tool_contract", purpose_template:"configure_web_search", setting_mode:"disabled"};
  const view = projectRuntimeDecision(raw, copy => copy.zh);
  expect(view.question).toContain("所有项目");
  expect(view.question).toContain("disabled");
  expect(view.options[0]!.risks).toContain("所有项目");
  expect(view.why_user_must_decide).not.toContain("超出当前项目");
});


test("fixed controls never offer qualified approvals, even on old cards", () => {
  for (const kind of ["permission", "manual_execution", "execution_policy"]) {
    const raw = {...card("", ["allow_once", "deny"]), kind, allow_free_form:true};
    expect(decisionInputOptions(raw).decisionAllowFreeForm).toBe(false);
    expect(projectRuntimeDecision(raw, copy => copy.zh).allow_free_form).toBe(false);
    expect(raw.allow_free_form).toBe(true);
  }
  const question = {...card("", []), kind:"clarification", allow_free_form:true};
  expect(decisionInputOptions(question).decisionAllowFreeForm).toBe(true);
});

test("approval lifetime follows the original request even after a delayed reply", () => {
  const raw = card("permission", ["allow_once", "allow_task", "deny"]);
  raw.kind = "permission";
  const expires = "2026-12-20T10:05:11.658345+00:00";
  raw.permission_request!.expires_at = expires;
  const before = structuredClone(raw);
  for (const lang of ["zh","en"] as const) {
    const view = projectRuntimeDecision(raw, copy => copy[lang]);
    const cutoff = view.options[1]!.principle!.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC[+-]\d{2}:\d{2}/u)?.[0];
    expect(cutoff).toBeDefined();
    expect(Date.parse(cutoff!.replace(" UTC", "").replace(" ", "T"))).toBe(Date.parse(expires) - 658);
    expect(view.options[0]!.reversibility).toContain(cutoff!);
    expect(view.options[1]!.principle).toContain(lang === "zh" ? "任务结束" : "task ends");
    expect(decisionInputOptions(view, Date.parse(expires) - 1).decisionOptionLabels.every(Boolean)).toBe(true);
  }
  expect(raw).toEqual(before);
});

test.each([undefined, "not-a-time", "2026-12-20T10:05:11"])("legacy deadline %s never gets a fresh countdown", stamp => {
  const raw = card("permission", ["allow_once", "allow_task", "deny"]);
  raw.permission_request!.expires_at = stamp;
  raw.permission_request!.approval_scope = "resource_or_task";
  const view = projectRuntimeDecision(raw, copy => copy.zh);
  expect(view.options[1]!.principle).toContain("原请求到期");
  expect(view.options[1]!.principle).not.toContain("30 分钟");
  expect(view.options[1]!.principle).not.toContain("Invalid Date");
});

test.each([
  ["read","模型","model"],
  ["workspace_write","工作区","workspace"],
  ["process","程序","program"],
  ["external_read","站点","site"],
  ["external","外部","external"],
])("%s approvals explain the consequence in the current language", (effect, chinese, english) => {
  const raw = card("permission", ["allow_once","deny"]);
  raw.permission_request = {effect, tool_name:"example", resource:"target", purpose:"test request"};
  const before = structuredClone(raw);
  const zh = projectRuntimeDecision(raw, c => c.zh);
  const en = projectRuntimeDecision(raw, c => c.en);
  expect(zh.options[0]!.risks).toContain(chinese);
  expect(zh.options[0]!.risks).not.toContain(effect);
  expect(en.options[0]!.risks).toContain(english);
  expect(en.options[0]!.risks).not.toContain("effect=");
  expect(zh.options.map(o => o.action)).toEqual(["allow_once", "deny"]);
  expect(raw).toEqual(before);
});

test("a future effect retains the Host warning and never infers read access from a tool name", () => {
  const raw = card("permission", ["allow_once","deny"]);
  raw.permission_request!.effect = "future_effect";
  raw.options[0]!.risks = "Review the export destination.";
  const zh = projectRuntimeDecision(raw, c => c.zh);
  expect(zh.options[0]!.risks).toContain("Review the export destination.");
  expect(zh.options[0]!.risks).toContain("future_effect");
  expect(zh.options[0]!.risks).not.toContain("模型");
});

test("denial separates the rejected operation from independently permitted alternatives", () => {
  const source = card("permission", ["allow_once", "allow_task", "deny"]);
  const before = structuredClone(source);
  const zh = projectRuntimeDecision(source, c => c.zh).options[2]!;
  const en = projectRuntimeDecision(source, c => c.en).options[2]!;
  expect(zh.immediate_effect).toContain("备用方案");
  expect(zh.immediate_effect).toContain("已有权限");
  expect(zh.risks).toContain("依赖");
  expect(en.immediate_effect).toContain("existing permissions");
  expect(zh.action).toBe("deny");
  expect(source).toEqual(before);
});

test("a late key cannot grant access or change the original answer indices while the Host snapshot is in flight", () => {
  const raw = card("permission", ["allow_once", "allow_task", "deny"]);
  raw.kind = "permission";
  const stamp = "2030-01-01T00:00:00.750000+08:00";
  const end = Date.parse(stamp);
  raw.permission_request!.expires_at = stamp;
  const before = structuredClone(raw);
  expect(decisionInputOptions(raw, end - 1).decisionOptionLabels).toEqual(["allow_once", "allow_task", "deny"]);
  expect(decisionInputOptions(raw, end).decisionOptionLabels).toEqual([null, null, "deny"]);
  expect(decisionInputOptions(raw, end + 30000).decisionOptionLabels).toEqual([null, null, "deny"]);
  expect(projectRuntimeDecision(raw, c => c.en, end).why_user_must_decide).toContain("expired");
  // Replaying a completed turn must retain the terms at the time of the answer.
  expect(projectRuntimeDecision(raw, c => c.en).options[0]!.label).toContain("Allow");
  expect(raw).toEqual(before);
  raw.display_context = {approval_unavailable:"read_binding_lost"};
  expect(projectRuntimeDecision(raw, c => c.en, end + 1).why_user_must_decide).toContain("file handle");
  expect(decisionInputOptions(raw, end - 1).decisionOptionLabels).toEqual([null, null, "deny"]);
});

test("a timestamp on another kind of decision cannot disable unrelated options", () => {
  const question = card("business", ["first","second"]);
  question.kind = "clarification";
  question.permission_request!.expires_at = "2020-01-01T00:00:00Z";
  expect(decisionInputOptions(question).decisionOptionLabels).toEqual(["first", "second"]);
});

test("workbench approval identifies only complete known calls and preserves the Host arguments",()=>{
  const source=card("permission",["allow_once","deny"]);
  source.kind="permission";
  source.display_context={purpose_template:"use_tool",approval_reason:"tool_contract"};
  const base={tool_name:"workbench_compute",effect:"process",resource:"capability://workbench_compute",
    purpose:"use workbench_compute to continue the current task",approval_scope:"exact_invocation"};
  const debug={operation:"debug_python",path:"示例.py",expected_sha256:"8".repeat(64),local_names:["total"],line:4};
  const scan={operation:"code_size",path:"src",include_untracked:true,exclude:["src/generated"]};
  const t=(copy:Copy)=>copy.zh;
  for (const input of [debug,scan]) {
    source.permission_request={...base,arguments_preview:JSON.stringify(input)};
    const previous=JSON.stringify(source);
    const view=projectRuntimeDecision(source,t);
    expect(view.question).toContain(input.path);
    expect(view.question).not.toContain("workbench_compute");
    expect(view.permission_request).toEqual(source.permission_request);
    expect(JSON.stringify(source)).toBe(previous);
    expect(view.options.map(o=>o.action)).toEqual(["allow_once","deny"]);
    if(input===debug){
      expect(view.question).toContain("第 4 行");
      expect(view.why_user_must_decide).toContain("total");
      expect(view.options[0]!.immediate_effect).not.toContain("单步");
    }else{
      expect(view.why_user_must_decide).toContain("未跟踪");
      expect(view.why_user_must_decide).toContain("src/generated");
    }
  }
  const normal={...base,arguments_preview:JSON.stringify(debug)};
  for (const request of [
    {...normal,resource:"capability://other"},{...normal,effect:"network"},
    {...normal,purpose:"custom"},{...normal,approval_scope:"resource_or_task"},
    {...normal,arguments_preview:normal.arguments_preview.slice(0,-4)+"…"},
    ...[{...debug,line:0},{...debug,local_names:["s\nx"]},{...debug,path:"other\u202e.py"},{...debug,step:"yes"},
      {...debug,expected_sha256:"partial"},{...debug,future_option:true},{...scan,exclude:"../file"},
      {operation:"python",code:"def run(inputs): pass"}].map(args=>({...normal,arguments_preview:JSON.stringify(args)}))
  ]) expect(permissionPresentation(request,t).workbench).toBeUndefined();
});
