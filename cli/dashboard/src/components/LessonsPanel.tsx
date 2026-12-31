import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {SelectionText} from "./Selection.js";
import {isBindingAction, applicationBindings} from "../input/router.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages,standardKey,moveSelection,reconcileSelection} from "../ui/pageContract.js";
import {PageActions} from "../ui/PageActions.js";
import React, {memo, useState, useEffect, useCallback, useRef} from "react";
import {Box, ScrollBox, Text, type ScrollBoxHandle} from "@anthropic/ink";
import {useManagedInput as useInput, useScrollInput} from "../input/runtime.js";
import type {BackendClient} from "../backend/client.js";
import {lessonHarvestResolve, lessonHarvestList, lessonHarvestContext, lessonList, lessonSearch, lessonVerify} from "../backend/tools.js";
import {resolveLessonsKey} from "../input/overlays/lessons.js";
import {colors, usePanelSize} from "../theme/index.js";
import {LessonsTab} from "./LessonsTab.js";
import {BtwPanel} from "./BtwPanel.js";
import type {UseTextInputReturn} from "../hooks/useTextInput.js";
import {applyTextOp} from "../hooks/useTextInput.js";
import type {FooterConfig} from "./CommandBar.js";
import {EDIT_FIELDS, fieldValue, proposalReviews, reviseField, reviewsForSubmit, type CandidateReview} from "./lessonReview.js";
import {ExperiencePendingPanel} from "./ExperiencePendingPanel.js";
import {ExperienceLibrary} from "./ExperienceLibrary.js";
import {LessonSharing,type ShareableLesson} from "./LessonSharing.js";
import type {ExperiencePending} from "../hooks/useExperiencePending.js";
type Props = {client: BackendClient; project: string; cols: number; initialQuery?: string; initialLegacy?: boolean; onDismiss: () => void;
  interactive?: boolean; cmdInput?: UseTextInputReturn; onFooter?: (config: FooterConfig | null) => void;
  experiencePending?: ExperiencePending | null; onDismissPending?: () => void};
const FIELD_LABELS={
 trigger:{en:"Trigger",zh:"触发条件"},rule:{en:"Rule",zh:"规则"},knowledge_type:{en:"Type",zh:"类型"},
 conditions:{en:"Conditions",zh:"适用条件"},validation:{en:"Validation",zh:"验证"},
 novelty:{en:"Novelty",zh:"新颖性"},limitations:{en:"Limitations",zh:"限制"}
} as const;
type Mode = "list" | "search" | "confirm" | "edit" | "evidence" | "discuss" | "pending" | "sharing";

/** The current project library owns the entry point. Do not fetch legacy
 * records or let legacy search share the active query until it is opened. */
export const LessonsPanel = memo(function LessonsPanel(props:Props) {
  const {client,project,initialQuery,experiencePending:pending,onDismissPending,onFooter,interactive=true}=props;
  const [page,setPage]=useState<"saved"|"pending"|"legacy">(props.initialLegacy?"legacy":"saved");
  const {w}=usePanelSize({minWidth:40,widthOffset:6});
  const [firstQuery,setFirstQuery]=useState(initialQuery);
  if(onDismissPending || page==="pending")return <ExperiencePendingPanel pending={pending} client={client}
    project={project} cols={w} interactive={interactive} onFooter={onFooter}
    onDismiss={onDismissPending??(()=>setPage("saved"))}/>;
  if(!pending || !client.supportsOperation?.("experience.library"))return <LegacyLessons {...props}/>;
  if(page==="legacy")return <LegacyLessons {...props} initialQuery={undefined} experiencePending={null}
    legacy onDismiss={()=>setPage("saved")}/>;
  return <ExperienceLibrary key={pending.projectId} pending={pending} client={client} project={project}
    cols={w} search={firstQuery} interactive={interactive} onFooter={onFooter}
    onOpen={target=>{setFirstQuery(undefined);setPage(target);}} onDismiss={props.onDismiss}/>;
});

