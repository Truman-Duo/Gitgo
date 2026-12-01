import {usePublishFormEditor} from "../hooks/usePublishFormEditor.js";
import {useFeedback} from "../hooks/useFeedback.js";
import React from "react";
import {usePublishForm} from "../hooks/usePublishForm.js";
import type {PublishLocalState} from "../state/publishLocalState.js";
import {Box, Text} from "@anthropic/ink";
import {useCopy} from "../ui/PageFrame.js";
import type {Copy} from "../ui/pageContract.js";
import type {FooterConfig} from "./CommandBar.js";
import type {PublishItem} from "../backend/publish.js";
import {usePanelSize} from "../theme/index.js";

export type PublishOperationMode = "remote" | "search" | "edit" | "state" | "comment_edit" | "reply" | "followup" | "comment" | "review" | "issue" | "pull" | "account" | "signing" | "package" | "export" | "release" | "release_plan" | "tag" | "import" | "download" | "link" | "branch";
const labels: Record<string, Copy> = {
  kind: {en: "Platform: github or gitlab", zh: "平台：github 或 gitlab"}, instance: {en: "HTTPS instance", zh: "HTTPS 实例地址"},
  repository: {en: "Repository: owner/name", zh: "仓库：所有者/名称"}, account: {en: "Account login", zh: "账户登录名"},
  resource: {en: "Read: issue, pull, issues or pulls", zh: "读取对象：issue、pull、issues 或 pulls"}, number: {en: "Issue / PR / MR number", zh: "Issue / PR / MR 编号"},
  token: {en: "Access token (stored encrypted)", zh: "访问令牌（加密保存）"}, page: {en: "Page (1–20)", zh: "页码（1–20）"},
  body: {en: "Draft text", zh: "草稿正文"}, title: {en: "Title", zh: "标题"},
  notes: {en: "Release notes (optional)", zh: "发布说明（可选）"},
  delivery_recipe:{en:"Release recipe",zh:"发布配方"},signing_key_id:{en:"Configured signing key ID",zh:"已配置的签名密钥 ID"},
  key_id:{en:"Signing key ID",zh:"签名密钥 ID"},upgrade_route:{en:"Upgrade route",zh:"升级路径"},
  decision: {en: "Review: COMMENT, APPROVE, REQUEST_CHANGES", zh: "审查：COMMENT、APPROVE、REQUEST_CHANGES"},
  path: {en: "Anchor file (blank for overall review)", zh: "锚点文件（整体审查留空）"}, line: {en: "Anchor line", zh: "锚点行号"},
  side: {en: "Anchor side: LEFT or RIGHT", zh: "锚点侧：LEFT 或 RIGHT"},
  head_repository: {en: "Source repository (owner/name, blank for this repository)", zh: "来源仓库（所有者/名称，同仓可留空）"},
  head: {en: "Source branch", zh: "来源分支"}, base: {en: "Target branch", zh: "目标分支"},
  head_oid: {en: "Fixed source commit", zh: "固定来源提交号"}, base_oid: {en: "Expected target commit", zh: "预期目标提交号"},
  version: {en: "Version", zh: "版本号"}, entry: {en: "Build script (blank for source archive)", zh: "构建脚本（仅源码包时留空）"},
  outputs: {en: "Build output files (; separated)", zh: "构建输出文件（; 分隔）"}, timeout: {en: "Build timeout in seconds", zh: "构建时限（秒）"},
  package_id: {en: "Package ID", zh: "产物记录 ID"}, destination: {en: "Existing export directory", zh: "已有导出目录"},
  remote: {en: "Named remote (blank for local tag)", zh: "远端名称（仅本地标签时留空）"},
  package_path: {en: "Absolute package file path", zh: "产物文件的绝对路径"}, sha256: {en: "Expected SHA-256", zh: "预期 SHA-256"},
  process_id: {en: "Existing process ID", zh: "已有进程 ID"}, parent_process_id: {en: "Parent process ID (optional)", zh: "父进程 ID（可选）"},
  decision_id: {en: "Review decision ID (optional)", zh: "审阅决定 ID（可选）"}, snapshot_id: {en: "Platform snapshot ID (optional)", zh: "平台观察 ID（可选）"},
  anchor_id: {en: "Platform anchor ID (optional)", zh: "平台锚点 ID（可选）"}, note: {en: "Link note (optional)", zh: "关联说明（可选）"},
  action: {en: "Branch action", zh: "分支操作"}, branch: {en: "Owned work branch", zh: "本事项创建的工作分支"},
  owner: {en: "Responsible person", zh: "负责人"}, reason: {en: "Retention / change reason", zh: "保留或变更原因"},
  remote_branch: {en: "Remote branch (blank to use work branch)", zh: "远端分支（留空沿用工作分支）"},
  merge_item_id: {en: "Accepted merge item ID (optional)", zh: "已接纳的集成事项 ID（可选）"},
  query: {en: "Search text in this repository", zh: "当前仓库的搜索文本"}, state: {en: "Desired state: open or closed", zh: "目标状态：open 或 closed"},
  reference_kind: {en: "Reply / edit target: comment or anchor", zh: "回复或编辑对象：comment 或 anchor"},
  reference_id: {en: "Saved comment / thread ID", zh: "已保存的评论或线程 ID"},
  followup_status: {en: "Follow-up: pending_reply or resolved", zh: "跟进状态：pending_reply 待回复或 resolved 已处理"},
};

