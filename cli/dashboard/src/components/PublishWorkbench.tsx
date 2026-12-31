import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Box, ScrollBox, Text, TerminalRaster, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import {publishItems, type PublishItem, type PublishSnapshot, type PlatformRecord, type PublishPlatformSnapshot} from "../backend/publish.js";
import {useManagedInput,useScrollInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import {useCopy} from "../ui/PageFrame.js";
import {colors, separator, truncate, usePanelSize} from "../theme/index.js";
import {EnumValue} from "./FormFieldRow.js";
import {publishRole,publishState} from "./publishPresentation.js";
import {SelectionRow, SelectionText} from "./Selection.js";
import {HorizontalHeaderStrip} from "./HorizontalHeaderStrip.js";
import {PublishFilePicker} from "./PublishFilePicker.js";
import {PublishItemPanel} from "./PublishItemPanel.js";
import {PublishPanel, PublishSettingsPreview} from "./PublishPanel.js";
import {PublishHistoryPanel, type HistoryEntry} from "./PublishHistoryPanel.js";
import {createPublishStateStore} from "../state/publishLocalState.js";
import {layoutCommitGraph, drawCommitGraph} from "./publishCommitGraph.js";
import {workspaceGraphSvg, commitGraphSvg} from "./publishGraphSvg.js";
import {useGraphicsCapability} from "../ui/terminalGraphics.js";
import {useSvgRaster} from "../ui/svgRaster.js";
import {PublishPrDetails} from "./PublishPrDetails.js";
import {PublishFollowUps} from "./PublishFollowUps.js";
import {PublishRepositoryBrowser} from "./PublishRepositoryBrowser.js";
import {PublishReleaseDetails} from "./PublishReleaseDetails.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {publishCommands, publishSuggestions} from "./publishCommands.js";

type Props = React.ComponentProps<typeof PublishPanel> & {initialWatch?: string;initialRow?: "formal"};
type Commit = {oid: string; parents: string[]; subject: string};
type Formal = Commit & {item_id: string; operation_id: string; sources: string[]; target_ref: string};
type Workspace = {schema_version: number; snapshot_id: string; head_oid: string; commits: Commit[];
  formal_commits: Formal[]; formal_total: number; next_cursor: string | null};
type Row = {id: string; itemId?: string; commit?: Formal; label: string; detail?: string; run: () => void};
type Operation = {itemId?: string; revision?: number; command?: string; values?: Record<string, string>};
const sameTarget = (a:PublishPlatformSnapshot,b:PublishPlatformSnapshot) =>
  a.target.kind===b.target.kind && a.target.instance===b.target.instance &&
  a.target.repository===b.target.repository && a.target.account===b.target.account;
const safe = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

/** Project-scoped terminal navigation. All effects stay in the existing operation controller. */
export function PublishWorkbench(props: Props) {
  const {client, project, onFooter, onDismiss} = props, t = useCopy();
  const {w, h} = usePanelSize({minWidth: 20, widthOffset: 4});
  const [local] = useState(() => props.localState ?? createPublishStateStore().scope(project));
  const [saved] = useState(() => local.get<{tab: number; sub: number; source: string; formal: string; formalOperation?: string; marked: string[]; rowId?: string}>("workbench.view"));
  // A fresh /publish always starts at the project workspace. Returning from a
  // child keeps this mounted owner, rather than restoring an unrelated tab.
  const [tab, setTab] = useState(0), [sub, setSub] = useState(0);
  const [locked,setLocked]=useState(false);
  const [childInput,setChildInput]=useState(false);
  const childFooter=useCallback((value:Parameters<typeof onFooter>[0])=>{
    setChildInput(Boolean(value && !value.hidden));
    onFooter(value);
  },[onFooter]);
  const [settingsSection,setSettingsSection]=useState<"account"|undefined>();
  const [focus, setFocus] = useState<"header" | "sub" | "body">("header");
  const [rowId, setRowId] = useState<string | undefined>(props.initialRow);
  const [branchSource, setBranchSource] = useState<string>();
  const [snapshot, setSnapshot] = useState<PublishSnapshot | null>(null), [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [source, setSource] = useState(saved?.source ?? ""), [formal, setFormal] = useState(saved?.formalOperation ?? saved?.formal ?? "");
  const [marked, setMarked] = useState<string[]>(saved?.marked ?? []);
  const [outgoing, setOutgoing] = useState<string[]>([]);
  const [operation, setOperation] = useState<Operation | null>(null), [history, setHistory] = useState<{itemId: string; head: string; entry: HistoryEntry} | null>(null);
  const [filesOpen,setFilesOpen]=useState(false);
  const [repositoryBrowser, setRepositoryBrowser] = useState<"issues"|"pulls"|null>(null);
  const [follow, setFollow] = useState<string|null>(props.initialWatch??null);
  const [release, setRelease] = useState<{item: PublishItem; packageId: string} | null>(null);
  const [pr, setPr] = useState<{item: PublishItem; snapshot: PublishPlatformSnapshot; document: PlatformRecord} | null>(null);
  const [loading, setLoading] = useState(true);
  const view = `${project}:${tab}:${sub}:${operation ? "operation" : history ? "history" : release ? "release:" + release.packageId : repositoryBrowser ? "repository" : pr ? "pr:" + pr.document.id : "root"}`;
  const pageFeedback = useFeedback({kind: "page", id: view}, {tone: "error"});
  // A confirmed operation result may follow the user across this project's tabs.
  // It is still transient; durable uncertainty remains in the saved item itself.
  const operationFeedback = useFeedback({kind: "project", id: project});
  const setError = pageFeedback.show, setNotice = operationFeedback.show;
  const [pageStack, setPageStack] = useState<string[]>([]), cursor = useRef("");
  const generation = useRef(0), selectedElement = useRef<DOMElement>(null), scroll = useRef<ScrollBoxHandle>(null);
  const items = snapshot?.items ?? [], commits = workspace?.commits ?? [], formalCommits = workspace?.formal_commits ?? [];
  const sourceIndex = Math.max(0, commits.findIndex(c => c.oid === source)), formalIndex = Math.max(0, formalCommits.findIndex(c => c.operation_id === formal || c.oid === formal));
  const sourceCommit = commits[sourceIndex], formalCommit = formalCommits[formalIndex];
  const open = (command: string, item?: PublishItem, values?: Record<string, string>) => setOperation({command, itemId: item?.id, revision:item?.revision, values});
  const read = useCallback(async (pageCursor = "", moreItems = false) => {
    const id = ++generation.current; setLoading(true); setError("");
    const results = await Promise.allSettled([
      publishItems(client, project, moreItems ? snapshot?.next_cursor ?? "" : ""),
      client.callTool("publish.workspace", {project, limit: 50, cursor: pageCursor}) as Promise<Workspace>,
    ]);
    if (generation.current !== id) return;
    const [records, tree] = results;
    if (records.status === "fulfilled") {
      if (moreItems && snapshot && snapshot.snapshot_id !== records.value.snapshot_id) setError("PUBLISH_SNAPSHOT_CHANGED");
      else setSnapshot(moreItems && snapshot ? {...records.value, items: [...snapshot.items, ...records.value.items.filter(n => !snapshot.items.some(p => p.id === n.id))]} : records.value);
    } else setError(String(records.reason?.message || records.reason));
    if (tree.status === "fulfilled") {
      if (tree.value.schema_version !== 1 || !Array.isArray(tree.value.commits) || !Array.isArray(tree.value.formal_commits)) setError("PUBLISH_RESPONSE_MISMATCH");
      else { setWorkspace(tree.value); cursor.current = pageCursor; }
    } else {
      const reason = String(tree.reason?.code || tree.reason?.message || tree.reason);
      setError(reason.includes("PUBLISH_HISTORY_UNAVAILABLE") ? t({
        en:"No readable Git history. Check the repository and create the first commit before consolidating later changes.",
        zh:"无法读取 Git 历史。请检查仓库，完成首次提交后可整理后续改动。"
      }) : reason);
    }
    setLoading(false);
  }, [client, project, snapshot, setError]);
  useEffect(() => { void read(); return () => { generation.current++; }; }, [client, project]);
  const returned = (item?: PublishItem, effectState?: string) => {
    if (item && pr) {
      const fresh = item.collaboration?.snapshots.findLast(s =>
        s.resource.kind === "pull" && String(s.resource.number) === String(pr.document.number ?? pr.document.id)
        && sameTarget(s,pr.snapshot));
      if(item.id===pr.item.id) setPr(fresh?.document ? {item, snapshot:fresh,document:fresh.document} : {...pr,item});
    }
    if (item) { setFormal(item.operations?.findLast(o => o.state === "observed" && o.result_oid)?.id ?? ""); if(tab===0 && item.plan?.destination==="formal")setRowId(item.status==="integrated"?"formal":item.id); }
    setOperation(null); setNotice(t(effectState === "ambiguous" ? {en: "The result is uncertain. Read the saved item and reconcile before repeating an action.", zh: "结果尚未确认，请读取已保存事项并核对，再决定下一步。"}
      : {en: "Saved result refreshed from the project.", zh: "已保存，正在刷新项目中的实际结果。"}), {tone: effectState === "ambiguous" ? "warning" : "success"}); void read(cursor.current);
  };
  const semantic = formalCommits.filter(commit => commit.target_ref !== "refs/heads/publish/outgoing");
  const destination = formalCommit?.target_ref === "refs/heads/publish/outgoing" ? semantic[0] : formalCommit;
  const targetBranch = destination?.target_ref.replace(/^refs\/heads\//, "") ?? "publish/formal";
  const sources = commits.filter(c => marked.length ? marked.includes(c.oid) : c.oid === sourceCommit?.oid);
  const prepare = () => {
    if (marked.some(oid => !commits.some(c => c.oid === oid))) {setError(t({en: "Review or clear marked commits outside this page first.", zh: "请先核对或清空位于其他页的选择。"}), {tone: "warning"}); return;}
    const selected = sources;
    if (!selected.length || selected.length > 32) { setError("PUBLISH_INVALID_SELECTION"); return; }
    const oldest = selected.at(-1)!;
    if (!oldest.parents.length) { setError(t({en: "A source range needs a parent baseline. Select commits after the repository root.", zh: "整理范围需要父提交作为基线，请选择仓库根提交之后的记录。"}), {tone: "warning"}); return; }
    open("/formal", undefined, {source_role: "workspace", source_ref: selected[0]!.oid,
      selected_commits: selected.map(c => c.oid).join(" "), target_role: "workspace",
      target_branch: targetBranch,
      ...(!destination ? {base_oid: oldest.parents[0]!} : {}), title: "", method: "squash"});
  };
  const incoming = items.flatMap(item => [...(item.collaboration?.snapshots ?? [])].reverse().flatMap(s => {
    if (!["pull", "pulls"].includes(s.resource.kind)) return [];
    const docs = s.document ? [s.document] : s.documents ?? [];
    return docs.map(document => ({item, snapshot: s, document}));
  })).filter((value, i, all) => all.findIndex(other => other.item.id === value.item.id && sameTarget(other.snapshot,value.snapshot) && other.document.id === value.document.id) === i);
  // Cursor, multi-selection and branch scope are distinct. A batch cannot silently become its first branch.
  const chosen = semantic.filter(commit => outgoing.includes(commit.operation_id));
  const complete = chosen.length === outgoing.length;
  const branch = outgoing.length ? (complete && chosen.length === 1 ? chosen[0] : undefined)
    : semantic.find(c=>c.operation_id===branchSource) ?? (!branchSource && semantic.length===1 ? semantic[0] : undefined);
  const inspect = (itemId: string) => setOperation({itemId,revision:items.find(item=>item.id===itemId)?.revision});
  const invalidBranch = () => setError(t({en:"Select one formal commit to identify the branch. This action uses the whole branch.",
    zh:"请选择一条正式提交来指定分支。此操作针对该分支的完整序列。"}),{tone:"warning"});
  const rows: Row[] = [];
  if (tab === 0) {
    if (workspace) rows.push({id: "process", label: t({en: "Process Git", zh: "过程 Git"}), detail: sourceCommit ? `${marked.includes(sourceCommit.oid) ? "✓ " : ""}${commits.length===1?sourceCommit.oid.slice(0,8)+"  ":""}${sourceCommit.subject}` : t({en: "No local Git history available", zh: "尚无可读取的本地 Git 历史"}), run: () => {
        if (sourceCommit && workspace) setHistory({itemId: "", head: "workspace", entry: {oid: sourceCommit.oid, cursor: cursor.current, snapshotId: workspace.snapshot_id}});
      }},
      ...(sourceCommit ? [{id: "prepare", label: t(marked.length
        ? {en: `Consolidate ${marked.length} marked commits`, zh: `整理已勾选的 ${marked.length} 条记录`}
        : {en:"Consolidate current commit",zh:"整理当前记录"}),
        detail: `${sources.slice(0, 3).map(c => c.oid.slice(0,8)).join(" · ")}${marked.length > 3 ? " …" : ""} → ${targetBranch}`,
        run: prepare}] : []),
      {id:"working-files",label:t({en:"Select working files",zh:"选择工作区文件"}),run:()=>setFilesOpen(true)},
      {id: "formal", itemId:formalCommit?.item_id, label: t({en: `Local formal Git · ${workspace?.formal_total ?? 0}`, zh: `本地正式 Git · ${workspace?.formal_total ?? 0}`}), detail: formalCommit ? `${formalCommits.length===1?formalCommit.oid.slice(0,8)+"  ":""}${formalCommit.target_ref.replace(/^refs\/heads\//, "")} · ${formalCommit.subject}` : t({en: "No observed local formal commit yet", zh: "尚无已核对的本地正式提交"}), run: () => {if (formalCommit) setHistory({itemId: formalCommit.item_id, head: `formal_operation:${formalCommit.operation_id}`, entry:{oid:formalCommit.oid,cursor:""}});}});
    for (const item of items.filter(i => i.plan?.destination === "formal" && i.status !== "integrated")) rows.push({id: item.id, itemId:item.id, label: item.title, detail: `${publishState(t,item.status)} · ${publishRole(t,item.plan?.target_role ?? "formal")} · ${item.target ?? "—"}`, run: () => inspect(item.id)});
    if (workspace?.next_cursor) rows.push({id: "more-history", label: t({en: "Earlier process history", zh: "更早的过程记录"}), run: () => {setPageStack(v => [...v, cursor.current]); void read(workspace.next_cursor!);}});
    if (pageStack.length) rows.push({id: "previous-history", label: t({en: "Return to newer records", zh: "返回较新的记录"}), run: () => {const next = [...pageStack]; void read(next.pop() ?? ""); setPageStack(next);}});
    if (marked.length) rows.push({id: "clear-selection", label: t({en: "Clear source selection", zh: "清空来源选择"}), run: () => setMarked([])});
  } else if (tab === 1 && sub === 0) {
    for (const commit of semantic) rows.push({
      id: "commit/"+commit.operation_id, itemId:commit.item_id, commit,
      label: `${outgoing.includes(commit.operation_id) ? "✓ " : ""}${commit.subject}`,
      detail: `${commit.oid.slice(0, 8)} · ${commit.target_ref}`, run: () => inspect(commit.item_id)
    });
    if (semantic.length) {
      const detail = branch ? `${branch.target_ref} · ${branch.oid.slice(0,8)}` : t({en:"Select a single source branch",zh:"请选择唯一的来源分支"});
      rows.push(
        {id:"send-branch", itemId:branch?.item_id, detail,
          label:t({en:"Publish the formal branch as a series",zh:"保留正式提交序列，接到远端分支"}),
          run:()=>{
            if(!branch)return invalidBranch();
            setOperation({command:"/branch", itemId:branch.item_id, revision:items.find(i=>i.id===branch.item_id)?.revision,
              values:{action:"prepare_publish",branch:branch.target_ref.replace(/^refs\/heads\//,"")}});
          }},
        {id:"squash-outgoing",label:t({en:"Squash selected formal commits before publication",zh:"合并所选正式提交，再准备发布"}),
          run:()=>{
            const group = outgoing.length ? chosen : branch ? [branch] : [];
            if (!complete || !group.length || group.length > 32 || !group.at(-1)?.parents.length) {
              setError(t({en:"Check all selected commits and their parent baseline.",zh:"请核对所选提交及其父提交基线。"})); return;
            }
            open("/formal",undefined,{target_role:"workspace",source_role:"workspace",source_ref:group[0]!.oid,
              base_oid:group.at(-1)!.parents[0]!,target_branch:"publish/outgoing",
              selected_commits:group.map(commit=>commit.oid).join(" "),title:"",method:"squash"});
          }},
        {id:"outgoing-pr",itemId:branch?.item_id,detail,label:t({en:"Read existing PRs before preparing my PR",zh:"准备我的 PR 前先读取现有合并请求"}),
          run:()=>{
            if(!branch)return invalidBranch();
            setOperation({command:"/remote",itemId:branch.item_id,revision:items.find(i=>i.id===branch.item_id)?.revision,values:{resource:"pulls"}});
          }}
      );
    }
    if(outgoing.length) rows.push({id:"clear-outgoing",label:t({en:"Clear selection",zh:"清空正式提交选择"}),run:()=>setOutgoing([])});
  } else if (tab === 1) {
    for (const entry of incoming) rows.push({id: `${entry.item.id}/${entry.snapshot.id}/${entry.document.id}`, itemId:entry.item.id, label: `#${entry.document.number ?? entry.document.id} ${entry.document.title ?? ""}`, detail: `${publishState(t,entry.document.state ?? "")} · ${entry.snapshot.target.repository}`, run: () => {setPr(entry);}});
    rows.push({id: "refresh-pr", label: t({en: "Read repository PRs", zh: "读取仓库 PR"}), detail: t({en: "Read platform facts even before preparing a local candidate.", zh: "尚无本地候选时也可以读取平台事实。"}), run: () => setRepositoryBrowser("pulls")});
    rows.push({id:"refresh-issue",label:t({en:"Read repository Issues",zh:"读取仓库 Issue"}),run:()=>setRepositoryBrowser("issues")});
    rows.push({id:"follow-ups",label:t({en:"Saved follow-ups",zh:"已保存的协作跟进"}),run:()=>setFollow("")});
  } else if (tab === 2) {
    for (const item of items.filter(i => i.status === "integrated")) {
      if (sub === 0) rows.push({id: item.id, itemId:item.id, label: item.title, detail: `${item.target} · ${item.packages?.length ?? 0} ${t({en: "artifacts", zh: "项产物"})}`, run: () => inspect(item.id)});
      else for (const pkg of item.packages ?? []) rows.push({id: pkg.id, itemId:item.id, label: `${pkg.version} · ${pkg.filename}`, detail: `${pkg.source_oid.slice(0, 8)} · ${t({en: "Fixed package and release phases", zh: "固定产物与发布阶段"})}`, run: () => setRelease({item, packageId: pkg.id})});
    }
  }
  if (!pr && tab !== 3 && snapshot?.next_cursor) rows.push({id: "more-items", label: t({en: "More saved items", zh: "更多已保存事项"}), run: () => void read(cursor.current, true)});
  const row = rowId === undefined ? 0 : rows.findIndex(entry => entry.id === rowId);
  const currentRow = rows[row];
  const stepHistory=(id:"process"|"formal",delta:number)=>{
    if(id==="process")setSource(commits[Math.max(0,Math.min(commits.length-1,sourceIndex+delta))]?.oid??"");
    else setFormal(formalCommits[Math.max(0,Math.min(formalCommits.length-1,formalIndex+delta))]?.operation_id??"");
  };
  const selectedItem = currentRow?.itemId ? items.find(item => item.id === currentRow.itemId) : undefined;
  const selectRow = (index:number) => {
    const target=rows[index];
    if(!target)return;
    setRowId(target.id);
    const commit = target.commit ?? currentRow?.commit;
    if(commit)setBranchSource(commit.operation_id);
  };
  useLayoutEffect(()=>{
    if(focus==="body" && rowId===undefined && currentRow) setRowId(currentRow.id);
  },[focus,rowId,currentRow?.id]);
  const viewState={source:sourceCommit?.oid,formal:formalCommit?.oid,formalOperation:formalCommit?.operation_id,marked,rowId:currentRow?.id};
  const latestView=useRef(viewState);latestView.current=viewState;
  useEffect(() => {
    const timer=setTimeout(()=>{local.set("workbench.view",latestView.current);if(local.error)setError(local.error);},150);
    return ()=>clearTimeout(timer);
  },[local,sourceCommit?.oid,formalCommit?.operation_id,marked,currentRow?.id,setError]);
  useEffect(()=>()=>local.set("workbench.view",latestView.current),[local]);
  const child = follow !== null || filesOpen || operation || history || pr || release || repositoryBrowser || tab === 3 && focus === "body";
  const helpTopic=tab===0?"publish.workspace":tab===1?"publish.collaboration":tab===2?"publish.release":"publish.settings";
  const context = {item:selectedItem, more:Boolean(snapshot?.next_cursor)};
  const help=useLocalHelpCommand(helpTopic,onFooter,!child,focus==="body"?{
    suggest:input=>publishSuggestions(context,input,t),
    run:command=>{
      const name=command.trim().split(/\s+/)[0]!.slice(1);
      if (!publishCommands(context).some(c=>c.name===name)) {
        setError(t({en:"Select a saved item that supports this action.",zh:"请选中支持此操作的已保存事项。"}));return;
      }
      if(command==="/refresh"){void read(cursor.current);return;}
      if(command==="/more"){void read(cursor.current,true);return;}
      if(command==="/formal" && tab===0 && sourceCommit && ["process","prepare"].includes(currentRow?.id??"")){prepare();return;}
      open(command,selectedItem);
    }
  }:undefined);
  const active = items.some(item => ["queued", "running", "stopping"].includes(item.run?.state ?? "") || ["queued", "running", "stopping"].includes(item.release_controller?.job?.state ?? "") || ["checking", "pausing", "executing"].includes(item.status));
  useEffect(() => {
    if (child || !active) return;
    const timer = setInterval(() => {void read(cursor.current);}, 1000);
    return () => clearInterval(timer);
  }, [Boolean(child), active, read]);
  useEffect(() => {if (!child&&!help.active) {onFooter({hidden: true}); return () => onFooter(null);}}, [Boolean(child), onFooter,help.active]);
  const secondaryFor = (index: number) => index === 1 ? [t({en: "My contributions", zh: "我的提交"}), t({en: "Incoming PRs", zh: "收到的 PR"})]
    : index === 2 ? [t({en: "Release preparation", zh: "发布准备"}), t({en: "Existing versions", zh: "已有版本"})] : [];
  const secondary = secondaryFor(tab);
  const enterTab = (index: number) => setFocus(secondaryFor(index).length ? "sub" : "body");
  const selectTab = (next: React.SetStateAction<number>) => {
    if(locked || childInput || help.active) return;
    if(release || operation) void read(cursor.current);
    setHistory(null);setFilesOpen(false);setFollow(null);setRepositoryBrowser(null);setPr(null);setRelease(null);setOperation(null);
    setSettingsSection(undefined);
    setTab(next);setSub(0);setRowId(undefined);
  };
  const selectSubTab = (next: React.SetStateAction<number>) => { setSub(next); setRowId(undefined); };
  useScrollInput(scroll,!child&&!help.active);
  useManagedInput((text, key) => {
    if(help.handle(text,key))return;
    if (matchChord("escape", text, key)) {
      if (pr) {setPr(null); setRowId(undefined);}
      else if (focus === "header") onDismiss();
      else setFocus(focus === "body" && secondary.length ? "sub" : "header");
      return;
    }
    if (focus === "header") {
      const delta = matchChord("left", text, key) ? -1 : matchChord("right", text, key) ? 1 : 0;
      if (delta) selectTab(v => Math.max(0, Math.min(3, v + delta)));
      else if (matchChord("enter", text, key)) enterTab(tab);
      return;
    }
    if (focus === "sub") {
      const delta = matchChord("left", text, key) ? -1 : matchChord("right", text, key) ? 1 : 0;
      if (delta) selectSubTab(v => Math.max(0, Math.min(secondary.length - 1, v + delta)));
      else if (matchChord("enter", text, key)) setFocus("body");
      else if (matchChord("up", text, key)) setFocus("header");
      return;
    }
    const delta = matchChord("left", text, key) ? -1 : matchChord("right", text, key) ? 1 : 0;
    if (tab===0 && delta && (currentRow?.id==="process" || currentRow?.id==="formal"))stepHistory(currentRow.id,delta);
    else if (matchChord("up", text, key)) selectRow(Math.max(0,row-1));
    else if (matchChord("down", text, key)) selectRow(Math.min(rows.length-1,row+1));
    else if (text === " " && tab === 0 && currentRow?.id === "process" && sourceCommit) setMarked(v => v.includes(sourceCommit.oid) ? v.filter(oid => oid !== sourceCommit.oid) : [...v, sourceCommit.oid]);
    else if (text === " " && tab === 1 && sub === 0) {const id=currentRow?.commit?.operation_id; if (id) setOutgoing(value => value.includes(id) ? value.filter(mark => mark !== id) : [...value, id]);}
    else if (matchChord("enter", text, key)) currentRow?.run();
    else if (key.ctrl && text === "r") {setPageStack([]); void read();}
  }, {isActive: !child});
  const processGraph = useMemo(() => layoutCommitGraph(commits, [], workspace?.head_oid), [workspace]);
  const formalGraph = useMemo(() => layoutCommitGraph(formalCommits, [], formalCommits[0]?.oid), [workspace]);
  const collaborationGraph = useMemo(() => layoutCommitGraph(semantic, [], semantic[0]?.oid), [workspace]);
  const capability = useGraphicsCapability(), graphRows = Math.max(4, Math.min(9, h - 14));
  const graphBand=currentRow?.id==="formal"?"formal":"process";
  const collaborationSelection=tab===1&&sub===0?Math.max(0,semantic.findIndex(c=>c.operation_id===(currentRow?.commit??branch)?.operation_id)):0;
  const scene = useMemo(() => !child && capability.sixel && h >= 18 ? tab === 0 && (commits.length || formalCommits.length) ? workspaceGraphSvg(processGraph, formalGraph, formalCommits,
    sourceIndex, formalIndex, graphBand, w, graphRows, capability)
    : tab === 1 && sub===0 && semantic.length ? commitGraphSvg(collaborationGraph, collaborationSelection, w, graphRows, capability) : null : null,
    [tab, sub, Boolean(child), capability, h, workspace, sourceIndex, formalIndex, collaborationSelection, graphBand, w, graphRows]);
  const raster = useSvgRaster(scene);
  useLayoutEffect(() => {
    if (selectedElement.current) scroll.current?.scrollIntoView(selectedElement.current);
  }, [row, tab, sub, w, h, Boolean(raster.image), Boolean(child)]);
  const header = <><HorizontalHeaderStrip items={[t({en:"Workspace",zh:"工作区"}), t({en: "Collaboration", zh: "协作"}), t({en: "Releases", zh: "版本发布"}), t({en: "Configuration", zh: "配置"})].map((label, index) => ({id: String(index), label}))}
    selected={tab} width={w} contentFocused={focus !== "header" || Boolean(child)}
    onSelect={!locked && !childInput && !help.active ? index => { selectTab(index); setFocus("header"); } : undefined}
    onActivate={enterTab}/>
    <Text color={colors.divider.color}>{separator(w)}</Text></>;
  if (release) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<PublishReleaseDetails key={`${project}/${release.item.id}/${release.packageId}`}
    client={client} project={project} initialItem={release.item} packageId={release.packageId} localState={local} onFooter={childFooter} onLock={setLocked}
    onDismiss={() => {setRelease(null); void read();}}/></Box>;
  if (filesOpen) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}
    <PublishFilePicker key={project} project={project} client={client} onDismiss={()=>setFilesOpen(false)}
      onSelect={values=>{setFilesOpen(false);open("/formal",undefined,{...values,target_branch:targetBranch});}}/>
  </Box>;
  if (operation) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<PublishItemPanel {...props} onFooter={childFooter} onLock={setLocked} localState={local} initial={operation} onResult={returned} onDismiss={() => {setOperation(null); void read(cursor.current);}}/></Box>;
  if (history) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<PublishHistoryPanel {...props} onFooter={childFooter} itemId={history.itemId} head={history.head} entry={history.entry} localState={local} onDismiss={() => setHistory(null)}/></Box>;
  if (follow !== null) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}
    <PublishFollowUps key={project} client={client} project={project} items={items} initial={follow}
      onFooter={childFooter} onDismiss={()=>props.initialWatch?onDismiss():setFollow(null)}/></Box>;
  if (repositoryBrowser) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<PublishRepositoryBrowser key={project+repositoryBrowser} collection={repositoryBrowser}
    onTracked={id=>{setRepositoryBrowser(null);setFollow(id);}} client={client} project={project} items={items} localState={local} onFooter={childFooter} onDismiss={() => setRepositoryBrowser(null)}
    onBind={(item, values) => {setRepositoryBrowser(null); open("/remote", item, values);}}/></Box>;
  if (pr) return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<FeedbackMessage feedback={pageFeedback.message}/><PublishPrDetails {...pr} onFooter={childFooter} localState={local} onDismiss={() => {setPr(null); setError("");}}
    onCommand={(command, values) => {
      if (["/work", "/flow", "/decide"].includes(command) && (!pr.document.refs?.head_sha || pr.item.candidate_oid !== pr.document.refs.head_sha)) {
        setError(t({en: "This PR source is not the item's fixed candidate. Bind and prepare the exact source before taking over or integrating it.", zh: "这个 PR 的来源尚未绑定到当前固定候选。接手或合入前需要先准备对应来源，避免处理错误的提交。"})); return;
      }
      open(command, pr.item, values);
    }}/></Box>;
  if (tab === 3 && focus === "body") return <Box flexDirection="column" flexGrow={1} minHeight={0}>{header}<PublishPanel {...props} onLock={setLocked} localState={local} initialSection={settingsSection} onOpenFormal={()=>{setTab(0);setSub(0);setRowId("formal");setFocus("body");}} onOpenAccount={() => open("/account")} onDismiss={() => {setSettingsSection(undefined);setFocus("header");}}/></Box>;
  return <Box flexDirection="column" paddingX={1} flexGrow={1} minHeight={0}>
    {header}
    {secondary.length ? <HorizontalHeaderStrip items={secondary.map((label, index) => ({id: String(index), label}))} selected={sub} width={w}
      contentFocused={focus !== "sub"} onSelect={!help.active ? index => { selectSubTab(index); setFocus("sub"); } : undefined}
      onActivate={() => setFocus("body")}/> : null}
    <Text dimColor wrap="truncate-end">{safe(project)}{loading && tab!==3 ? t({en: " · Reading…", zh: " · 正在读取…"}) : ""}</Text>
    <FeedbackMessage feedback={pageFeedback.message}/>
    <FeedbackMessage feedback={operationFeedback.message}/>
    {local.error ? <Text color={colors.danger}>{safe(local.error)}</Text> : null}
    {/* Ink only emits rasters outside scrolling subtrees. Text rails can still scroll on short terminals. */}
    {raster.image ? <TerminalRaster image={raster.image} columns={w} rows={graphRows}/> : null}
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      {tab === 3 ? <PublishSettingsPreview/> : null}
      {tab === 0 && !pr ? <Box flexDirection="column">
        {sourceCommit ? <Text dimColor>{t({en:"Select commits or choose working files separately",zh:"可整理已提交记录，或单独选择工作区文件"})}</Text> : null}
        {!raster.image && <>
          {drawCommitGraph(processGraph, sourceIndex, w, 3).map((line, i) => <Text key={`p${i}`}>{line}</Text>)}

          {drawCommitGraph(formalGraph, formalIndex, w, 3).map((line, i) => <Text key={`f${i}`}>{line}</Text>)}
        </>}
        {formalCommit ? <Text dimColor>{formalCommit.oid.slice(0, 8)} ← {formalCommit.sources.map(oid => oid.slice(0, 8)).join(" · ")}</Text> : null}
        {raster.error ? <Text dimColor>{t({en: "Vector graph unavailable; using the same rail layout in text.", zh: "矢量图不可用，当前显示同一线轨布局的文字兼容视图。"})}</Text> : null}
        {marked.some(oid => !commits.some(c => c.oid === oid)) ? <Text>{t({en: "Some marked commits are outside this page. Return to that page or clear selection before consolidation.", zh: "部分选择位于其他页，请返回核对或清空选择后整理。"})}</Text> : null}
      </Box> : null}

      {tab === 1 && sub === 0 && semantic.length ? <Box flexDirection="column">
        <Text dimColor>{t({en: "Local formal Git · remote refs appear only after explicit observation", zh: "本地正式 Git · 远端引用需明确读取后核对"})}</Text>
        {!raster.image && drawCommitGraph(collaborationGraph, collaborationSelection, w, 3).map((line, index) => <Text key={index}>{line}</Text>)}
      </Box> : null}


      {row<0 && !loading && rows.length ? <Text color={colors.warning}>{t({en:"Selection no longer available. Select a row again.",zh:"原选择已不在当前列表，请重新选择。"})}</Text>:null}
      {rows.map((entry, index) => {
        const active = index === row && focus === "body";
        const rail=tab===0 && (entry.id==="process"||entry.id==="formal") ? entry.id : undefined;
        const count=rail==="process"?commits.length:formalCommits.length;
        const current=rail==="process"?sourceCommit:formalCommit;
        const focusEntry=!child && !help.active ? ()=>{setFocus("body");selectRow(index);} : undefined;
        return <Box ref={index === row ? selectedElement : undefined} key={entry.id} flexDirection="column" marginTop={1}>
          <Box>
            <SelectionRow selected={active} flexGrow={1} minWidth={0} onSelect={focusEntry} onActivate={entry.run}>
              <SelectionText wrap="truncate-end">{safe(entry.label)}</SelectionText>
            </SelectionRow>
            {rail && count>1 && current ? <EnumValue editing={false} compact value={current.oid.slice(0,8)}
              onFocus={focusEntry} onStep={focusEntry?delta=>stepHistory(rail,delta):undefined}/> : null}
          </Box>
          {entry.detail ? <Text dimColor wrap="truncate-end">  {truncate(safe(entry.detail), Math.max(1, w - 2))}</Text> : null}
        </Box>;
      })}
      {!rows.length && tab !== 3 && !loading && !pageFeedback.message && (tab!==0||workspace) ? <Text dimColor>{t({en: "No saved records in this view.", zh: "此处尚无已保存记录。"})}</Text> : null}
    </ScrollBox>

  </Box>;
}
