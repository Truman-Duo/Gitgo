import {publishOperationTitle} from "./publishCommands.js";
import {reviewChoices} from "./publishPresentation.js";
import {platformLabels,stagePublishField} from "./publishFieldChoices.js";
import {usePublishFormEditor} from "../hooks/usePublishFormEditor.js";
import {useFeedback} from "../hooks/useFeedback.js";
import React from "react";
import {useManagedInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {SelectionRow,SelectionText} from "./Selection.js";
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
  kind: {en: "Platform", zh: "平台"}, instance: {en: "HTTPS instance", zh: "HTTPS 实例地址"},
  repository: {en: "Repository: owner/name", zh: "仓库：所有者/名称"}, account: {en: "Account login", zh: "账户登录名"},
  resource: {en: "Read", zh: "读取对象"}, number: {en: "Issue / PR / MR number", zh: "Issue / PR / MR 编号"},
  token: {en: "Access token (stored encrypted)", zh: "访问令牌（加密保存）"}, page: {en: "Page (1–20)", zh: "页码（1–20）"},
  body: {en: "Draft text", zh: "草稿正文"}, title: {en: "Title", zh: "标题"},
  tag_source: {en:"Tag source",zh:"标签来源"}, source_notes: {en:"Source release notes",zh:"源码版本说明"},
  notes: {en: "Release notes (optional)", zh: "发布说明（可选）"},
  delivery_recipe:{en:"Release recipe",zh:"发布配方"},signing_key_id:{en:"Configured signing key ID",zh:"已配置的签名密钥 ID"},
  key_id:{en:"Signing key ID",zh:"签名密钥 ID"},upgrade_route:{en:"Upgrade route",zh:"升级路径"},
  decision: {en: "Review", zh: "审查结论"},
  path: {en: "Anchor file (blank for overall review)", zh: "锚点文件（整体审查留空）"}, line: {en: "Anchor line", zh: "锚点行号"},
  side: {en: "Side", zh: "锚点位置"},
  head_repository: {en: "Source repository (owner/name, blank for this repository)", zh: "来源仓库（所有者/名称，同仓可留空）"},
  head: {en: "Source branch", zh: "来源分支"}, base: {en: "Target branch", zh: "目标分支"},
  head_oid: {en: "Fixed source commit", zh: "固定来源提交号"}, base_oid: {en: "Expected target commit", zh: "预期目标提交号"},
  version: {en: "Version", zh: "版本号"}, entry: {en: "Build script (blank for source archive)", zh: "构建脚本（仅源码包时留空）"},
  outputs: {en: "Build output files (; separated)", zh: "构建输出文件（; 分隔）"}, timeout: {en: "Build timeout in seconds", zh: "构建时限（秒）"},
  package_id: {en: "Package", zh: "产物"}, destination: {en: "Existing export directory", zh: "已有导出目录"},
  remote: {en: "Named remote (blank for local tag)", zh: "远端名称（仅本地标签时留空）"},
  package_path: {en: "Absolute package file path", zh: "产物文件的绝对路径"}, sha256: {en: "Expected SHA-256", zh: "预期 SHA-256"},
  process_id: {en: "Existing process ID", zh: "已有进程 ID"}, parent_process_id: {en: "Parent process ID (optional)", zh: "父进程 ID（可选）"},
  decision_id: {en: "Review decision ID (optional)", zh: "审阅决定 ID（可选）"}, snapshot_id: {en: "Platform snapshot ID (optional)", zh: "平台观察 ID（可选）"},
  anchor_id: {en: "Platform anchor ID (optional)", zh: "平台锚点 ID（可选）"}, note: {en: "Link note (optional)", zh: "关联说明（可选）"},
  action: {en: "Branch action", zh: "分支操作"}, branch: {en: "Owned work branch", zh: "本事项创建的工作分支"},
  owner: {en: "Responsible person", zh: "负责人"}, reason: {en: "Retention / change reason", zh: "保留或变更原因"},
  remote_branch: {en: "Remote branch (blank to use work branch)", zh: "远端分支（留空沿用工作分支）"},
  merge_item_id: {en: "Accepted merge item ID (optional)", zh: "已接纳的集成事项 ID（可选）"},
  query: {en: "Search text in this repository", zh: "当前仓库的搜索文本"}, state: {en: "Target state", zh: "目标状态"},
  reference_kind: {en: "Target type", zh: "对象类型"},
  reference_id: {en: "Reply or edit", zh: "评论或讨论"},
  followup_status: {en: "Follow-up", zh: "跟进状态"},
};

