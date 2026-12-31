import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {PageActions} from "../ui/PageActions.js";
import {ContentViewport} from "../ui/ContentViewport.js";
import {pages} from "../ui/pageContract.js";
import {useOutcomeCaption, useOutcomeLabels} from "../ui/experienceUseCopy.js";

import {MessageRow} from "./MessageRow.js";
import {StreamingMessage} from "./StreamingMessage.js";
import {FormulaFeedback} from "./MarkdownReader.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, ScrollBox, Text, measureElement, type DOMElement, type ScrollBoxHandle } from "@anthropic/ink";
import { useManagedInput as useInput } from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import type { ExperienceBtwScope, ExperiencePatch, ExperienceWorkingDraft } from "../backend/experiencePending.js";
import stripAnsi from "strip-ansi";
import {
  btwAsk, cancelBtw, saveBtwNote, adoptBtw, type LessonProposalRef,
} from "../backend/tools.js";
import { initStreamState, reduceStreamEvent, type StreamState } from "../daemon/streamReducer.js";
import type { StreamEvent } from "../daemon/streamEvents.js";
import {scrollViewport} from "../input/scrollViewport.js";
import {isBindingAction} from "../input/router.js";
import { useTextInput } from "../hooks/useTextInput.js";
import { colors } from "../theme/index.js";
import { TextInput } from "./TextInput.js";
import { CommandInputFrame } from "./CommandBar.js";
import {hasLiveTask, processNames} from "../daemon/agentLabels.js";
import {InlineChoiceStrip} from "./InlineChoiceStrip.js";
import { SelectionText } from "./Selection.js";
import type { ProcessInfo } from "../hooks/useLoopData.js";

type Props = {
  client: BackendClient; project: string; processId: string;
  cols?: number; maxBodyRows?:number; onBrowseParent?: (delta:number)=>number;
  parentBrowseRevision?:number;
  question: string; answer: string; reasoning?: string; sidecarId: string;
  processes: Record<string, ProcessInfo>;
  verbose?: boolean;
  lessonProposal?: LessonProposalRef;
  experienceReview?: { scope?: ExperienceBtwScope; workingDraft: ExperienceWorkingDraft; error?: string;
    onDraft: (patch: ExperiencePatch) => void };
  onDismiss: () => void; onApply: (text: string) => void;
};


export function buildBtwSources(
  processes: Record<string, ProcessInfo>, currentProcessId = "",
): ProcessInfo[] {
  const all = Object.values(processes).filter((item) => !item.archived);
  const roots = all.filter((item) => !item.parent_id)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const latest=new Map<string,ProcessInfo>();
  for(const item of all.filter(item=>!!item.parent_id).sort((a,b)=>String(a.created_at).localeCompare(String(b.created_at))))
    latest.set(item.session_id || item.process_id,item);
  const workers=[...latest.values()];
  const current=all.find(item=>item.process_id===currentProcessId);
  if(current?.parent_id && !workers.some(item=>item.process_id===currentProcessId)){
    const index=workers.findIndex(item=>item.session_id && item.session_id===current.session_id);
    if(index>=0)workers[index]=current;
  }
  const chosenRoots = [
    ...roots.filter((item) => item.process_id === currentProcessId),
    ...roots.slice(0, 1),
  ];
  return [
    ...new Map([...chosenRoots, ...workers].map((item) => [item.process_id, item])).values(),
  ];
}

function adoptionTarget(process: ProcessInfo) {
  return {id:process.process_id, task:process.active_task_id || process.process_id,
    revision:process.task_contract_revision ?? 0};
}

