import {usePublishTabLock} from "../hooks/usePublishForm.js";
import React, {useEffect, useLayoutEffect, useState} from "react";
import {Box, Text} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {publishGet, publishSet, templateList} from "../backend/tools.js";
import type {PublishLocalState} from "../state/publishLocalState.js";
import type {UseTextInputReturn} from "../hooks/useTextInput.js";
import {usePublishForm} from "../hooks/usePublishForm.js";
import {publishRole} from "./publishPresentation.js";
import {platformLabels,stagePublishField} from "./publishFieldChoices.js";
import {usePublishFormEditor} from "../hooks/usePublishFormEditor.js";
import {useManagedInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {useCopy} from "../ui/PageFrame.js";
import type {Copy} from "../ui/pageContract.js";
import {colors, usePanelSize} from "../theme/index.js";
import {HorizontalHeaderStrip} from "./HorizontalHeaderStrip.js";
import type {FooterConfig} from "./CommandBar.js";
import {formatChecks, parseChecks} from "./publishChecks.js";
import type {PublishCheck} from "../backend/publish.js";
import {publishCommand} from "../backend/publish.js";
import {randomUUID} from "node:crypto";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";

type Props = {
  localState?: PublishLocalState; client: BackendClient; project: string; cmdInput: UseTextInputReturn;
  onFooter: (config: FooterConfig | null) => void; onDismiss: () => void;
  onOpenTrial: () => void; onOpenFormal: () => void; onOpenAccount?: () => void;
  initialSection?: "account"; onLock?:(locked:boolean)=>void;
};
type Data = {commit_format: Record<string, unknown>; privacy: Record<string, unknown>; authorship?: Record<string, unknown>;
  remote_url: string; platform_target?: Record<string,string>; repositories?: Record<string, string>; checks?: PublishCheck[]};
const tabs: Copy[] = [{en: "Repository / branches", zh: "仓库与分支"}, {en: "Account", zh: "账户"},
  {en: "Commit conventions", zh: "提交规范"}, {en: "Privacy / authorship", zh: "隐私与署名"}, {en: "Verification", zh: "验证检查"}];
const labels: Record<string, Copy> = {
  remote_url: {en: "Remote repository", zh: "远端仓库"}, trial: {en: "Legacy trial changes", zh: "查看旧版试验变更"}, formal: {en: "Inspect Formal commits", zh: "查看正式提交"},
  account: {en: "Configure repository account", zh: "配置仓库账户"}, prefix: {en: "Prefix", zh: "前缀"}, number_start: {en: "Starting number", zh: "起始编号"},
  padding: {en: "Zero padding", zh: "编号补零"}, plugins: {en: "Commit plugins (; separated)", zh: "提交插件（; 分隔）"}, template_name: {en: "Template", zh: "模板"},
  enabled: {en: "Privacy scan", zh: "隐私扫描"}, deep_scan: {en: "Deep scan", zh: "深度扫描"}, content_level: {en: "Content level", zh: "内容级别"},
  severity_threshold: {en: "Minimum severity", zh: "最低严重级别"}, exclude_paths: {en: "Excluded paths (; separated)", zh: "排除路径（; 分隔）"},
  include_paths: {en: "Explicit includes (; separated)", zh: "显式包含（; 分隔）"}, ignored_rules: {en: "Ignored rules (; separated)", zh: "忽略规则（; 分隔）"},
  approved_fingerprints: {en: "Approved fingerprints (; separated)", zh: "已批准匹配（; 分隔）"}, extra_patterns: {en: "Custom secret rules (JSON array)", zh: "自定义秘密规则（JSON 数组）"},
  mode: {en: "Authorship mode", zh: "署名策略"}, strip_commit_coauthors: {en: "Remove tool coauthor trailers", zh: "清理工具共同署名"},
  strip_code_comments: {en: "Clean tool authorship comments", zh: "清理工具署名注释"}, checks: {en: "Required checks", zh: "必需检查"},
};
const privacyFields = ["enabled", "deep_scan", "content_level", "severity_threshold", "exclude_paths", "include_paths", "ignored_rules", "approved_fingerprints", "extra_patterns"];
const authorshipFields = ["mode", "strip_commit_coauthors", "strip_code_comments"];
const arrays = ["plugins", "exclude_paths", "include_paths", "ignored_rules", "approved_fingerprints"];
const fieldSets = [["remote_url", "trial", "formal"], ["account"], ["prefix", "number_start", "padding", "plugins", "template_name"], [...privacyFields, ...authorshipFields], ["checks"]];

/** The outer header owns focus here. Rendering this list never opens a form,
 * reads account details, or interprets a draft as a saved configuration. */
export function PublishSettingsPreview() {
  const t=useCopy();
  return <Box flexDirection="column" flexShrink={0}>
    <Text>{tabs.map(t).join(" · ")}</Text>
    <Text dimColor>{t({en:"Enter or double-click Configuration to choose a section",zh:"按 Enter 或双击「配置」选择分组",keys:true})}</Text>
  </Box>;
}

export function PublishPanel(props: Props) {
  const t = useCopy(), {w} = usePanelSize({minWidth: 20, widthOffset: 4});
  const [locked,setLocked]=useState(false);
  const [tab, setTab] = useState(() => props.initialSection === "account" ? 1 : Math.max(0, Math.min(tabs.length-1, props.localState?.get<number>("settings.tab") ?? 0)));
  const [focus, setFocus] = useState<"header" | "body">("header"), [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setData(null); setFailed(false); setFocus("header");
    void publishGet(props.client, props.project).then((value:any) => {
      if (!current) return;
      if (!value || value.error || (value.project && value.project !== props.project)) setFailed(true);
      else setData(value as Data);
    }).catch(() => {if(current)setFailed(true);});
    return () => { current = false; };
  }, [props.client, props.project, attempt]);
  const enterSection = () => {
    // No editor exists while waiting or after a read error. Leave Esc and
    // the active header in charge, and allow a deliberate retry.
    if (data) setFocus("body");
    else if (failed) {setFailed(false);setAttempt(v=>v+1);}
  };
  useEffect(() => {props.localState?.set("settings.tab", tab);}, [tab]);
  const help=useLocalHelpCommand("publish.settings",props.onFooter,focus==="header");
  usePublishTabLock(props.onLock,locked||help.active);
  const fields={focused:focus==="body",onFocus:help.active?undefined:()=>setFocus("body"),onLock:setLocked};
  useEffect(() => {if (focus === "header"&&!help.active) {props.onFooter({hidden: true}); return () => props.onFooter(null);}}, [focus, props.onFooter,help.active]);
  useManagedInput((text, key) => {
    if(help.handle(text,key))return;
    if (matchChord("escape", text, key)) props.onDismiss();
    else if (matchChord("left", text, key)) setTab(v => Math.max(0, v - 1));
    else if (matchChord("right", text, key)) setTab(v => Math.min(tabs.length - 1, v + 1));
    else if (matchChord("enter", text, key)) enterSection();
  }, {isActive: focus === "header"});
  return <Box flexDirection="column" paddingX={1} flexGrow={1} minHeight={0}>
    <HorizontalHeaderStrip items={tabs.map((label, index) => ({id: String(index), label: t(label)}))} selected={tab} width={w} contentFocused={focus !== "header"}
      onSelect={!locked && !help.active ? next=>{setTab(next);setFocus("header");} : undefined} onActivate={enterSection}/>
    {failed ? <Text dimColor>{t({en:"Could not read the publish settings. Enter retries, Esc returns.",zh:"无法读取发布配置。按 Enter 重试，Esc 返回。",keys:true})}</Text>
      : !data ? <Text dimColor>{t({en: "Reading settings…", zh: "正在读取配置…"})}</Text> : tab === 1 ?
      <AccountFields {...props} data={data} onSaved={setData} {...fields} onDismiss={() => setFocus("header")}/> :
      <SettingFields key={tab} {...props} data={data} tab={tab} {...fields} onDismiss={() => setFocus("header")} onSaved={value => setData(value)}/>}

  </Box>;
}

