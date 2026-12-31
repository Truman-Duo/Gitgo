import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box, ScrollBox, Text, useTerminalSize, type DOMElement, type ScrollBoxHandle } from "@anthropic/ink";
import stripAnsi from "strip-ansi";
import { NativeOperationError } from "../backend/client.js";
import type { BackendClient } from "../backend/client.js";
import { formatExperienceIndexHint } from "../backend/experiencePending.js";
import type {
  ExperiencePatch, ExperiencePendingAction, ExperiencePendingDetails, ExperiencePendingItem,
  ExperiencePendingOutcome, ExperienceShareAccess,
} from "../backend/experiencePending.js";
import type { ExperiencePending } from "../hooks/useExperiencePending.js";
import { useFeedback } from "../hooks/useFeedback.js";
import { useListNavigation } from "../hooks/useListNavigation.js";
import { useLocalHelpCommand } from "../hooks/useLocalHelpCommand.js";
import { InputLayer, InputViewport, useManagedInput, useScrollInput } from "../input/runtime.js";
import { scrollViewport } from "../input/scrollViewport.js";
import { PageActions, type PageAction } from "../ui/PageActions.js";
import { PageFrame, useCopy } from "../ui/PageFrame.js";
import { useOutcomeCaption, useOutcomeLabels } from "../ui/experienceUseCopy.js";
import { moveSelection, pages, reconcileSelection, standardKey, type Copy } from "../ui/pageContract.js";
import { FeedbackMessage } from "./FeedbackMessage.js";
import { InlineNotice } from "./InlineNotice.js";
import { NavigableListRow } from "./NavigableListRow.js";
import { SelectionText } from "./Selection.js";
import type { FooterConfig } from "./CommandBar.js";
import { ExperienceDraftEditor } from "./ExperienceDraftEditor.js";
import { ExperienceSourceView, evidenceLabel } from "./ExperienceSourceView.js";
import { DecisionCardFrame, DecisionOption } from "./DecisionSummary.js";

const transferLabels: Record<ExperiencePendingItem["kind"], Copy> = {
  run_to_instance: { en: "Awaiting project save", zh: "待存入项目" },
  instance_to_abstract: { en: "Awaiting sharing", zh: "待共享" },
  abstract_to_instance: { en: "Awaiting use review", zh: "待审核经验用法" },
};
const acceptLabels: Record<ExperiencePendingItem["kind"], Copy> = {
  run_to_instance: { en: "Save to project", zh: "存入项目" },
  instance_to_abstract: { en: "Confirm sharing", zh: "确认共享" },
  abstract_to_instance: { en: "Save project use", zh: "保存本项目用法" },
};
const reviewTitles: Record<ExperiencePendingItem["kind"], Copy> = {
  run_to_instance: { en: "Review project save", zh: "审阅待存入经验" },
  instance_to_abstract: { en: "Review sharing", zh: "审阅共享" },
  abstract_to_instance: { en: "Review project use", zh: "审阅本项目用法" },
};
const accessLabels: Record<ExperienceShareAccess, Copy> = {
  discover: { en: "Discover only", zh: "仅发现" },
  excerpt: { en: "Read excerpt", zh: "可读摘录" },
  original: { en: "Read selected originals", zh: "可读指定原件" },
};
const integrityLabels = {
  complete: { en: "Complete selection", zh: "选区完整" },
  excerpt: { en: "Contains excerpts", zh: "包含节选" },
  missing: { en: "Some sources are missing", zh: "部分来源缺失" },
};
type Choice = "back" | "retry" | "edit" | "sources" | ExperiencePendingAction;
type Subview = "edit" | "sources";
type ReviewChoice = PageAction<Choice> & { description: Copy };
const refreshAction = [{ id: "refresh", enabled: true, label: { en: "Refresh", zh: "刷新" } }];
const sourceDetails: Record<ExperiencePendingItem["kind"], Copy> = {
  run_to_instance: {en:"Read the selected events and their original records.",zh:"核对选中的事件和原始记录。"},
  instance_to_abstract: {en:"Check the original records behind this excerpt.",zh:"核对共享摘录所依据的原始记录。"},
  abstract_to_instance: {en:"Read the evidence retained for this use.",zh:"查看本次用法保留的依据。"},
};
const acceptDetails: Record<ExperiencePendingItem["kind"], Copy> = {
  run_to_instance: {en:"Keep the selected events in this project.",zh:"将选中的现场记录存入本项目。"},
  instance_to_abstract: {en:"Grant the listed projects the access shown above.",zh:"按照上方列出的范围向各项目开放访问。"},
  abstract_to_instance: {en:"Record this draft in the current project.",zh:"将当前草稿收录到本项目经验。"},
};

