import React, { useEffect, useRef, useState } from "react";
import { ScrollBox, Text, type ScrollBoxHandle } from "@anthropic/ink";
import stripAnsi from "strip-ansi";
import type { ExperienceEvidenceEvent } from "../backend/experiencePending.js";
import { useFeedback } from "../hooks/useFeedback.js";
import { useListNavigation } from "../hooks/useListNavigation.js";
import { InputViewport, useManagedInput, useScrollInput } from "../input/runtime.js";
import { scrollViewport } from "../input/scrollViewport.js";
import { PageActions, type PageAction } from "../ui/PageActions.js";
import { PageFrame, useCopy } from "../ui/PageFrame.js";
import { moveSelection, pages, reconcileSelection, standardKey, type Copy } from "../ui/pageContract.js";
import { FeedbackMessage } from "./FeedbackMessage.js";
import { NavigableListRow } from "./NavigableListRow.js";
import { SelectionText } from "./Selection.js";

type Page = { text: string; next_offset: number; has_more: boolean };
type TurnPage = "previous" | "next" | "retry";
const sourceNames: Record<string, Copy> = {
  event: {en:"Event",zh:"事件"},
  detail: {en:"Details",zh:"详情"},
  request_base: {en:"Earlier request snapshot",zh:"前序请求快照"},
  file_content: {en:"File contents",zh:"文件内容"},
  tool_output: {en:"Tool output",zh:"工具输出"},
  document_text: {en:"Document contents",zh:"文档内容"},
};

/** Sequence/source is a value the sharing editor accepts. Other
 * views only need it to disambiguate otherwise identical records. */
export function evidenceLabel(events:ExperienceEvidenceEvent[],seq:number,index:number,t:(c:Copy)=>string,editable=false) {
  const event=events.find(e=>e.seq===seq);
  const source=event?.sources.find(s=>s.index===index);
  if(!event||!source)return t({en:"Source unavailable",zh:"来源已不可用"});
  const name=sourceNames[source.kind];
  const label=stripAnsi(event.label) + " · " + (name ? t(name) : stripAnsi(source.kind));
  const duplicate=events.some(e=>e.label===event.label &&
    e.sources.some(s=>s.kind===source.kind && (e.seq!==seq || s.index!==index)));
  return editable||duplicate ? label+" · "+seq+"/"+index : label;
}

export function ExperienceSourceView({events, read, onDismiss, interactive,editable=false}: {
  editable?:boolean;
  events: ExperienceEvidenceEvent[];
  read: (seq: number, index: number, offset: number) => Promise<Page>;
  onDismiss: () => void; interactive: boolean;
}) {
  const t = useCopy();
  const scroll = useRef<ScrollBoxHandle>(null);
  const sources = events.flatMap(event => event.sources.map(source => ({
    ...source, label: evidenceLabel(events,event.seq,source.index,t,editable), id: event.seq + "/" + source.index, enabled: true,
  })));
  const [selected, select] = useState("");
  const [reading, setReading] = useState<string>();
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets[offsets.length - 1]!;
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pageChoice, setPageChoice] = useState<TurnPage>("next");
  const row = reconcileSelection(sources, selected) || "";
  const current=sources.find(s=>s.id===reading);
  const move = useListNavigation(sources, row, select, scroll);
  const {message, show, clear} = useFeedback({kind:"page", id:"experience-source"});
  useScrollInput(scroll, interactive);
  useEffect(() => {
    if (!reading) return;
    let active = true;
    setPage(undefined);
    scroll.current?.scrollTo(0);
    const [seq, index] = reading.split("/").map(Number);
    void read(seq!, index!, offset).then(result => { if (active) setPage(result); }).catch(error => {
      if (active) {
        setFailed(true);
        show(error instanceof Error ? error.message : String(error), {tone:"error"});
      }
    });
    return () => { active = false; };
  }, [reading, offset, read, show, retry]);
  const actions: PageAction<TurnPage>[] = [];
  if (failed) actions.push({id:"retry", enabled:true, label:{en:"Retry",zh:"重试"}});
  if ((page || failed) && offsets.length > 1) actions.push({id:"previous", enabled:true, label:{en:"Previous excerpt",zh:"上一段"}});
  if (page?.has_more) actions.push({id:"next", enabled:true, label:{en:"Next excerpt",zh:"下一段"}});
  const selectedAction = reconcileSelection(actions, pageChoice);
  const open = (id: string) => {
    clear();
    setFailed(false);
    setPage(undefined);
    select(id);
    setReading(id);
  };
  const turn = (action: TurnPage) => {
    clear();
    setFailed(false);
    setPage(undefined);
    if (action === "retry") setRetry(n => n + 1);
    else if (action === "previous") setOffsets(offsets.slice(0,-1));
    else if (page?.has_more) setOffsets([...offsets, page.next_offset]);
    setPageChoice("next");
  };
  useManagedInput((input, key) => {
    const command = standardKey(input, key);
    if (command === "back") {
      if (!reading) onDismiss();
      else { setReading(undefined); setOffsets([0]); setPageChoice("next"); clear(); }
    } else if (command === "activate") {
      if (reading && selectedAction) turn(selectedAction);
      else if (!reading && row) open(row);
    } else if (reading && (command === "left" || command === "right")) {
      const next = moveSelection(actions, selectedAction ?? pageChoice, command === "left" ? -1 : 1);
      if (next) setPageChoice(next);
    } else if (command === "up" || command === "down") {
      const delta = command === "up" ? -1 : 1;
      if (reading) scrollViewport(scroll.current, delta);
      else move(delta);
    } else return false;
  }, {isActive: interactive});
  return <PageFrame page={pages.lessons}
    header={<Text bold>{t({en:"Experience sources",zh:"经验来源"})}{current ? " · " + current.label : ""}</Text>}
    footer={<>
      {reading && actions.length > 0 && <PageActions items={actions} selected={selectedAction} focused={interactive}
        onSelect={interactive ? setPageChoice : undefined} onActivate={interactive ? turn : undefined}/>}
      <FeedbackMessage feedback={message}/>
    </>}>
    <InputViewport.Provider value={scroll}>
    <ScrollBox key={reading ?? "list"} ref={scroll} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      {reading ? <Text>{page ? stripAnsi(page.text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "") :
        failed ? t({en:"Source unavailable.",zh:"暂时无法读取来源。"}) : t({en:"Reading source…",zh:"正在读取来源…"})}</Text> :
        sources.map(source => <NavigableListRow key={source.id} focused={interactive} selected={source.id === row}
          onSelect={interactive ? () => select(source.id) : undefined}
          onActivate={interactive ? () => open(source.id) : undefined}>
          <SelectionText wrap="truncate-end">{source.label}</SelectionText>
        </NavigableListRow>)}
    </ScrollBox>
    </InputViewport.Provider>
  </PageFrame>;
}
