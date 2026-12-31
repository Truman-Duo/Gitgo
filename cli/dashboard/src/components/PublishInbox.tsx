import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Text, type DOMElement} from "@anthropic/ink";
import {randomUUID} from "node:crypto";
import type {BackendClient} from "../backend/client.js";
import {publishCommand} from "../backend/publish.js";
import {useContentViewport, useManagedInput} from "../input/runtime.js";
import {copy, type Copy} from "../ui/pageContract.js";
import {matchChord} from "../input/bindings.js";
import {DecisionCardFrame, DecisionOption} from "./DecisionSummary.js";
import {FooterDrawer} from "./FooterDrawer.js";

type Notice = {
  watch_id: string;
  expected_revision: number;
  binding: string;
  title: string;
  repository: string;
  number: number;
  head: string;
  review: string;
  deferred: boolean;
  eligible: boolean;
  pending: boolean;
  last_seen: string;
  disconnected: string;
};
const clean = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
const identity = (row: Notice) => ({watch_id: row.watch_id, expected_revision: row.expected_revision});
async function read(client: BackendClient, project: string) {
  const result = (await client.callTool("publish.inbox", {project})) as {watches?: Notice[]};
  if (!Array.isArray(result?.watches)) throw Error("PUBLISH_RESPONSE_MISMATCH");
  return result.watches;
}

/** Poll only opted-in discussions, serially. A read/render never starts a model.
 * Each background cycle may refresh at most one resource. The host rechecks
 * version, scope, operator-selected quota and the unique durable review claim. */
export async function observeOne(client: BackendClient, project: string, rows: Notice[], current: () => boolean) {
  const due = rows
    .filter(r => !r.pending && (r.eligible || Date.now() - Date.parse(r.last_seen) > 120000))
    .sort((a, b) => a.last_seen.localeCompare(b.last_seen))[0];
  if (!due || !current()) return rows;
  await publishCommand(client, project, "watch", {action: "refresh", ...identity(due)}, randomUUID());
  if (!current()) return [];
  const observed = await read(client, project);
  const next = observed.find(r => r.watch_id === due.watch_id);
  if (next?.eligible && !next.pending && !next.disconnected && current()) {
    await client.callTool("runtime.btw", {project, publish_review: {...identity(next), automatic: true}}, 140);
    return current() ? read(client, project) : [];
  }
  return observed;
}

// Reuse the decision controls without inventing a task or process for an inbox receipt.
function ReviewCard({notice, labels, index, select, choose, error}: {
  notice: Notice; labels: string[]; index: number; error: string;
  select: (index: number) => void; choose: (index: number) => void;
}) {
  const viewport = useContentViewport();
  const selected = useRef<DOMElement>(null);
  useLayoutEffect(() => {
    if (selected.current) viewport?.current?.scrollIntoView(selected.current);
  }, [viewport, index, notice.binding]);
  return <DecisionCardFrame>
    <Text bold wrap="truncate-end">{clean(notice.repository)} #{notice.number} · {clean(notice.title)}</Text>
    <Text wrap="truncate-end">{clean(notice.review).split("\n")[0]}</Text>
    {labels.map((label, i) => <DecisionOption key={label} label={label} index={i} selected={index === i}
      labelRef={index === i ? selected : undefined} onSelect={() => select(i)} onActivate={() => choose(i)}/>)}
    {error ? <Text>{clean(error)}</Text> : null}
  </DecisionCardFrame>;
}

