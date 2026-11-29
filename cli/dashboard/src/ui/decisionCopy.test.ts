import {expect, test} from "bun:test";
import {projectRuntimeDecision} from "./decisionCopy.js";
import type {PendingDecision} from "../types.js";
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