/** Account fields belong directly to the Account section, not a third menu. */
type Focusable={focused:boolean;onFocus?:()=>void};
function AccountFields(props: Props & Focusable & {data: Data; onSaved:(data:Data)=>void}) {
  const t = useCopy(), [busy, setBusy] = useState(false);
  const feedback = useFeedback({kind: "page", id: `${props.project}:publish/account`});
  const status = feedback.text, setStatus = feedback.show;
  const defaults = {kind: "github", instance: "https://github.com", repository: "", account: "", ...props.data.platform_target, token: ""};
  const form = usePublishForm(props.localState, "settings/account", defaults, props.project, () => Object.keys(defaults));
  const accountLabels: Record<string, Copy> = {kind: {en: "Platform", zh: "平台"}, instance: {en: "Instance", zh: "实例地址"},
    repository: {en: "Repository", zh: "仓库"}, account: {en: "Account", zh: "账户"}, token: {en: "Access token", zh: "访问令牌"}};
  const editor = usePublishFormEditor(form, {busy, isActive: props.focused, onFocus:props.onFocus, onFooter: props.onFooter, onDismiss: props.onDismiss,
    choices: {kind: ["github", "gitlab"]}, stageField:stagePublishField, optionLabels:{kind:platformLabels}, onSave: async values => {
      setBusy(true); setStatus("");
      try {
        const {token, ...target} = values;
        if(token)await publishCommand(props.client, props.project, "account.save", {target, token}, randomUUID());
        await publishSet(props.client, props.project, "platform_target", target, props.data.platform_target ?? {});
        props.onSaved(await publishGet(props.client, props.project) as Data);
        form.setValues({...values, token: ""}); if (form.field === "token") form.input.setValue("");
        setStatus(t(token?{en: "Credential saved. Repository access still verifies this account.", zh: "凭据已保存；读取仓库时仍会核对账户。"}:
          {en:"Repository account saved; reads use the existing credential for this target.",zh:"仓库账户已保存；读取时使用这个目标已有的凭据。"}));
      } catch (error: any) {setStatus(String(error?.message || error), {tone: "error"});}
      finally {setBusy(false);}
    }});
  useLayoutEffect(()=>{props.onLock?.(editor.locked||busy);},[editor.locked,busy,props.onLock]);
  return <Box flexDirection="column" flexGrow={1} minHeight={0}>
    {editor.rows(name => t(accountLabels[name]!))}
    <FeedbackMessage feedback={feedback.message}/>
  </Box>;
}