function reviewChoices(card: ExperiencePendingDetails, review: NonNullable<ExperiencePending["review"]>): ReviewChoice[] {
  const choices: ReviewChoice[] = [];
  if (review.source && card.events.some(event => event.sources.length)) {
    choices.push({id:"sources", enabled:true, label:{en:"View sources",zh:"查看来源"}, description:sourceDetails[card.kind]});
  }
  if (review.revise) {
    choices.push({id:"edit", enabled:true, label:{en:"Edit draft",zh:"修改草稿"}, description:review.btw
      ? {en:"Edit the draft directly or ask BTW to help.",zh:"直接编辑草稿，也可请 BTW 一起改。"}
      : {en:"Revise the draft before confirming.",zh:"修改草稿后再确认。"}});
  }
  // A read/resolve-only Host must not turn a repeated Enter into a decision.
  if (!choices.length) choices.push({id:"back", enabled:true, label:{en:"Back to list",zh:"返回列表"},
    description:{en:"Keep this candidate pending.",zh:"保留这条待办。"}});
  if (card.kind !== "instance_to_abstract" || (card.audience.length &&
      !card.selectedClaims?.some(c => c.review.status === "needs_review"))) {
    choices.push({id:"accept", enabled:true, label:acceptLabels[card.kind], description:acceptDetails[card.kind]});
  }
  choices.push({id:"discard", enabled:true, label:{en:"Discard candidate",zh:"丢弃候选"},
      description:{en:"Remove this candidate from pending review.",zh:"将这条候选从待办中移除。"}});
  return choices;
}

function safeText(text: string): string {
  return stripAnsi(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "").trim();
}

function unavailableCandidate(error: unknown): Copy | undefined {
  if (!(error instanceof NativeOperationError)) return;
  if (error.code === "EXPERIENCE_VERSION_CHANGED") {
    return { en: "This candidate changed. Open its current version.", zh: "候选已变更，请打开当前版本。" };
  }
  if (error.code === "EXPERIENCE_PENDING_NOT_FOUND" || error.code === "EXPERIENCE_SOURCE_UNAVAILABLE") {
    return { en: "The candidate or its source is no longer available.", zh: "候选或其来源已不可用。" };
  }
}

type Props = { client: BackendClient; project: string; cols: number; pending?: ExperiencePending | null;
  initialPendingId?: string;
  interactive: boolean; onDismiss: () => void; onFooter?: (config: FooterConfig | null) => void };
const ignoreFooter = () => {};
// Only an active draft needs to retain its editor (including unconfirmed form
// fields) when a sibling runtime tab is displayed. Never persist edits to disk.
export const ExperienceEditorActivity = React.createContext<((editing: boolean) => void) | null>(null);

export function ExperiencePendingPanel(props: Props) {
  return <InputLayer priority={100}><PendingEntries key={props.pending?.projectId} {...props}/></InputLayer>;
}