export function usePublishInbox(
  client: BackendClient,
  project: string,
  visible: boolean,
  rows: number,
  zh: boolean,
  open: (id: string) => void,
  statusActive: boolean,
  leaveStatus: () => void,
) {
  const t = (value: Copy) => copy(value, zh ? "zh" : "en");
  const [result, setResult] = useState<{project: string; entries: Notice[]}>({project: "", entries: []});
  const [selected, setSelected] = useState(""),
    [option, setOption] = useState(0);
  const [focus, setFocus] = useState<"none" | "card" | "evidence">("none");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const epoch = useRef(0),
    saving = useRef(false);
  useEffect(() => {
    setFocus("none");
    setSelected("");
    setError("");
    setOption(0);
    setResult({project, entries: []});
  }, [project]);
  useEffect(() => {
    const id = ++epoch.current;
    if (!visible || !project) return;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => id === epoch.current;
    const update = async (background: boolean) => {
      try {
        const latest = await read(client, project);
        if (!current()) return;
        const all = background ? await observeOne(client, project, latest, current) : latest;
        if (!current()) return;
        setResult({project, entries: all.filter(row => !!row.review)});
        setError("");
        if (all.length) timer = setTimeout(() => void update(true), background ? 60000 : 10000);
      } catch (e: any) {
        if (!current()) return;
        setResult({project, entries: []});
        setError(String(e?.message || e));
        timer = setTimeout(() => void update(true), 60000);
      }
    };
    void update(false);
    return () => {
      epoch.current++;
      clearTimeout(timer);
    };
  }, [project, client, visible, reload]);
  const entries = result.project === project ? result.entries : [];
  const deferred = entries.filter(row => row.deferred);
  const current = selected ? entries.find(r => r.binding === selected) : entries.find(r => !r.deferred);
  const active = visible && !!current && focus !== "none";
  const close = () => {
    setSelected("");
    setOption(0);
    setFocus("none");
  };
  const select = (row: Notice, index: number) => {
    if (saving.current) return;
    leaveStatus();
    setFocus("card");
    setSelected(row.binding);
    setOption(index);
  };
  const activate = () => { if (deferred[0]) select(deferred[0], 0); };
  useEffect(() => {
    if (!visible || !current) close();
  }, [visible, current?.binding]);
  const labels = [
    t({en: "Review evidence", zh: "查看审查依据"}),
    t({en: "Open in /publish", zh: "在 /publish 中处理"}),
    t({en: "Mark this version read", zh: "已阅本版建议"}),
    current?.deferred ? t({en: "Back", zh: "返回"}) : t({en: "Later", zh: "稍后处理"}),
  ];
  const choose = async (index: number) => {
    if (!current || saving.current) return;
    if (index === 0) {
      setFocus("evidence");
      return;
    }
    if (index === 1) {
      open(current.watch_id);
      return;
    }
    if (index === 3 && current.deferred) return close();
    const id = epoch.current;
    saving.current = true;
    try {
      await publishCommand(
        client,
        project,
        "watch",
        {...identity(current), ...(index === 2 ? {action: "acknowledge"} : {action: "defer", note: labels[3]})},
        randomUUID(),
      );
      if (id === epoch.current) {
        close();
        setReload(n => n + 1);
      }
    } catch (e: any) {
      if (id === epoch.current) setError(String(e?.message || e));
    } finally {
      saving.current = false;
    }
  };
  useManagedInput(
    (text, key) => {
      if (!current || statusActive) return false;
      if (focus === "evidence") {
        if (matchChord("escape", text, key)) setFocus("card");
        return;
      }
      if (key.paste) return false;
      if (matchChord("tab", text, key)) {
        if (focus === "none") return select(current, 0);
        close();
        return false;
      }
      if (focus === "none") return false;
      if (matchChord("escape", text, key)) {
        close();
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        const group = current.deferred ? deferred : entries.filter(row => !row.deferred);
        const next = (group.indexOf(current) + (key.leftArrow ? -1 : 1) + group.length) % group.length;
        select(group[next]!, 0);
      } else if (key.upArrow) setOption(i => Math.max(0, i - 1));
      else if (key.downArrow) setOption(i => Math.min(labels.length - 1, i + 1));
      else if (matchChord("enter", text, key)) void choose(option);
      else {
        close();
        return false;
      }
    },
    {priority: 20, isActive: visible && !!current, clipboard: false},
  );
  const panel = visible && current ? <ReviewCard notice={current} labels={labels}
    index={active ? option : -1} select={i => select(current, i)} choose={choose} error={error}/> : null;
  const card = current?.deferred ? null : panel;
  const drawer = active && current && focus === "evidence" ? (
    <FooterDrawer key="evidence" terminalRows={rows}>
      <Text>{current.head || current.binding}</Text>
      <Text>{clean(current.review)}</Text>
    </FooterDrawer>
  ) : active && current?.deferred ? <FooterDrawer key="pending" terminalRows={rows}>{panel}</FooterDrawer> : null;
  return {card, drawer, active, count: deferred.length, activate};
}