function SettingFields(props: Props & Focusable & {data: Data; tab: number; onSaved: (data: Data) => void}) {
  const {data, tab} = props, t = useCopy(), {h} = usePanelSize({minWidth: 20});
  const defaults: Record<string, string> = {};
  const source = tab === 0 ? {remote_url: data.remote_url, trial: "↵", formal: "↵"} : tab === 1 ? {account: "↵"} : tab === 2 ? data.commit_format
    : tab === 3 ? {...data.privacy, mode: "mixed", strip_commit_coauthors: true, strip_code_comments: false, ...data.authorship} : {checks: formatChecks(data.checks ?? [])};
  for (const name of fieldSets[tab]!) {
    const value = (source as Record<string, unknown>)[name];
    defaults[name] = name === "extra_patterns" ? JSON.stringify(value ?? []) : Array.isArray(value) ? value.join("; ") : String(value ?? "");
  }
  const form = usePublishForm(props.localState, `settings/group/${tab}`, defaults, JSON.stringify(data), () => fieldSets[tab]!, {persistPristine: false});
  const [templates,setTemplates] = useState<string[]>();
  useEffect(() => {
    if (tab !== 2 || !props.focused || form.field !== "template_name") return;
    let current = true;
    setTemplates(undefined);
    void templateList(props.client).then(items => {
      if (current) setTemplates(Array.isArray(items) ? items.map(item=>item?.name).filter(name=>typeof name==="string" && name) : []);
    }).catch(()=>{if(current)setTemplates([]);});
    return ()=>{ current=false; };
  }, [tab, props.client, props.focused, form.field]);
  const [busy, setBusy] = useState(false);
  const feedback = useFeedback({kind: "page", id: `${props.project}:publish/settings/group/${tab}`}, {tone: "error"});
  const status = feedback.text, setStatus = feedback.show;
  const editor = usePublishFormEditor(form, {busy, isActive: props.focused, onFocus:props.onFocus, onFooter: props.onFooter, onDismiss: props.onDismiss,
    optionLabels: {
      ...Object.fromEntries(["padding","enabled","deep_scan","strip_commit_coauthors","strip_code_comments"].map(key=>
        [key,{true:t({en:"On",zh:"开启"}),false:t({en:"Off",zh:"关闭"})}])),
      mode:{mixed:t({en:"Mixed",zh:"混合"}),clean:t({en:"Clean",zh:"清理"})},
      severity_threshold:{low:t({en:"Low",zh:"低"}),medium:t({en:"Medium",zh:"中"}),high:t({en:"High",zh:"高"}),critical:t({en:"Critical",zh:"严重"})},
    },
    choices: {template_name: templates ?? [], padding: ["false", "true"], enabled: ["true", "false"], deep_scan: ["false", "true"], content_level: ["1", "2", "3"],
      severity_threshold: ["low", "medium", "high", "critical"], mode: ["mixed", "clean"], strip_commit_coauthors: ["true", "false"], strip_code_comments: ["false", "true"]},
    actions: {trial: props.onOpenTrial, formal: props.onOpenFormal, account: props.onOpenAccount ?? (() => setStatus(t({en: "Open account settings from Publish.", zh: "请从 Publish 打开账户配置。"})))},
    onSave: async values => {
      if (busy || tab === 1) return;
      setBusy(true); setStatus("");
      try {
        const parsed: Record<string, unknown> = {};
        for (const name of fieldSets[tab]!.filter(name => !["trial", "formal"].includes(name))) {
          const raw = values[name]!.trim();
          parsed[name] = arrays.includes(name) ? raw.split(";").map(v => v.trim()).filter(Boolean)
            : name === "extra_patterns" ? JSON.parse(raw) : name === "number_start" || name === "content_level" ? Number(raw)
            : ["enabled", "deep_scan", "padding", "strip_commit_coauthors", "strip_code_comments"].includes(name) ? raw === "true" : raw;
        }
        if (tab === 2 && (!Number.isInteger(parsed.number_start) || Number(parsed.number_start) < 0)) throw Error(t({en: "Starting number must be a non-negative integer", zh: "起始编号必须为非负整数"}));
        const section = ["remote_url", "", "commit_format", "privacy_authorship", "checks"][tab]!;
        const value = tab === 0 ? parsed.remote_url : tab === 2 ? {...data.commit_format, ...parsed} : tab === 4 ? parseChecks(values.checks!, data.checks)
          : {privacy: {...data.privacy, ...Object.fromEntries(privacyFields.map(name => [name, parsed[name]]))}, authorship: {...data.authorship, ...Object.fromEntries(authorshipFields.map(name => [name, parsed[name]]))}};
        const expected = tab === 0 ? data.remote_url : tab === 2 ? data.commit_format : tab === 4 ? data.checks ?? []
          : {privacy: data.privacy, authorship: data.authorship ?? {}};
        await publishSet(props.client, props.project, section, value, expected);
        props.localState?.remove(`settings/group/${tab}`);
        const saved = await publishGet(props.client, props.project) as Data;
        form.accept(values, JSON.stringify(saved));
        props.onSaved(saved); props.onDismiss();
      } catch (e: any) {
        setStatus(String(e?.message || e));
        try {props.onSaved(await publishGet(props.client, props.project) as Data);} catch { /* Preserve the draft and original failure. */ }
      } finally {setBusy(false);}
    }});
  useLayoutEffect(()=>{props.onLock?.(editor.locked||busy);},[editor.locked,busy,props.onLock]);
  const count = Math.max(1, h - 13), start = Math.max(0, Math.min(form.index - Math.floor(count / 2), form.fields.length - count));
  return <Box flexDirection="column" flexGrow={1} minHeight={0}>
    {tab === 0 ? Object.entries(data.repositories ?? {}).map(([role, path]) => <Text key={role} dimColor wrap="truncate-end">{publishRole(t,role)}: {path || "—"}</Text>) : null}


    {tab === 2 && props.focused && form.field==="template_name" && !templates?.length ?
      <Text dimColor>{t(templates ? {en:"No templates available. Reopen this section to retry.",zh:"暂无可选模板，重新进入此页可重试。"} : {en:"Reading templates…",zh:"正在读取模板…"})}</Text> : null}
    {editor.rows(name => t(labels[name]!), start, count)}
    {form.stale ? <Text>{t({en: "Settings changed. Ctrl+R reloads the current values.", zh: "配置已变化，请 Ctrl+R 重新读取当前值。"})}</Text> : null}
    <FeedbackMessage feedback={feedback.message}/>
  </Box>;
}