function PendingEntries({ pending, interactive, onDismiss, client, project, cols, initialPendingId, onFooter = ignoreFooter }: Props) {
  const t = useCopy();
  const { rows: terminalRows, columns } = useTerminalSize();
  const viewport = useRef<ScrollBoxHandle>(null);
  const selectedOption = useRef<DOMElement>(null);
  const active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const [subview, setSubview] = useState<Subview>();
  const reportEditor = React.useContext(ExperienceEditorActivity);
  const editing = subview === "edit";
  useLayoutEffect(() => {
    if (!editing || !reportEditor) return;
    reportEditor(true);
    return () => reportEditor(false);
  }, [editing, reportEditor]);
  const [rejectedVersion, setRejectedVersion] = useState<string>();
  useScrollInput(viewport, interactive && !subview);
  const [selectedId, setSelectedId] = useState("");
  const [openedRef, setOpenedRef] = useState<ExperiencePendingItem>();
  const [preview, setPreview] = useState<{ item: ExperiencePendingItem; details: ExperiencePendingDetails | "error" }>();
  const [retry, setRetry] = useState(0);
  const [choice, setChoice] = useState<Choice>();
  const actionCursor = useRef<Choice>(undefined);
  const choose = (next?: Choice) => {
    actionCursor.current = next;
    setChoice(next);
  };
  const [operation, setOperation] = useState<"decision" | "revision">();
  const busy = Boolean(operation);
  const resolving = useRef(false);
  const revision = useRef<{before: string; after: string} | undefined>(undefined);
  const items = pending?.items ?? [];
  const requested = useRef(initialPendingId);
  useEffect(() => {
    const item = requested.current && items.find(row => row.pending_id === requested.current);
    if (item) {
      requested.current = undefined;
      setSelectedId(item.pending_id);
      setOpenedRef(item);
    }
  }, [items]);
  const rows = items.map(item => ({ id: item.pending_id, enabled: true }));
  const selected = reconcileSelection(rows, selectedId) ?? "";
  // The Host can update the list before returning the in-flight decision receipt.
  const currentVersion = openedRef && items.some(item => item.pending_id === openedRef.pending_id &&
    (item.version === openedRef.version || (revision.current?.after === openedRef.version &&
      item.version === revision.current.before)));
  const opened = busy || currentVersion || editing ? openedRef : undefined;
  const details = preview?.item === opened ? preview?.details : undefined;
  const card = details && details !== "error" ? details : undefined;
  const review = pending?.review;
  const refresh = pending?.refresh;
  const readSource = useCallback((seq: number, index: number, offset: number) =>
    review!.source!(opened!, seq, index, offset), [review, opened]);
  const move = useListNavigation(rows, selected, setSelectedId, viewport);
  const help = useLocalHelpCommand("experience-pending", undefined, interactive && !busy && !subview);
  const { message, show, clear } = useFeedback({ kind: "page", id: "experience-pending" });

  const settle = useCallback((item: ExperiencePendingItem, status: ExperiencePendingOutcome) => {
    setOpenedRef(undefined);
    viewport.current?.scrollTo(0);
    if (status === "expired") {
      show(t({ en: "This candidate expired.", zh: "这条候选已过期。" }), { tone: "warning" });
    } else {
      show(t(status === "discarded" ? { en: "Candidate discarded.", zh: "已丢弃候选。" }
        : item.kind === "instance_to_abstract" ? { en: "Experience shared with the approved projects.", zh: "经验已共享给获准项目。" }
          : item.kind === "abstract_to_instance" ? { en: "Use saved to project.", zh: "用法已保存到项目。" }
            : { en: "Experience saved to project.", zh: "经验已存入项目。" }), { tone: "success" });
    }
    refresh?.();
  }, [refresh, show, t]);

  useEffect(() => {
    if (openedRef && !opened) { setOpenedRef(undefined); setSubview(undefined); }
    if (revision.current && items.some(item => item.version === revision.current?.after)) revision.current = undefined;
  }, [openedRef, opened, items]);

  useEffect(() => {
    if (!opened || !review) return;
    let current = true;
    void review.open(opened).then(reply => {
      if (!current) return;
      if (reply.status === "pending") setPreview({ item: opened, details: reply.details });
      else settle(opened, reply.status);
    }).catch(error => {
      if (!current) return;
      const changed = unavailableCandidate(error);
      if (changed) {
        setOpenedRef(undefined);
        refresh?.();
        show(t(changed), { tone: "warning" });
      } else {
        setPreview({ item: opened, details: "error" });
        show(t({ en: "Could not read the review details.", zh: "无法读取审阅内容。" }), { tone: "error" });
      }
    });
    return () => { current = false; };
  }, [opened, refresh, retry, review, settle, show, t]);

  const open = (id: string) => {
    const item = items.find(candidate => candidate.pending_id === id);
    if (!item) return;
    requested.current = undefined;
    clear();
    revision.current = undefined;
    setSelectedId(id);
    setPreview(undefined);
    setRejectedVersion(undefined);
    choose();
    setOpenedRef(item);
    viewport.current?.scrollTo(0);
  };

  const close = () => {
    clear();
    setOpenedRef(undefined);
    setSubview(undefined);
    viewport.current?.scrollTo(0);
  };

  const revise = async (patch: ExperiencePatch) => {
    if (!opened || !review?.revise || resolving.current) return;
    resolving.current = true;
    setOperation("revision");
    try {
      const next = await review.revise(opened, patch);
      if (!active.current) return;
      revision.current = {before: opened.version, after: next.version};
      setOpenedRef(next);
      setSubview(undefined);
      choose();
      show(t({en:"Draft saved to Pending.",zh:"修改已保存为待确认草稿。"}), {tone:"success"});
    } catch (error) {
      const changed = unavailableCandidate(error);
      if (!active.current || !changed) throw error;
      setRejectedVersion(opened.version);
    } finally {
      resolving.current = false;
      if (active.current) setOperation(undefined);
      refresh?.();
    }
  };

  const decide = async (action: ExperiencePendingAction) => {
    if (!opened || !review || !details || details === "error" || resolving.current) return;
    resolving.current = true;
    setOperation("decision");
    clear();
    try {
      const status = await review.resolve(opened, action);
      if (active.current) settle(opened, status);
      else refresh?.();
    } catch (error) {
      refresh?.();
      if (!active.current) return;
      const changed = unavailableCandidate(error);
      if (changed) {
        setOpenedRef(undefined);
        show(t(changed), { tone: "warning" });
      } else {
        show(t({ en: "Decision could not be confirmed. Check the current candidate before retrying.",
          zh: "处理结果未能确认，请核对当前候选后再重试。" }), { tone: "error" });
      }
    } finally {
      resolving.current = false;
      if (active.current) setOperation(undefined);
    }
  };

  const actions: ReviewChoice[] = card && review ? reviewChoices(card, review)
    : details === "error" ? [{id:"retry", enabled:true, label:{en:"Retry preview",zh:"重读预览"},
        description:{en:"Read the current candidate again.",zh:"重新读取当前候选。"}}] : [];
  const defaultAction = card?.kind === "instance_to_abstract" && !card.audience.length ? "edit" : "sources";
  const action = reconcileSelection(actions, choice ?? defaultAction);

  useLayoutEffect(() => {
    if (selectedOption.current && card && !subview && choice) viewport.current?.scrollIntoView(selectedOption.current);
  }, [choice, card, subview, columns, terminalRows]);

  const activate = (selectedAction: Choice | undefined) => {
    if (resolving.current) return;
    if (selectedAction === "back") close();
    else if (selectedAction === "retry") {
      clear();
      setPreview(undefined);
      choose();
      setRetry(n => n + 1);
    } else if (selectedAction === "edit" || selectedAction === "sources") {
      clear();
      choose(selectedAction);
      setSubview(selectedAction);
    } else if (selectedAction) void decide(selectedAction);
  };
  const moveAction = (delta: -1 | 1) => {
    const current = actionCursor.current ?? action;
    if (!current || resolving.current) return;
    const next = moveSelection(actions, current, delta);
    if (next === current && delta < 0) { scrollViewport(viewport.current, delta); return; }
    if (next) choose(next);
  };

  useManagedInput((input, key) => {
    if (help.handle(input, key)) return;
    const command = standardKey(input, key);
    if (command === "back") {
      if (resolving.current) return;
      if (opened) close();
      else onDismiss();
    } else if (command === "up" || command === "down") {
      const delta = command === "up" ? -1 : 1;
      if (card) moveAction(delta);
      else if (opened) scrollViewport(viewport.current, delta);
      else move(delta);
    } else if (opened && (command === "left" || command === "right" || command === "next" || command === "previous")) {
      moveAction(command === "left" || command === "previous" ? -1 : 1);
    } else if (command === "activate") {
      if (resolving.current) return;
      if (opened) activate(reconcileSelection(actions, actionCursor.current ?? defaultAction));
      else if (pending?.state === "error") refresh?.();
      else if (selected) open(selected);
    } else return false;
  }, { isActive: interactive && !subview });

  const closeSubview = () => {
    if (editing && (!currentVersion || rejectedVersion === opened?.version)) close();
    else setSubview(undefined);
  };
  if (opened && details && details !== "error" && subview) {
    if (subview === "edit" && pending && review?.revise) {
      const blocked = busy ? undefined : rejectedVersion === opened.version ? "stale"
        : pending.state !== "ready" ? "unavailable" : !currentVersion ? "stale" : undefined;
      return <ExperienceDraftEditor key={opened.pending_id + ":" + opened.version} client={client} project={project} cols={cols}
        projectId={pending.projectId} initial={details} interactive={interactive} busy={busy}
        blocked={blocked} onRetry={pending.refresh}
        prepareBtw={review.btw ? draft => review.btw!(opened, draft) : undefined}
        onFooter={onFooter} onDismiss={closeSubview} onSave={revise}/>;
    }
    if (subview === "sources" && review?.source) {
      return <ExperienceSourceView events={details.events} interactive={interactive}
        editable={details.kind==="instance_to_abstract" && !!pending?.review?.revise}
        onDismiss={closeSubview} read={readSource}/>;
    }
  }

  const selectable = interactive && !busy && !help.active && !subview;
  return <PageFrame page={pages.lessons}
    header={details ? undefined : <Text bold>{opened ? t(transferLabels[opened.kind]) : t({ en: "Pending experience", zh: "待处理经验" })}</Text>}
    footer={<>
      {busy && <InlineNotice notice={{ tone: "info", text: t({ en: "Recording decision…", zh: "正在提交处理决定…" }) }}/>}
      <FeedbackMessage feedback={message}/>
    </>}>
    <InputViewport.Provider value={viewport}>
    <ScrollBox key={opened?.version ?? "list"} ref={viewport} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      {opened && (card || details === "error") ? <DecisionCardFrame>
        <Text bold>{t(reviewTitles[opened.kind])}</Text>
        {card ? <>
        <Text dimColor>{t({en:"Pending draft",zh:"待审草稿"})}</Text>
        <Text>{safeText(card.kind === "abstract_to_instance" ? card.note : card.kind === "instance_to_abstract" ? card.title
          : card.reason || opened?.summary || "")}</Text>
        <ReviewDetails details={card}/>
        </> : <Text>{safeText(opened.summary)}</Text>}
        <Box flexDirection="column" marginTop={1}>
          {actions.map((item,index) => {
            return <DecisionOption key={item.id} index={index} label={t(item.label)}
              rowRef={item.id === action ? selectedOption : undefined} selected={selectable && item.id === action}
              disabled={busy} onSelect={selectable ? () => choose(item.id) : undefined}
              onActivate={selectable ? () => activate(item.id) : undefined}>
              <Text dimColor> {t(item.description)}</Text>
            </DecisionOption>;
          })}
        </Box>
      </DecisionCardFrame> : opened ? <>
        <Text>{safeText(opened.summary)}</Text>
        {review && <InlineNotice notice={{ tone: "info", text: t({ en: "Loading review…", zh: "正在读取审阅内容…" }) }}/>}
      </> : !pending || pending.state === "error" ? <>
        <InlineNotice notice={{ tone: "warning", text: t({ en: "Pending experience is unavailable.", zh: "暂时无法读取经验待办。" }) }}/>
        {pending?.state === "error" && <PageActions items={refreshAction} selected="refresh" focused={interactive}
          onSelect={selectable ? () => {} : undefined} onActivate={selectable ? refresh : undefined}/>}
      </> : pending.state === "loading" ?
        <InlineNotice notice={{ tone: "info", text: t({ en: "Reading pending experience…", zh: "正在读取经验待办…" }) }}/>
        : items.length ? items.map(item =>
          <NavigableListRow key={item.pending_id} selected={item.pending_id === selected} focused={interactive}
            onSelect={interactive && !help.active ? () => setSelectedId(item.pending_id) : undefined}
            onActivate={interactive && !help.active ? () => open(item.pending_id) : undefined}>
            <SelectionText wrap="truncate-end">{t(transferLabels[item.kind])} · {safeText(item.summary).split("\n", 1)[0]}</SelectionText>
          </NavigableListRow>)
          : <InlineNotice notice={{ tone: "info", text: t({ en: "No pending experience.", zh: "暂无待处理经验。" }) }}/>}
    </ScrollBox>
    </InputViewport.Provider>
  </PageFrame>;
}