export function PublishOperationDraft({mode, item, busy, status, onFooter, onSubmit, onDismiss, localState, formKey = mode, initialValues, allowNativeRelease=false}: {
  mode: PublishOperationMode; item?: PublishItem; busy: boolean; status: string;
  onFooter: (value: FooterConfig | null) => void; onSubmit: (operation: string, args: Record<string, unknown>) => void; onDismiss: () => void;
  localState?: PublishLocalState; formKey?: string; initialValues?: Record<string, string>;allowNativeRelease?:boolean;
}) {
  const t = useCopy(), {h} = usePanelSize({minWidth: 20, widthOffset: 4});
  const snapshot = initialValues?.platform_snapshot_id ? item?.collaboration?.snapshots.find(row => row.id === initialValues.platform_snapshot_id) : item?.collaboration?.snapshots.at(-1);
  const target = snapshot?.target;
  const [tagPreview,setTagPreview]=React.useState<Record<string,string>|null>(null);
  const [confirmTag,setConfirmTag]=React.useState(false);
  const formalResult = mode === "pull" || mode==="tag" ? item?.operations?.findLast(op => op.kind === "formal" && op.state === "observed"
    && op.binding === item.binding && op.integration_succeeded !== false && op.result_oid) : undefined;
  const defaults: Record<string, string> = {kind: target?.kind ?? "github", instance: target?.instance ?? "https://github.com",
    repository: target?.repository ?? "", account: target?.account ?? "", resource: mode === "search" ? "issues" : snapshot?.resource.kind ?? "issue",
    number: String(snapshot?.resource.number ?? ""), page: "1", token: "", body: mode === "edit" ? snapshot?.document?.body ?? "" : "", title: mode === "edit" ? snapshot?.document?.title ?? "" : "", decision: "COMMENT", path: "", line: "", side: "RIGHT",
    head_repository: "", head: "", base: "", head_oid: formalResult?.result_oid ?? item?.candidate_oid ?? "", base_oid: item?.plan?.expected_target_oid ?? "",
    tag_source:item?.packages?.length?"package":"source", source_notes:"",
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
    : mode === "tag" ? ["tag_source", ...(values.tag_source==="source"?["version","source_notes"]:["package_id"]), "remote"] : mode === "import" ? ["package_path", "sha256"]
    : mode === "link" ? ["process_id", "parent_process_id", "decision_id", "snapshot_id", "anchor_id", "note"]
    : mode === "branch" ? ["action", ...(values.action === "retain_source" ? [] : ["branch"]), "owner", "reason",
      ...(["prepare_publish", "prepare_remote_delete"].includes(values.action) ? ["remote", "remote_branch"] : []),
      ...(values.action.startsWith("prepare_") ? ["merge_item_id"] : [])]
    : mode === "package" ? ["version", "entry", ...(values.entry ? ["outputs", "timeout"] : [])]
    : mode === "export" ? ["package_id", "destination"]
    : mode === "review" ? ["decision", "path", ...(values.path ? ["line", "side"] : []), "body"]
    : mode === "pull" ? ["title", ...(target?.kind === "github" ? ["head_repository"] : []), "head", "base", "head_oid", "base_oid", "body"]
    : mode === "issue" ? ["title", "body"] : ["body"], {persistPristine: !initialValues});
  const feedback = useFeedback({kind: "page", id: `publish/operation/${formKey}/${mode}/${item?.id ?? "new"}`}, {tone: "error"});
  const error = feedback.text, setError = feedback.show;
  const {fields, index, stale} = form;
  const packages = item?.packages ?? [];
  const references = (form.values.reference_kind === "anchor" ? snapshot?.anchors : snapshot?.comments) ?? [];
  const noReferences = t({en:"No matching entries in this snapshot. Refresh or select another type.",zh:"本次读取没有此类记录，请刷新或切换对象类型。"});
  const noPackages = t({en:"No package available for this item.",zh:"此事项暂无可选产物。"});
  const submit = (next: Record<string, string>) => {
    if(fields.includes("package_id") && !packages.some(pkg=>pkg.id===next.package_id)) {
      setError(packages.length ? t({en:"Choose a current package.",zh:"请选择当前可用的产物。"}) : noPackages); return;
    }
    if(fields.includes("reference_id")) {
      const targets = (next.reference_kind === "anchor" ? snapshot?.anchors : snapshot?.comments) ?? [];
      if (!targets.some(record=>String(record.id)===next.reference_id)) {
        setError(targets.length ? t({en:"Choose the target entry.",zh:"请选择具体的评论或讨论。"}) : noReferences); return;
      }
    }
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
    if (mode === "tag") {
      if(!formalResult?.result_oid || (next.tag_source==="source" && (!next.version.trim()||!next.source_notes.trim()))){
        setError(t({en:"Verify the formal commit and complete the version and release notes.",zh:"请先核对正式提交，补齐版本及发布说明。"}));
        return;
      }
      setError("");setConfirmTag(false);setTagPreview({...next,commit:formalResult.result_oid});return;
    }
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
  const finishTag = (confirmed:boolean) => {
    if (!tagPreview || busy) return;
    setTagPreview(null);
    if (!confirmed || stale || tagPreview.commit!==formalResult?.result_oid) return;
    onSubmit("tag",tagPreview.tag_source==="source"?
      {package_id:"",source_only:true,version:tagPreview.version.trim(),notes:tagPreview.source_notes,remote:tagPreview.remote.trim()}:
      {package_id:tagPreview.package_id,remote:tagPreview.remote.trim()});
  };
  useManagedInput((text,key)=>{
    if(!tagPreview||busy||key.paste)return;
    if(matchChord("escape",text,key)){setTagPreview(null);return;}
    if(key.downArrow)setConfirmTag(true);
    else if(key.upArrow)setConfirmTag(false);
    else if(matchChord("enter",text,key))finishTag(confirmTag);
  },{isActive:!!tagPreview,clipboard:false});
  const editor = usePublishFormEditor(form, {busy, onFooter, onDismiss, onSave: submit, isActive:!tagPreview,
    helpTopic:mode==="release_plan"||mode==="signing"?"publish.release":"publish.settings",
    stageField:stagePublishField,
    optionLabels:{tag_source:{package:t({en:"Verified package",zh:"已核验产物"}),source:t({en:"Source and notes only",zh:"仅源码与说明"})},
      kind:platformLabels,
      resource:{issue:t({en:"Issue",zh:"单个问题"}),pull:t({en:"Pull request",zh:"单个合并请求"}),issues:t({en:"Issue list",zh:"问题列表"}),pulls:t({en:"Pull request list",zh:"合并请求列表"})},
      action:{retain_source:t({en:"Keep source",zh:"保留来源"}),retain_work:t({en:"Keep working branch",zh:"保留工作分支"}),
        prepare_archive:t({en:"Prepare archiving",zh:"准备归档"}),prepare_delete:t({en:"Prepare local deletion",zh:"准备删除本地分支"}),
        prepare_publish:t({en:"Prepare branch publication",zh:"准备发布分支"}),prepare_remote_delete:t({en:"Prepare remote deletion",zh:"准备删除远端分支"})},
      package_id:Object.fromEntries(packages.map(pkg=>[pkg.id,`${pkg.version} · ${pkg.filename}`+(packages.some(other=>other.id!==pkg.id && other.version===pkg.version && other.filename===pkg.filename) ? ` · ${pkg.id.slice(-8)}`:"")])),
      reference_id:Object.fromEntries(references.map(record=>[String(record.id),`#${record.id} ${record.author?.login ?? ""} ${record.body ?? record.anchor?.path ?? ""}`.trim()])),
      reference_kind:{comment:t({en:"Comment",zh:"评论"}),anchor:t({en:"Thread",zh:"行内讨论"})},
      decision:Object.fromEntries(Object.entries(reviewChoices).map(([key,choice])=>[key,t(choice)])),
      state:{open:t({en:"Open",zh:"打开"}),closed:t({en:"Closed",zh:"关闭"})},
      side:{LEFT:t({en:"Before",zh:"修改前"}),RIGHT:t({en:"After",zh:"修改后"})},
      followup_status:{pending_reply:t({en:"Awaiting reply",zh:"待回复"}),resolved:t({en:"Resolved",zh:"已处理"})},
      delivery_recipe:{project:t({en:"Project artifacts",zh:"项目产物"}),"gitgo.native":t({en:"Gitgo native update",zh:"Gitgo 原生更新"})},
      upgrade_route:{direct:t({en:"Direct update",zh:"直接升级"}),"legacy-repair":t({en:"Reviewed legacy repair",zh:"已审查的旧版修复路径"})}},
    choices: {tag_source:["source","package"],package_id:packages.map(pkg=>pkg.id), reference_id:references.map(record=>String(record.id)),
      page:Array.from({length:20},(_,index)=>String(index+1)),
      kind: ["github", "gitlab"], resource: mode === "search" ? ["issues", "pulls"] : ["issue", "pull", "issues", "pulls"],
      delivery_recipe:["project","gitgo.native"],upgrade_route:["direct","legacy-repair"],
      decision: ["COMMENT", "APPROVE", "REQUEST_CHANGES"], state: ["open", "closed"], side: ["LEFT", "RIGHT"],
      reference_kind: ["comment", "anchor"], followup_status: ["pending_reply", "resolved"],
      action: ["retain_source", "retain_work", "prepare_archive", "prepare_delete", "prepare_publish", "prepare_remote_delete"]}});
  const visible = Math.max(1, h - (mode === "branch" ? 10 : 7));
  const start = Math.max(0, Math.min(index - Math.floor(visible / 2), fields.length - visible));
  if(tagPreview){
    const remote=tagPreview.remote.trim();
    return <Box flexDirection="column">
      <Text bold>{remote?t({en:"Create and push tag",zh:"创建并推送标签"}):t({en:"Create local tag",zh:"仅创建本地标签"})}</Text>
      <Text>{tagPreview.commit}</Text>
      <Text>{tagPreview.tag_source==="source"?tagPreview.version:item?.packages?.find(pkg=>pkg.id===tagPreview.package_id)?.version} · {remote||t({en:"Local only",zh:"仅本地"})}</Text>
      {tagPreview.tag_source==="source"?<Text>{tagPreview.source_notes.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g," ")}</Text>:null}
      <SelectionRow selected={!confirmTag} onSelect={busy?undefined:()=>setConfirmTag(false)} onActivate={()=>finishTag(false)}>
        <SelectionText>{t({en:"Return to draft",zh:"返回草稿"})}</SelectionText>
      </SelectionRow>
      <SelectionRow selected={confirmTag} onSelect={busy?undefined:()=>setConfirmTag(true)} onActivate={()=>finishTag(true)}>
        <SelectionText>{remote?t({en:"Confirm creation and push",zh:"确认创建并推送"}):t({en:"Confirm local creation",zh:"确认在本地创建"})}</SelectionText>
      </SelectionRow>
    </Box>;
  }
  return <Box flexDirection="column" paddingX={1} flexGrow={1} minHeight={0}>
    <Text bold>{t({en:"Publish",zh:"发布"})} · {t(publishOperationTitle(mode))}</Text>
    {["edit","state","comment_edit","reply","comment","review","issue","pull"].includes(mode)
      ? <Text dimColor>{t({en:"Saving creates a local draft. Sending is a separate action.",zh:"保存为本地草稿，发送需另行确认。"})}</Text> : null}
    {mode === "release_plan" ? <Text dimColor>{item?.packages?.find(pkg => pkg.id === defaults.package_id)?.version ?? ""} · {t({en: "Saving fixes the plan; no remote write occurs.", zh: "保存后固定计划，此时不写入远端。"})}</Text> : null}


    {status || error ? <Text>{status || error}</Text> : null}
    {stale ? <Text>{t({en: "This item changed since the draft. Ctrl+R starts again; Esc keeps the draft.", zh: "事项已变化，旧草稿不能直接保存。Ctrl+R 重新填写；Esc 保留草稿返回。"})}</Text> : null}
    {localState?.error ? <Text>{t({en: "Local draft could not be saved.", zh: "本地草稿未能保存，请保留页面并重试编辑。"})}</Text> : null}
    {mode==="signing"?<Text dimColor>{defaults.repository} · {defaults.account}</Text>:null}
    {form.field==="reference_id" && !references.length ? <Text dimColor>{noReferences}</Text> : null}
    {form.field==="package_id" && !packages.length ? <Text dimColor>{noPackages}</Text> : null}
    {editor.rows(name => mode==="signing"&&name==="token"?t({en:"Ed25519 private key (PEM or base64 seed)",zh:"Ed25519 私钥（PEM 或 base64 种子）"}):t(labels[name]), start, visible)}
  </Box>;
}