export function PublishOperationDraft({mode, item, busy, status, onFooter, onSubmit, onDismiss, localState, formKey = mode, initialValues, allowNativeRelease=false}: {
  mode: PublishOperationMode; item?: PublishItem; busy: boolean; status: string;
  onFooter: (value: FooterConfig | null) => void; onSubmit: (operation: string, args: Record<string, unknown>) => void; onDismiss: () => void;
  localState?: PublishLocalState; formKey?: string; initialValues?: Record<string, string>;allowNativeRelease?:boolean;
}) {
  const t = useCopy(), {h} = usePanelSize({minWidth: 20, widthOffset: 4});
  const snapshot = initialValues?.platform_snapshot_id ? item?.collaboration?.snapshots.find(row => row.id === initialValues.platform_snapshot_id) : item?.collaboration?.snapshots.at(-1);
  const target = snapshot?.target;
  const formalResult = mode === "pull" ? item?.operations?.findLast(op => op.kind === "formal" && op.state === "observed"
    && op.binding === item.binding && op.integration_succeeded !== false && op.result_oid) : undefined;
  const defaults: Record<string, string> = {kind: target?.kind ?? "github", instance: target?.instance ?? "https://github.com",
    repository: target?.repository ?? "", account: target?.account ?? "", resource: mode === "search" ? "issues" : snapshot?.resource.kind ?? "issue",
    number: String(snapshot?.resource.number ?? ""), page: "1", token: "", body: mode === "edit" ? snapshot?.document?.body ?? "" : "", title: mode === "edit" ? snapshot?.document?.title ?? "" : "", decision: "COMMENT", path: "", line: "", side: "RIGHT",
    head_repository: "", head: "", base: "", head_oid: formalResult?.result_oid ?? item?.candidate_oid ?? "", base_oid: item?.plan?.expected_target_oid ?? "",
    version: "", entry: "", outputs: "", timeout: "120", package_id: item?.packages?.at(-1)?.id ?? "", destination: "", remote: "",
    package_path: "", sha256: "", process_id: "", parent_process_id: "", decision_id: "", snapshot_id: "", anchor_id: "", note: "",
    action: "retain_source", branch: item?.target ?? "", owner: item?.owner ?? "", reason: "", remote_branch: "", merge_item_id: "",
    query: "", state: "closed", reference_kind: "comment", reference_id: "", followup_status: "pending_reply", notes: "",
    delivery_recipe:"project",signing_key_id:"",key_id:"",upgrade_route:"direct"};
  Object.assign(defaults, initialValues);
  const platform = ["kind", "instance", "repository", "account"];
  const form = usePublishForm(localState, formKey,
    defaults, JSON.stringify([item?.id, item?.revision, item?.binding, snapshot?.id, initialValues]), values => mode === "remote" ? [...platform, "resource", ...(["issue", "pull"].includes(values.resource) ? ["number"] : []), "page"]
    : mode === "search" ? [...platform, "resource", "query", "page"]
    : mode === "edit" ? ["title", "body"] : mode === "state" ? ["state"]
    : ["comment_edit", "reply"].includes(mode) ? ["reference_kind", "reference_id", "body"]
    : mode === "followup" ? ["reference_kind", "reference_id", "followup_status", "owner", "note"]
    : mode === "account" ? [...platform, "token"] : mode === "release" ? [...platform, "package_id"]
    : mode === "signing" ? ["key_id","token"]
    : mode === "release_plan" ? [...platform,...(allowNativeRelease?["delivery_recipe"]:[]),
      ...(allowNativeRelease&&values.delivery_recipe==="gitgo.native"?["signing_key_id","upgrade_route"]:[]), "notes"]
    : mode === "download" ? [...platform, "package_id", "destination"]
    : mode === "tag" ? ["package_id", "remote"] : mode === "import" ? ["package_path", "sha256"]
    : mode === "link" ? ["process_id", "parent_process_id", "decision_id", "snapshot_id", "anchor_id", "note"]
    : mode === "branch" ? ["action", ...(values.action === "retain_source" ? [] : ["branch"]), "owner", "reason",
      ...(["prepare_publish", "prepare_remote_delete"].includes(values.action) ? ["remote", "remote_branch"] : []),
      ...(values.action.startsWith("prepare_") ? ["merge_item_id"] : [])]
    : mode === "package" ? ["version", "entry", ...(values.entry ? ["outputs", "timeout"] : [])]
    : mode === "export" ? ["package_id", "destination"]
    : mode === "review" ? ["decision", "path", ...(values.path ? ["line", "side"] : []), "body"]
    : mode === "pull" ? ["title", ...(target?.kind === "github" ? ["head_repository"] : []), "head", "base", "head_oid", "base_oid", "body"]
    : mode === "issue" ? ["title", "body"] : ["body"]);
  const feedback = useFeedback({kind: "page", id: `publish/operation/${formKey}/${mode}/${item?.id ?? "new"}`}, {tone: "error"});
  const error = feedback.text, setError = feedback.show;
  const {fields, index, stale} = form;
  const submit = (next: Record<string, string>) => {
    const selectedTarget = Object.fromEntries(platform.map(name => [name, next[name]]));
    if (mode === "account") return onSubmit("account.save", {target: selectedTarget, token: next.token});
    if (mode === "signing") return onSubmit("signing.save",{target:selectedTarget,key_id:next.key_id,token:next.token});
    if (mode === "remote") return onSubmit("collaborate", {action: "refresh", target: selectedTarget,
      resource: {kind: next.resource, ...(["issue", "pull"].includes(next.resource) ? {number: Number(next.number)} : {})}, page: Number(next.page)});
    if (mode === "search") return onSubmit("collaborate", {action: "search", target: selectedTarget, resource: {kind: next.resource}, query: next.query, page: Number(next.page)});
    if (mode === "package") return onSubmit("package", {version: next.version, ...(next.entry ? {recipe: {entry: next.entry,
      outputs: next.outputs.split(";").map(value => value.trim()).filter(Boolean), timeout: Number(next.timeout)}} : {})});
    if (mode === "export") return onSubmit("export", {package_id: next.package_id, destination: next.destination});
    if (mode === "release") return onSubmit("release", {package_id: next.package_id, target: selectedTarget});
    if (mode === "release_plan") return onSubmit("release.plan", {package_id: initialValues?.package_id, target: selectedTarget, notes: next.notes,
      delivery_recipe:allowNativeRelease?next.delivery_recipe:"project",signing_key_id:next.signing_key_id,upgrade_route:next.upgrade_route});
    if (mode === "download") return onSubmit("download", {package_id: next.package_id, target: selectedTarget, destination: next.destination});
    if (mode === "tag") return onSubmit("tag", {package_id: next.package_id, remote: next.remote});
    if (mode === "import") return onSubmit("import_package", {path: next.package_path, sha256: next.sha256});
    if (mode === "link") return onSubmit("link_task", Object.fromEntries(fields.map(name => [name, next[name]])));
    if (mode === "branch") return onSubmit("branch", Object.fromEntries(fields.map(name => [name, next[name]])));
    if (!snapshot || snapshot.binding !== item?.binding) { setError(t({en: "Refresh this platform object first with /remote.", zh: "请先用 /remote 刷新当前平台对象。"})); return; }
    const reference = {kind: next.reference_kind, id: next.reference_id};
    if (mode === "followup") return onSubmit("collaborate", {action: "followup", snapshot_id: snapshot.id,
      followup: {reference, status: next.followup_status, owner: next.owner, note: next.note}});
    const content: Record<string, unknown> = {kind: mode, body: next.body};
    if (["issue", "pull", "edit"].includes(mode)) content.title = next.title;
    if (mode === "state") { content.state = next.state; content.body = ""; }
    if (["comment_edit", "reply"].includes(mode)) content.reference = reference;
    if (mode === "pull" && target?.kind === "github" && next.head_repository?.trim()) content.head_repository = next.head_repository.trim();
    if (mode === "pull") for (const key of ["head", "base", "head_oid", "base_oid"]) content[key] = next[key];
    if (mode === "review") {
      content.decision = next.decision;
      if (next.path) content.anchor = {path: next.path, line: Number(next.line), side: next.side, commit_id: snapshot.document?.refs?.head_sha};
    }
    onSubmit("collaborate", {action: "draft", snapshot_id: snapshot.id, draft: content});
  };
  const editor = usePublishFormEditor(form, {busy, onFooter, onDismiss, onSave: submit,
    helpTopic:mode==="release_plan"||mode==="signing"?"publish.release":"publish.settings",
    optionLabels:{delivery_recipe:{project:t({en:"Project artifacts",zh:"项目产物"}),"gitgo.native":t({en:"Gitgo native update",zh:"Gitgo 原生更新"})},
      upgrade_route:{direct:t({en:"Direct update",zh:"直接升级"}),"legacy-repair":t({en:"Reviewed legacy repair",zh:"已审查的旧版修复路径"})}},
    choices: {kind: ["github", "gitlab"], resource: mode === "search" ? ["issues", "pulls"] : ["issue", "pull", "issues", "pulls"],
      delivery_recipe:["project","gitgo.native"],upgrade_route:["direct","legacy-repair"],
      decision: ["COMMENT", "APPROVE", "REQUEST_CHANGES"], state: ["open", "closed"], side: ["LEFT", "RIGHT"],
      reference_kind: ["comment", "anchor"], followup_status: ["pending_reply", "resolved"],
      action: ["retain_source", "retain_work", "prepare_archive", "prepare_delete", "prepare_publish", "prepare_remote_delete"]}});
  const visible = Math.max(1, h - (mode === "branch" ? 10 : 7));
  const start = Math.max(0, Math.min(index - Math.floor(visible / 2), fields.length - visible));
  return <Box flexDirection="column" paddingX={1} flexGrow={1} minHeight={0}>
    <Text bold>{mode === "release_plan" ? t({en: "Publish · Release plan", zh: "Publish · 发布计划"})
      :mode==="signing"?t({en:"Publish · Signing key",zh:"Publish · 签名密钥"}):t({en: "Publish · ", zh: "Publish · "}) + mode}</Text>
    {mode === "release_plan" ? <Text dimColor>{item?.packages?.find(pkg => pkg.id === defaults.package_id)?.version ?? ""} · {t({en: "Saving fixes the plan; no remote write occurs.", zh: "保存后固定计划，此时不写入远端。"})}</Text> : null}


    {status || error ? <Text>{status || error}</Text> : null}
    {stale ? <Text>{t({en: "This item changed since the draft. Ctrl+R starts again; Esc keeps the draft.", zh: "事项已变化，旧草稿不能直接保存。Ctrl+R 重新填写；Esc 保留草稿返回。"})}</Text> : null}
    {localState?.error ? <Text>{t({en: "Local draft could not be saved.", zh: "本地草稿未能保存，请保留页面并重试编辑。"})}</Text> : null}
    {mode==="signing"?<Text dimColor>{defaults.repository} · {defaults.account}</Text>:null}
    {editor.rows(name => mode==="signing"&&name==="token"?t({en:"Ed25519 private key (PEM or base64 seed)",zh:"Ed25519 私钥（PEM 或 base64 种子）"}):t(labels[name]), start, visible)}
  </Box>;
}