function ReviewDetails({ details }: { details: ExperiencePendingDetails }) {
  const t = useCopy();
  if (details.kind === "run_to_instance") {
    const range = details.first === details.last ? String(details.first) : details.first + "–" + details.last;
    return <Box flexDirection="column">
      {details.nomination && <Text dimColor>{t(details.nomination.role === "child" ?
        {en:"Nominated by child Agent",zh:"子 Agent 提名"} : {en:"Nominated by main Agent",zh:"主 Agent 提名"})}
        {details.nomination.reason !== details.reason ? " · " + safeText(details.nomination.reason) : ""}</Text>}
      {details.nomination?.indexHints.map((hint, index) => <Text key={index} dimColor>
        {t({ en: "Suggested search hint", zh: "建议的检索线索" })} · {safeText(formatExperienceIndexHint(hint))}
      </Text>)}
      <Text dimColor>{details.first===details.last && details.events.length===1 ? safeText(details.events[0]!.label)
        :t({ en: "Events " + range, zh: "事件 " + range })} · {t(integrityLabels[details.integrity])}</Text>
      {details.first!==details.last && details.events.map(event => <Text key={event.seq}>{event.seq} {safeText(event.label)}</Text>)}
    </Box>;
  }
  if (details.kind === "abstract_to_instance") {
    const parents = new Map(details.parents.map((parent, index) => [
      parent.id, parent.title || t({en:"Shared material ",zh:"共享材料 "}) + (index + 1),
    ]));
    const sources = (ids: string[]) => ids.map(id => parents.get(id) ?? t({en:"Source unavailable",zh:"来源已不可用"})).map(safeText).join(", ");
    return <Box flexDirection="column">
      <Text dimColor>{t(useOutcomeCaption)} · {t(useOutcomeLabels[details.outcome])}</Text>
      <Text dimColor>{safeText(details.question)}</Text>
      {details.indexHints?.map((hint,index) => <Text key={index} dimColor>
        {t({en:"Suggested search hint",zh:"建议的检索线索"})} · {safeText(formatExperienceIndexHint(hint))}
      </Text>)}
      {details.parents.filter(parent => parent.available === false).map(parent =>
        <Text key={parent.id} dimColor>{safeText(parents.get(parent.id) ?? "")} · {t({en:"Source unavailable",zh:"来源已不可用"})}</Text>)}
      {details.claims.map(claim => <Box key={claim.id} flexDirection="column">
        <Text>{safeText(claim.text)}</Text>
        {claim.inspiration.length > 0 && <Text dimColor>{t({en:"Inspired by",zh:"启发来源"})} · {sources(claim.inspiration)}</Text>}
        {claim.evidence.length > 0 && <Text dimColor>{t({en:"Evidence",zh:"依赖证据"})} · {sources(claim.evidence)}</Text>}
        {claim.observation && <Text dimColor>{t({en:"Observed in this run",zh:"本轮实测"})}
          {" · " + evidenceLabel(details.events,claim.observation.seq,claim.observation.source,t) + " · " + safeText(claim.observation.conditions)}</Text>}
      </Box>)}
    </Box>;
  }
  return <Box flexDirection="column">
    {details.nomination && <Text dimColor>{t({en:"Original reason",zh:"原提名理由"})} · {safeText(details.nomination.reason)}</Text>}
    <Text bold>{t({ en: "Sharing recipients", zh: "共享对象" })}</Text>
    {!details.audience.length && <Text dimColor>{t({en:"Private draft. Edit to choose recipients.",zh:"仅本项目可见。编辑后可选择共享对象。"})}</Text>}
    {details.audience.map(recipient =>
      <Text key={recipient.project}>{safeText(recipient.project)} · {t(accessLabels[recipient.access])}</Text>)}
    {details.excerpt && <><Text bold>{t({ en: "Shared excerpt", zh: "共享摘录" })}</Text><Text>{safeText(details.excerpt)}</Text></>}
    {details.originals.length > 0 && <Text>{t({ en: "Selected originals", zh: "指定原件" })} · {details.originals.map(([seq, source]) => seq + "/" + source).join(", ")}</Text>}
    {details.claims.length > 0 && <Text>{t({ en: "Selected claims", zh: "入选主张" })} · {safeText(details.claims.join(", "))}</Text>}
    {details.selectedClaims?.map(c => <Text key={c.id}>{safeText(c.id)} · {c.review.status === "needs_review"
      ? t({en:"Needs review",zh:"待复核"}) : safeText(c.text ?? "")}</Text>)}
    {!!details.evidence?.length && <Text dimColor>{t({en:"Excerpt evidence · no original access granted",zh:"摘录依据 · 此项不授予原件权限"})} · {details.evidence.map(pair => pair.join("/")).join(", ")}</Text>}
    {details.keywords.length > 0 && <Text>{t({ en: "Search terms", zh: "检索词" })} · {safeText(details.keywords.join(", "))}</Text>}
    {details.indexHints.length > 0 && <Text bold>{t({ en: "Shared search hints", zh: "共享检索线索" })}</Text>}
    {details.indexHints.map((hint, index) => <Text key={index}>{safeText(formatExperienceIndexHint(hint))}</Text>)}
  </Box>;
}