function LegacyLessons({client, project, initialQuery, onDismiss,
  interactive = true, cmdInput, onFooter, experiencePending, legacy=false}: Props & {legacy?:boolean}) {
  const t=useCopy();
  const [actionIndex,setActionIndex]=useState(0),[actionsFocused,setActionsFocused]=useState(true);
  const [lessons, setLessons] = useState<any>(null);
  const [proposals, setProposals] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode,setMode]=useState<Mode>(initialQuery?"search":"list");
  const [query, setQuery] = useState(initialQuery || "");
  const [searchResults, setSearchResults] = useState<any[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchGeneration = useRef(0);
  const [sel, setSel] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const resolving = useRef(false);
  const [proposal, setProposal] = useState<any>(null);
  const [reviews, setReviews] = useState<CandidateReview[]>([]);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [fieldIndex, setFieldIndex] = useState(0);
  const [evidence, setEvidence] = useState<any>(null);
  const [sidecarId, setSidecarId] = useState("");
  const scrollRef = useRef<ScrollBoxHandle>(null);
  const refreshSequence = useRef(0);
  const mounted = useRef(true);
  const {w} = usePanelSize({minWidth: 40, widthOffset: 6});
  const childPage = mode === "sharing" || mode === "pending";
  useScrollInput(scrollRef, interactive && !childPage && !["edit", "discuss"].includes(mode));
  const refresh = useCallback(() => {
    const seq = ++refreshSequence.current;
    return Promise.all([lessonList(client, project), lessonHarvestList(client, project)])
      .then(([nextLessons, nextProposals]: any[]) => {
        if (!mounted.current || seq !== refreshSequence.current) return;
        setLessons(nextLessons); setProposals(nextProposals?.proposals || []); setLoading(false);
      }).catch(error => {
        if (!mounted.current || seq !== refreshSequence.current) return;
        setStatus(String(error?.message || error)); setLoading(false);
      });
  }, [client, project]);
  const menuHelp=useLocalHelpCommand("lessons",onFooter,interactive&&!childPage&&!["edit","search","discuss"].includes(mode));
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = client.subscribeEvents?.(event => {
      if (event.project === project && ["lesson_harvest_proposed", "lesson_harvest_resolved", "lessons_harvested"].includes(event.event)) void refresh();
    });
    void refresh();
    return () => { mounted.current = false; refreshSequence.current++; unsubscribe?.(); };
  }, [client, project, refresh]);
  useEffect(() => {
    if(menuHelp.active || childPage)return;
    if (!onFooter) return;
    if (!cmdInput || mode !== "edit") {
      onFooter({hidden: true}); return () => onFooter(null);
    }
    onFooter({kind: "normal", cmdInput, suggestions: [], suggestionIdx: 0, cmdResult: "",
      statusText: t({en:"Editing ",zh:"正在编辑 "}) + t(FIELD_LABELS[EDIT_FIELDS[fieldIndex]!])});
    return () => onFooter(null);
  }, [mode, fieldIndex, cmdInput, cmdInput?.value, cmdInput?.cursor, onFooter,menuHelp.active]);
  const legacySearch = useCallback((text:string) => {
    const generation = ++searchGeneration.current;
    setSearching(true);setSearchResults(null);setStatus("");
    void lessonSearch(client, project, text)
      .then((r:any) => {
        if(generation!==searchGeneration.current)return;
        const items=Array.isArray(r)?r:r?.lessons;
        if(!Array.isArray(items))throw new Error("Invalid lesson list");
        setSearchResults(items);
      })
      .catch(()=>{if(generation===searchGeneration.current)setStatus(t({en:"Legacy search failed.",zh:"旧经验搜索失败。"}));})
      .finally(()=>{if(generation===searchGeneration.current)setSearching(false);});
  },[client,project,t]);
  useEffect(() => {
    if (initialQuery?.trim()) legacySearch(initialQuery.trim());
    return () => { searchGeneration.current++; };
  }, [initialQuery, legacySearch]);
  const openProposal = (value: any) => {
    setProposal(value); setReviews(proposalReviews(value)); setCandidateIndex(0);setActionIndex(0);setActionsFocused(false);
    setMode("confirm"); setStatus(""); scrollRef.current?.scrollTo(0);
  };
  const proposalRef = () => ({proposal_id: proposal.proposal_id,
    proposal_version: proposal.proposal_version, candidate_index: candidateIndex});
  const submit = (action: "accept" | "discard") => {
    if (busy || resolving.current || !proposal) return;
    resolving.current = true;
    setBusy(true); setStatus("");
    void lessonHarvestResolve(client, project, proposal.proposal_id, action, proposal.proposal_version,
      action === "accept" ? reviewsForSubmit(reviews) : undefined).then((value: any) => {
      setStatus(value.status === "accepted" ? t({en:"Saved ",zh:"已保存 "}) + value.count + t({en:" reviewed lesson(s).",zh:" 条已审阅经验。"}) : t({en:"Proposal discarded.",zh:"已放弃提案。"}));
      setMode("list"); setProposal(null); void refresh();
    }).catch(error => setStatus(String(error?.message || error) + t({en:" · Return to the list and reopen if the proposal changed.",zh:" · 如提案已变更，请返回列表重新打开。"})))
      .finally(() => { resolving.current = false; setBusy(false); });
  };
  const keepField = () => {
    if (!cmdInput) return false;
    try {
      const revised = reviseField(reviews[candidateIndex]!, EDIT_FIELDS[fieldIndex]!, cmdInput.value);
      setReviews(current => current.map((item, index) => index === candidateIndex ? revised : item));
      setStatus(""); return revised;
    } catch (error: any) { setStatus(error.message); return false; }
  };
  const pendingCount = experiencePending?.items.length ?? 0;
  const sharingItems: ShareableLesson[] = (lessons?.abstract || []).filter((item:ShareableLesson) =>
    item.sharing_scope === "project" || item.sharing_scope === "user_shared");
  const listActions=[
    ...(experiencePending ? [{
      id: 4, enabled: true, label: pendingCount
        ? {en: `Pending (${pendingCount})`, zh: `待处理 (${pendingCount})`}
        : {en: "Pending", zh: "待处理"},
    }] : []),
    {id:0,enabled:Boolean(proposals[0]),label:legacy
      ? {en:"Legacy proposals",zh:"旧提案"} : {en:"Proposals",zh:"候选提案"}},
    {id:1,enabled:true,label:legacy ? {en:"Search legacy",zh:"搜索旧经验"} : {en:"Search",zh:"搜索"}},
    {id:3,enabled:Boolean(lessons?.pending?.[sel]),label:{en:"Review legacy",zh:"审阅既有经验"}},
    ...(sharingItems.length && cmdInput && onFooter ? [{id:5,enabled:true,label:{en:"Legacy sharing",zh:"旧经验共享"}}] : []),
  ];
  const reviewActions=[
    {id:0,enabled:Boolean(cmdInput),label:{en:"Edit",zh:"编辑"}},
    {id:1,enabled:true,label:{en:"Sources",zh:"来源"}},
    {id:2,enabled:true,label:{en:"Discuss",zh:"讨论"}},
    {id:3,enabled:true,label:{en:"Save selected",zh:"保存所选"}},
    {id:4,enabled:true,label:{en:"Discard proposal",zh:"放弃提案"}},
  ];
  const menu=mode==="confirm"?reviewActions:listActions;
  const activeAction=reconcileSelection(menu,actionIndex);
  const selectAction = (id: number) => { setActionIndex(id); setActionsFocused(true); };
  const activate = (id: number) => {
    if (busy || resolving.current || !menu.some(item => item.id === id && item.enabled)) return;
    selectAction(id);
    if (mode === "list") {
      if (id === 0) openProposal(proposals[0]);
      else if (id === 1) {setMode("search");setQuery("");setSearchResults(null);setStatus("");}
      else if (id === 3) {
        const item = lessons?.pending?.[sel];
        if (!item) return;
        resolving.current = true; setBusy(true);
        void lessonVerify(client, project, item.id, item.content_version)
          .then(() => {setStatus(t({en:"Lesson reviewed.",zh:"已审阅经验。"}));void refresh();})
          .catch(error => setStatus(String(error?.message || error)))
          .finally(() => { resolving.current = false; setBusy(false); });
      } else if (id === 4) setMode("pending");
      else if (id === 5) setMode("sharing");
    } else if (mode === "confirm") {
      if (id === 0 && cmdInput) {setFieldIndex(0);cmdInput.setValue(reviews[candidateIndex]?.trigger || "");setMode("edit");setStatus("");}
      else if (id === 1) {
        resolving.current = true; setBusy(true); setStatus("");
        void lessonHarvestContext(client, project, proposalRef())
          .then(value => {setEvidence(value);setMode("evidence");scrollRef.current?.scrollTo(0);})
          .catch(error => setStatus(String(error?.message || error)))
          .finally(() => { resolving.current = false; setBusy(false); });
      } else if (id === 2) {setSidecarId(crypto.randomUUID());setMode("discuss");}
      else if (id === 3) submit("accept");
      else if (id === 4) submit("discard");
    }
  };
  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if (mode === "edit") {
      if (busy) return;
      if (key.escape) { cmdInput?.setValue(""); setMode("confirm"); return; }
      if (key.tab) {
        const revised = keepField();
        if (revised && cmdInput) {
          const next = (fieldIndex + (key.shift ? EDIT_FIELDS.length-1 : 1)) % EDIT_FIELDS.length;
          setFieldIndex(next); cmdInput.setValue(fieldValue(revised, EDIT_FIELDS[next]!));
        }
        return;
      }
      if (key.return && cmdInput) {
        if (keepField()) { cmdInput.setValue(""); setMode("confirm"); }
        return;
      }
      if (cmdInput) {
        if (key.backspace) applyTextOp({op: "delete_back"}, cmdInput);
        else if (key.delete) applyTextOp({op: "delete_forward"}, cmdInput);
        else if (key.leftArrow) applyTextOp({op: "move_cursor", delta: -1}, cmdInput);
        else if (key.rightArrow) applyTextOp({op: "move_cursor", delta: 1}, cmdInput);
        else if (input && !key.ctrl && !key.meta) applyTextOp({op: "insert", text: input}, cmdInput);
      }
      return;
    }
    if (mode === "evidence") { if (key.escape) setMode("confirm"); return; }
    if (mode === "confirm" || mode === "list") {
      if(busy)return;
      const command=standardKey(input,key);
      if(command==="back"){
        if(mode==="confirm"){setMode("list");setProposal(null);setActionsFocused(true);setActionIndex(0);void refresh();}
        else onDismiss();
        return;
      }
      if((command==="next"||command==="previous")){setActionsFocused(v=>!v);return;}
      if(!actionsFocused){
        if(command==="up"||command==="down"){
          const delta=command==="up"?-1:1;
          if(mode==="confirm")setCandidateIndex(v=>Math.max(0,Math.min(reviews.length-1,v+delta)));
          else setSel(v=>Math.max(0,Math.min((lessons?.pending?.length||1)-1,v+delta)));
          scrollRef.current?.scrollTo(0);
        }else if(isBindingAction("lesson.toggle",input,key)&&mode==="confirm"&&!key.paste)
          setReviews(current=>current.map((item,index)=>index===candidateIndex?{...item,action:item.action==="accept"?"discard":"accept"}:item));
        else if(command==="activate")setActionsFocused(true);
        return;
      }
      if(command==="left"||command==="right"){setActionIndex(v=>moveSelection(menu,v,command==="left"?-1:1)??v);return;}
      if(command==="activate" && activeAction !== undefined) activate(activeAction);
      return;
    }
    for (const action of resolveLessonsKey(mode as "list" | "search", input, key)) {
      if (action.type === "dismiss") onDismiss();
      else if (action.type === "move") setSel(value => Math.max(0, Math.min((lessons?.pending?.length || 1) - 1, value + action.delta)));
      else if (action.type === "searchMode") { setMode("search"); setQuery(""); setSearchResults(null); }
      else if (action.type === "verify") {
        const item = lessons?.pending?.[sel];
        if (item && !busy) {
          setBusy(true);
          void lessonVerify(client, project, item.id, item.content_version).then(() => { setStatus(t({en:"Lesson reviewed.",zh:"已审阅经验。"})); void refresh(); })
            .catch(error => setStatus(String(error?.message || error))).finally(() => setBusy(false));
        }
      } else if (action.type === "searchRun" && query.trim()) legacySearch(query.trim());
      else if (action.type === "searchBack" || action.type === "searchBackspace" || action.type === "searchInsert") {
        searchGeneration.current++;setSearching(false);setSearchResults(null);setStatus("");
        if(action.type==="searchBack"){setMode("list");setQuery("");}
        else if(action.type==="searchBackspace")setQuery(value=>value.slice(0,-1));
        else setQuery(value=>value+action.text);
      }
    }
  }, {isActive: interactive && mode !== "discuss" && !childPage, bindingContext: mode === "confirm" && !actionsFocused ? "lesson-review" : ""});

  if (mode === "sharing" && cmdInput && onFooter) return <LessonSharing client={client} project={project} items={sharingItems}
    width={w} input={cmdInput} onFooter={onFooter} onDismiss={()=>setMode("list")} onChanged={refresh} interactive={interactive}/>;
  if (mode === "pending") return <ExperiencePendingPanel pending={experiencePending} client={client} project={project} cols={w}
    interactive={interactive} onFooter={onFooter} onDismiss={()=>setMode("list")}/>;
  if (mode === "discuss" && proposal) return <BtwPanel client={client} project={project} processId="" cols={w}
    question={t({en:"Discuss this knowledge candidate: what do its sources actually support, what should change in its conditions, rule, validation or limitations?",zh:"讨论此知识候选：来源实际支持哪些内容？适用条件、规则、验证或限制应如何调整？"})}
    answer="" sidecarId={sidecarId} processes={{}} lessonProposal={{...proposalRef(), draft: {trigger: reviews[candidateIndex]!.trigger,
      rule: reviews[candidateIndex]!.rule, qualification: reviews[candidateIndex]!.qualification}}}
    onDismiss={() => setMode("confirm")} onApply={() => {}} />;
  const current = reviews[candidateIndex];
  const statusRow = status ? <Text color={colors.warning}>{status}</Text> : null;
  if (mode === "edit") return <PageFrame page={pages.lessons} width={w}>
    <Text bold>{t({en:"Edit candidate ",zh:"编辑候选 "})}{candidateIndex + 1} · {t(FIELD_LABELS[EDIT_FIELDS[fieldIndex]!])}</Text>
    <Text dimColor>{t({en:"Use the NormalBar below. Draft changes are saved only after you submit the proposal.",zh:"在下方输入框编辑草稿，提交提案后才保存。"})}</Text>
    {statusRow}
  </PageFrame>;
  if (mode === "confirm" && current) return <PageFrame page={pages.lessons} width={w}>
    <Text bold>{t({en:"Review knowledge proposal",zh:"审阅知识提案"})}</Text>
    <Box gap={1}>{reviews.map((item, index) => {

      return <SelectionText selected={index === candidateIndex} variant="block" key={index}  > {item.action === "accept" ? "+" : "−"} {index + 1} </SelectionText>;
    })}</Box>
    <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} minHeight={0}>
      <Text bold>{current.trigger}</Text><Text>{current.rule}</Text>
      {proposal?.candidates?.[candidateIndex]?.evidence?.workspace_excerpts?.length
        ? <Text dimColor>{t({en:"Evidence covers selected passages. Sources shows the captured text; other dependencies may need review.",zh:"证据仅覆盖选定片段，可通过来源操作查看；其他依赖可能仍需核查。"})}</Text> : null}
      {Object.entries(current.qualification).map(([name, value]) => <Box key={name} flexDirection="column" marginTop={1}>
        <Text bold>{name in FIELD_LABELS ? t(FIELD_LABELS[name as keyof typeof FIELD_LABELS]) : name}</Text><Text dimColor>{value}</Text>
      </Box>)}
    </ScrollBox>
    {busy ? <Text dimColor>{t({en:"Working…",zh:"正在处理…"})}</Text> : null}{statusRow}
    <PageActions items={reviewActions} selected={activeAction} focused={interactive&&actionsFocused}
      onSelect={interactive && !busy && !menuHelp.active ? selectAction : undefined} onActivate={activate}/>

  </PageFrame>;
  if (mode === "evidence") return <PageFrame page={pages.lessons} width={w}>
    <Text bold>{t({en:"Candidate sources · read-only excerpts",zh:"候选来源 · 只读摘录"})}</Text>
    <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} minHeight={0}>
      {(evidence?.evidence_binding?.selected_excerpts || []).map((item: any, index: number) => <Box key={"passage-" + index} marginTop={1} flexDirection="column">
        <Text bold>{t({en:"Captured passage · ",zh:"捕获片段 · "})}{item.path}:{item.start_line}–{item.end_line}</Text>
        <Text>{item.text}</Text>
        <Text dimColor>{t({en:"Snapshot from the change; does not verify the rest of the file or its dependencies.",zh:"摘录来自变更快照，不代表已核验文件其余部分或依赖。"})}</Text>
      </Box>)}
      {evidence?.evidence_binding?.excerpts_partial ? <Text dimColor>{t({en:"Additional captured passages omitted from this view.",zh:"此视图省略了其他已捕获片段。"})}</Text> : null}
      {(evidence?.sources || []).map((source: any, index: number) => <Box key={index} marginTop={1} flexDirection="column">
        <Text bold>{t({en:"Source ",zh:"来源 "})}{index + 1} · {source.signal_type} · {source.created_at}</Text>
        <Text>{source.excerpt}</Text>{source.truncated ? <Text dimColor>{t({en:"Excerpt truncated.",zh:"摘录已截断。"})}</Text> : null}
      </Box>)}
      {evidence?.sources_partial ? <Text dimColor>{t({en:"More sources exist beyond this bounded view.",zh:"此视图范围外还有其他来源。"})}</Text> : null}
    </ScrollBox>
  </PageFrame>;
  if (mode === "search") return <PageFrame page={pages.lessons} width={w}>
    <Text bold>{t({en:"Search legacy lessons · ",zh:"搜索旧经验 · "})}{project}</Text><Text>{t({en:"query: ",zh:"查询："})}{query || "_"}</Text>
    <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} minHeight={0}>
      {searching&&<Text dimColor>{t({en:"Loading…",zh:"正在读取…"})}</Text>}
      {!searching&&searchResults?.length===0&&<Text dimColor>{t({en:"No matching legacy lessons.",zh:"没有匹配的旧经验。"})}</Text>}
      {searchResults?.map((item: any, index: number) => <Text key={index}>{item.rule || item.trigger}</Text>)}
    </ScrollBox>{statusRow}
  </PageFrame>;
  if (loading && !experiencePending) return <Box padding={1}><Text dimColor>{t({en:"Loading lessons…",zh:"正在读取经验…"})}</Text></Box>;
  const selected = lessons?.pending?.[sel];
  return <PageFrame page={pages.lessons} width={w}>
    <Text bold>{t(legacy?{en:"Legacy lessons · ",zh:"旧经验 · "}:{en:"Lessons · ",zh:"经验 · "})}{project}</Text>
    {loading ? <Text dimColor>{t({en:"Loading legacy lessons…",zh:"正在读取旧经验…"})}</Text>
      : proposals.length>0 ? <Text color={colors.accent}>{proposals.length} {t({en:"legacy proposals awaiting review",zh:"项旧提案待审阅"})}</Text> : null}
    <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} minHeight={0}>
      {proposals.slice(0, 4).map(value => <Text key={value.proposal_id} dimColor>
        {value.created_at} · {value.candidates?.[0]?.trigger || t({en:"Knowledge candidate",zh:"知识候选"})}
      </Text>)}
      {lessons && <LessonsTab lessons={lessons} width={w - 2} />}
      {selected ? <Text>{selected.rule}</Text> : null}
    </ScrollBox>{statusRow}
    <PageActions items={listActions} selected={activeAction} focused={interactive&&actionsFocused}
      onSelect={interactive && !busy && !menuHelp.active ? selectAction : undefined}
      onActivate={interactive && !busy && !menuHelp.active ? activate : undefined}/>

  </PageFrame>;
}