export function BtwPanel(props: Props) {
  const t=useCopy();
  const review = props.experienceReview;
  const scope = review?.scope;
  const workingDraft = review?.workingDraft;
  const canAsk = !review || Boolean(scope);
  const width=Math.max(12,(props.cols || process.stdout.columns || 80)-6);
  const body=useRef<ScrollBoxHandle>(null), content=useRef<DOMElement>(null);
  const [bodyRows,setBodyRows]=useState(2);
  const [confirm,setConfirm]=useState<ReturnType<typeof adoptionTarget>>();
  const maximum=Math.max(2,props.maxBodyRows??10);
  const [selection, setSelection] = useState(0);
  const [focus, setFocus] = useState<"body" | "input" | "choices" | "parent">(review ? "input" : "body");
  const [scopeExpanded, setScopeExpanded] = useState(false);
  const parentRevision=useRef(props.parentBrowseRevision);
  useEffect(()=>{if(parentRevision.current!==props.parentBrowseRevision){
    parentRevision.current=props.parentBrowseRevision;setFocus('parent');
  }},[props.parentBrowseRevision]);
  const [experienceDraft, setExperienceDraft] = useState<ExperiencePatch>();
  const choices = review ? [
    t({en:"Return to editor",zh:"返回编辑"}),
    ...(experienceDraft ? [t({en:"Use suggestion",zh:"采用建议"})] : [])] :
    props.lessonProposal ? [t({en:"Return to review",zh:"返回审阅"})] : [
    t({en:"Close",zh:"关闭"}),t({en:"Keep note",zh:"保留笔记"}),t({en:"Apply at boundary",zh:"边界追加"}),t({en:"Interrupt & apply",zh:"中断并追加"})];

  const [latestQuestion,setLatestQuestion]=useState(props.question);
  const draft = useTextInput("");
  const [answer, setAnswer] = useState(props.answer);
  const [reasoning, setReasoning] = useState(props.reasoning || "");
  const [sidecarId, setSidecarId] = useState(props.sidecarId);
  const [discussionRef, setDiscussionRef] = useState("");
  const [history, setHistory] = useState<Array<{ role: "user" | "assistant"; content: string }>>([]);
  const historyRef = useRef(history);
  const [stream, setStream] = useState<StreamState>(() => initStreamState());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [turnStartedAt,setTurnStartedAt]=useState(()=>new Date().toISOString());
  const [processExpanded,setProcessExpanded]=useState(false);
  const feedback=useFeedback({kind:"page",id:JSON.stringify(["btw",props.project,props.processId,props.sidecarId])});
  const initialStarted = useRef(false),alive=useRef(true),requestBusy=useRef(false),mutation=useRef(false);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const sources = useMemo(
    () => buildBtwSources(props.processes, props.processId),
    [props.processes, props.processId],
  );
  const selectedSources=useMemo(()=>[...new Set([props.processId,...sources.map(s=>s.process_id)].filter(Boolean))],[sources,props.processId]);
  // The discussion belongs to the tasks in the original request. Never retarget
  // a pending confirmation when processes finish or their display order changes.
  const [askedTasks,setAskedTasks]=useState<Map<string,string>>(new Map());
  const targets=sources.filter(p=>hasLiveTask(p) && askedTasks.get(p.process_id)===adoptionTarget(p).task);
  const targetNames=processNames(props.processes,t);
  const targetIndex=targets.findIndex(p=>p.process_id===(confirm?.id??props.processId));
  const currentTarget=targets[confirm ? targetIndex : Math.max(0,targetIndex)];
  const canAdopt=Boolean(discussionRef&&sidecarId&&targets.length&&!error);
  const available=review||props.lessonProposal||canAdopt ? choices : choices.slice(0,2);
  const selectedChoice=selection<available.length ? selection : 0;

  useEffect(() => { historyRef.current = history; }, [history]);

  const ask = useCallback((question: string) => {
    const clean = question.trim();
    if (!clean || !canAsk || busy || requestBusy.current) return;
    requestBusy.current=true;
    feedback.clear();
    const prior = historyRef.current;
    setBusy(true);setBodyRows(2);setFocus("body");
    setTurnStartedAt(new Date().toISOString());setProcessExpanded(false);
    setLatestQuestion(clean);
    body.current?.scrollTo(0);
    setError("");setDiscussionRef("");setSelection(0);setConfirm(undefined);
    setAskedTasks(new Map(sources.map(p=>[p.process_id,adoptionTarget(p).task])));
    if (scope) setExperienceDraft(undefined);
    setAnswer("");
    setReasoning("");
    setStream(initStreamState());
    void btwAsk(
      props.client, props.project, clean, sidecarId, prior, selectedSources,
      (raw) => {if(alive.current)setStream((current) => reduceStreamEvent(current, raw as StreamEvent));},
      props.lessonProposal,
      scope && workingDraft ? {project_id: scope.project_id, pending_id: scope.pending_id, version: scope.version,
        context_id: scope.context_id, approved: true, working_draft:workingDraft} : undefined,
    ).then((value: any) => {
      if(!alive.current)return;
      if (value?.pending_decision && value?.decision_process_id) {
        // The canonical process/question queue renders the existing card.
        // Closing this side discussion neither answers nor grants permission.
        props.onDismiss();
        return;
      }
      const next = String(value?.answer || "");
      setAnswer(next);
      if (scope) setExperienceDraft(value?.experience_draft || undefined);
      setReasoning(String(value?.reasoning_content || ""));
      setSidecarId(String(value?.sidecar_id || sidecarId));
      setDiscussionRef(String(value?.discussion_ref || ""));
      setHistory((old) => [
        ...old,
        { role: "user", content: clean },
        { role: "assistant", content: next },
      ]);
    }).catch((caught: any) => {
      if(!alive.current)return;
      setError(caught instanceof Error ? caught.message : String(caught));
    }).finally(() => {requestBusy.current=false;if(alive.current)setBusy(false);});
  }, [busy, canAsk, props.client, props.project, props.lessonProposal, scope, selectedSources, sidecarId,
    workingDraft, feedback.clear, sources]);

  useEffect(() => {
    if (initialStarted.current) return;
    initialStarted.current = true;
    ask(props.question);
  }, [ask, props.question]);

  const finishChoice = (selected = selectedChoice, target=currentTarget) => {
    if(mutation.current || busy || !choices[selected])return;
    if (props.experienceReview) {
      if (selected === 1 && experienceDraft) props.experienceReview.onDraft(experienceDraft);
      else props.onDismiss();
      return;
    }
    const visibleAnswer = answer || stream.text;
    const applyText = `BTW discussion:\nQuestion: ${latestQuestion}\nConclusion: ${visibleAnswer}`;
    if(selected===2||selected===3){
      if(!canAdopt||!target||(confirm && (confirm.id!==target.process_id ||
          confirm.revision!==adoptionTarget(target).revision || confirm.task!==adoptionTarget(target).task))){
        setConfirm(undefined);
        feedback.show(t({en:"Target changed. Check the task before applying.",zh:"目标任务已变化，请重新核对后再追加。"}),{tone:"error"});
        return;
      }
      if(!confirm){setSelection(selected);setConfirm(adoptionTarget(target));return;}
    }
    mutation.current=true;setBusy(true);
    void (async () => {
      if (props.lessonProposal) {
        props.onDismiss(); return;
      } else if (selected === 1) {
        await saveBtwNote(props.client, props.project, sidecarId, applyText);
      } else if (confirm && (selected===2 || selected===3)) {
        await adoptBtw(props.client, props.project, confirm.id, confirm.task, confirm.revision,
          sidecarId, discussionRef, selected===2 ? "boundary" : "interrupt");
      }
      if(alive.current)props.onDismiss();
    })().catch((caught: any) => {
      mutation.current=false;if(!alive.current)return;
      feedback.show(caught instanceof Error ? caught.message : String(caught),{tone:"error"});
      setBusy(false);
    });
  };

  const scrollDiscussion=(delta:number)=>{
    scrollViewport(body.current,delta);
  };
  const firstReviewPrompt = Boolean(review && !latestQuestion);
  const inspectScope = firstReviewPrompt && Boolean(scope);

  const menuHelp=useLocalHelpCommand("btw",undefined,focus!=="input"&&!confirm);
  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if(confirm){
      if(busy)return;
      if(key.escape)setConfirm(undefined);
      else if(key.leftArrow||key.rightArrow){
        const next=targets[targetIndex+(key.leftArrow?-1:1)];
        if(next)setConfirm(adoptionTarget(next));
      } else if(key.return)finishChoice(selection);
      return;
    }
    if (key.escape) {
      if (busy && sidecarId) void cancelBtw(props.client, props.project, sidecarId).catch(() => undefined);
      props.onDismiss();
      return;
    }
    if (key.tab || isBindingAction("btw.previousRegion", input, key)) {
      setFocus(value => {
        const regions:typeof focus[]=firstReviewPrompt ? ["body","input"]
          : props.lessonProposal||review ? ["body","input","choices"]
            : ["body","input","choices",...(props.onBrowseParent?["parent" as const]:[])];
        return regions[(regions.indexOf(value)+(key.tab?1:-1)+regions.length)%regions.length]!;
      });
      return;
    }
    if (focus === "parent") {
      if(key.upArrow||key.pageUp||key.wheelUp)props.onBrowseParent?.(key.upArrow?-1:-10);
      else if(key.downArrow||key.pageDown||key.wheelDown)props.onBrowseParent?.(key.downArrow?1:10);
      else if(input&&!key.ctrl&&!key.meta&&!key.return){setFocus('input');draft.insertText(input);}
      return;
    }
    if(key.pageUp||key.pageDown||key.wheelUp||key.wheelDown){
      scrollDiscussion((key.pageUp||key.wheelUp?-1:1)*(key.pageUp||key.pageDown?10:3));return;
    }
    if(focus!=="choices"&&(key.upArrow||key.downArrow)){
      scrollDiscussion(key.upArrow?-1:1);return;
    }
    if(focus === "body"){
      if(key.return){if(inspectScope)setScopeExpanded(value=>!value);else setFocus("input");return;}
      if(input&&!key.ctrl&&!key.meta){setFocus("input");draft.insertText(input);}
      return;
    }
    if (focus === "choices") {
      if (key.leftArrow) {
        setSelection((value) => (value + available.length - 1) % available.length);
      } else if (key.rightArrow) {
        setSelection((value) => (value + 1) % available.length);
      } else if (key.upArrow) {
        setFocus("input");
      } else if (key.return && !busy) {
        finishChoice();
      }
      return;
    }

    if (key.leftArrow) { draft.moveCursor(-1); return; }
    if (key.rightArrow) { draft.moveCursor(1); return; }
    if (key.home) { draft.moveToStart(); return; }
    if (key.end) { draft.moveToEnd(); return; }
    if (key.backspace) { draft.deleteBack(); return; }
    if (key.delete) { draft.deleteForward(); return; }
    if (key.return) {
      if (draft.value.trim() && canAsk && !busy) {
        const question = draft.value.trim();
        draft.setValue("");
        ask(question);
      } else if (!draft.value.trim() && !firstReviewPrompt) {
        setFocus("choices");
      }
      return;
    }
    if (!key.ctrl && !key.meta && input){setFocus("input");draft.insertText(input);}
  }, {bindingContext: "btw",clipboard:!confirm&&(focus==="input"||focus==="body"),inputTarget:confirm?"confirmation":focus});

  const asking=busy && requestBusy.current;
  const visibleAnswer = scope && !asking && answer ? (experienceDraft ?
    experienceDraftText(experienceDraft, t)
    : t({en:"BTW did not return a usable change.",zh:"BTW 未返回可采用的改动。"}))
    : asking ? stream.text : answer || stream.text;
  const visibleReasoning = stream.reasoning || reasoning;

  useEffect(()=>{
    const timer=setTimeout(()=>{
      if(content.current)setBodyRows(Math.max(2,Math.min(maximum,measureElement(content.current).height)));
    },0);
    return()=>clearTimeout(timer);
  },[visibleAnswer,visibleReasoning,props.cols,maximum,stream.tools.length,error,processExpanded,
    scope,scopeExpanded,review?.error]);

  const typing = focus === "input" || focus === "body";
  const focusInput = () => setFocus("input");
  const prompt = <TextInput value={draft.value} cursorOffset={draft.cursor}
    placeholder={busy ? t({en:"Working…",zh:"正在处理…"}) : firstReviewPrompt
      ? t({en:"Tell BTW what to change",zh:"输入给 BTW 的修改要求"})
      : t({en:"Follow-up",zh:"继续提问"})}
    focus={typing} showCursor={typing} maxWidth={firstReviewPrompt ? width - 4 : width}/>;

  return (
    <Box flexDirection='column' minHeight={0} flexGrow={1} clickMode="text" onClick={()=>{if(focus==='parent')setFocus('body');}}><PageFrame page={pages.discussion}>
      <Text bold color={colors.accent}>{t({en:"BTW",zh:"BTW"})}</Text>
      {confirm && <Text color={colors.warning}>{t({en:"Confirm target",zh:"确认目标"})} · {choices[selection]}</Text>}
      <FormulaFeedback.Provider value={feedback.show}>
      <ContentViewport scrollRef={body}><ScrollBox ref={body} flexDirection="column" height={bodyRows} flexGrow={0} flexShrink={1} minHeight={1}>
      <Box ref={content} flexDirection="column" flexShrink={0} width={width}>
      {review && !scope && <Text dimColor={!review.error} color={review.error ? colors.danger : undefined}>
        {review.error || t({en:"Reading the current draft…",zh:"正在读取当前草稿…"})}
      </Text>}
      {scope && !latestQuestion ? <>
        <Text dimColor>{t({en:"Sending your review comment includes this draft and evidence for",zh:"提交修改意见会一并将以下草稿及证据发送到"})} {scope.service} · {scope.model}</Text>
        {inspectScope && <Box onClick={()=>{setFocus("body");setScopeExpanded(value=>!value);}} clickMode="action">
          <SelectionText selected={focus==="body"} variant="block">
            {scopeExpanded ? t({en:"Hide send preview",zh:"收起发送内容"}) : t({en:"View what will be sent",zh:"查看发送内容"})}
          </SelectionText>
        </Box>}
        {scopeExpanded && <>
          <Text>{experienceDraftText(scope.context.draft,t)}</Text>
          {scope.context.provenance?.question && <Text dimColor>{reviewText(scope.context.provenance.question)}</Text>}
          {scope.context.provenance?.claims?.map((claim, index)=><Text key={index} dimColor>
            {reviewText(claim.kind)} · {reviewText(claim.text)}
            {claim.observation && " · " + reviewText(claim.observation.conditions)}
          </Text>)}
        {scope.context.provenance?.nomination?.reason &&
          scope.context.provenance.nomination.reason !== scope.context.draft.reason ?
          <Text dimColor>{t({en:"Original reason",zh:"原提名理由"})} · {reviewText(scope.context.provenance.nomination.reason)}</Text> : null}
        {scope.context.evidence.map((source, index) => <Text key={index} dimColor>
          {source.tool ? reviewText(source.tool)+" · " : ""}{reviewText(source.excerpt)}
        </Text>)}
        </>}
      </> : null}
      {latestQuestion ? <MessageRow msg={{role:"user",content:latestQuestion,timestamp:turnStartedAt}} contentWidth={width}/> : null}
       {asking ? <StreamingMessage key={`live:${turnStartedAt}`} streaming={{...stream,text:scope ? "" : stream.text,
         timestamp:turnStartedAt,provider_usage:stream.providerUsage}} contentWidth={width} verbose={props.verbose} client={props.client} project={props.project}/>
        : visibleAnswer || error ? <MessageRow key={`saved:${turnStartedAt}`} msg={{role:"assistant",content:error || visibleAnswer,
          timestamp:turnStartedAt,status:error ? "failed" : "completed",reasoning:visibleReasoning,activity:stream.activity,
          tools:stream.tools,notices:stream.notices,provider_usage:stream.providerUsage}}
          contentWidth={width} verbose={props.verbose} expanded={processExpanded} onExpandedChange={setProcessExpanded}/>
         : !review || latestQuestion ? <Text dimColor>{t({en:"No answer",zh:"尚无回答"})}</Text> : null}

      </Box></ScrollBox></ContentViewport>
      </FormulaFeedback.Provider>
      <FeedbackMessage formula feedback={feedback.message}/>
        {confirm ? currentTarget && adoptionTarget(currentTarget).revision===confirm.revision
          ? <InlineChoiceStrip items={targets.map(p=>({id:p.process_id,label:targetNames.get(p.process_id)!}))}
              width={width} selected={targetIndex} interactive={!busy}
              onSelect={index=>setConfirm(adoptionTarget(targets[index]!))}
              onActivate={index=>finishChoice(selection,targets[index])}/>
          : <Text color={colors.warning}>{t({en:"Target changed. Press Esc to go back.",zh:"目标任务已变化，按 Esc 返回。"})}</Text>
         : firstReviewPrompt
         ? <CommandInputFrame borderColor={colors.input.normal.border} prompt={colors.input.normal.prompt} onFocus={focusInput}>{prompt}</CommandInputFrame>
         : <Box flexShrink={0} flexDirection="row" clickMode="text" onClick={focusInput}>
           <Text color={focus === "input" ? colors.accent : undefined}>{colors.input.normal.glyph}</Text>{prompt}
          </Box>}
        {!firstReviewPrompt && !confirm && <PageActions items={available.map((choice, id) => ({id, enabled: !busy, label:{en:choice, zh:choice}}))}
        selected={selectedChoice} focused={focus === "choices"}
         onActivate={id=>finishChoice(id)}
         onSelect={busy || menuHelp.active ? undefined : id => {setSelection(id); setFocus("choices");}}/>}

    </PageFrame></Box>
  );
}

function reviewText(text: string): string {
  return stripAnsi(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function experienceDraftText(patch: ExperiencePatch, t: ReturnType<typeof useCopy>): string {
  return [
    patch.reason,
    patch.first_seq === undefined ? undefined : t({en:"First event",zh:"起始事件"}) + " " + patch.first_seq,
    patch.last_seq === undefined ? undefined : t({en:"Last event",zh:"结束事件"}) + " " + patch.last_seq,
    patch.title,
    patch.excerpt,
    patch.keywords?.join(", "),
    patch.note,
    patch.outcome === undefined ? undefined : t(useOutcomeCaption) + " · " + t(useOutcomeLabels[patch.outcome]),
  ].filter((value): value is string => value !== undefined).map(reviewText).join("\n");
}
