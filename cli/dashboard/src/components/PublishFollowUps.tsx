import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {randomUUID} from "node:crypto";
import {Box, ScrollBox, Text, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {publishCommand, type PublishItem} from "../backend/publish.js";
import {usePublishForm} from "../hooks/usePublishForm.js";
import {usePublishFormEditor} from "../hooks/usePublishFormEditor.js";
import {matchChord} from "../input/bindings.js";
import {useManagedInput, useScrollInput} from "../input/runtime.js";
import {useCopy} from "../ui/PageFrame.js";
import type {FooterConfig} from "./CommandBar.js";
import {SelectionRow, SelectionText} from "./Selection.js";

type Watch = {
  id: string;
  revision: number;
  binding: string;
  title: string;
  state: string;
  repository: string;
  identity: string;
  resource: {kind: string; number: number};
  disconnected: string;
  last_seen: string;
  refs: {head_sha?: string; base_sha?: string};
  link?: {title: string; oid: string};
  remaining?: number;
  active_review?: {id: string};
  conditions: {binding: string; note: string}[];
  history: {binding: string; observed_at: string; refs: {head_sha?: string}}[];
  reviews: {binding: string; answer?: string; late: boolean; status: string; partial?: boolean}[];
  drafts: {
    id: string;
    state: string;
    binding: string;
    content: {body: string};
    reason?: string;
    result?: {url?: string};
  }[];
};
type Props = {
  client: BackendClient;
  project: string;
  items: PublishItem[];
  initial: string;
  onFooter: (footer: FooterConfig | null) => void;
  onDismiss: () => void;
};
type Action = {label: string; run: () => void};
const clean = (value: string) => value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");

export function PublishFollowUps({client, project, items, initial, onFooter, onDismiss}: Props) {
  const t = useCopy();
  const [watches, setWatches] = useState<Watch[]>([]),
    [id, setId] = useState(initial);
  const [index, setIndex] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<"draft" | "defer" | null>(null);
  const [confirm, setConfirm] = useState(""),
    [evidence, setEvidence] = useState("");
  const [link, setLink] = useState(false);
  const gate = useRef(false),
    alive = useRef(true);
  const scroll = useRef<ScrollBoxHandle>(null),
    active = useRef<DOMElement>(null);
  useScrollInput(scroll, !edit);
  const row = watches.find(r => r.id === id);
  const select = (key: string) => {
    setId(key);
    setIndex(0);
    setError("");
    setConfirm("");
    setLink(false);
  };
  const read = async () => {
    const value = (await client.callTool("publish.watches", {project})) as {watches: Watch[]};
    if (!Array.isArray(value?.watches)) throw Error("PUBLISH_RESPONSE_MISMATCH");
    if (alive.current) setWatches(value.watches);
  };
  useEffect(() => {
    alive.current = true;
    void read().catch(e => {
      if (alive.current) setError(String(e?.message || e));
    });
    return () => {
      alive.current = false;
    };
  }, [client, project]);
  const run = async (action: string, extra: Record<string, unknown> = {}) => {
    if (gate.current || !row) return;
    gate.current = true;
    setBusy(true);
    setError("");
    const ref = {watch_id: row.id, expected_revision: row.revision};
    try {
      if (action === "review") {
        const result = (await client.callTool("runtime.btw", {project, publish_review: ref}, 140)) as {
          watch_id?: string;
          review_status?: string;
        };
        if (result?.watch_id !== row.id || !result.review_status) throw Error("PUBLISH_RESPONSE_MISMATCH");
      } else {
        await publishCommand(
          client,
          project,
          action === "send" ? "watch.send" : "watch",
          {...ref, ...(action === "send" ? {} : {action}), ...extra},
          randomUUID(),
        );
      }
      if (alive.current) {
        setIndex(0);
        setEdit(null);
        setLink(false);
      }
    } catch (e: any) {
      if (alive.current) setError(String(e?.message || e));
    } finally {
      if (alive.current) {
        setConfirm("");
        try {
          await read();
        } catch (e: any) {
          setWatches([]);
          setError(String(e?.message || e));
        }
        setBusy(false);
      }
      gate.current = false;
    }
  };
  const form = usePublishForm(undefined, "watch", {body: ""}, row?.binding || "", () => ["body"]);
  const editor = usePublishFormEditor(form, {
    busy,
    onFooter,
    isActive: !!edit,
    onDismiss: () => setEdit(null),
    helpTopic: "publish.collaboration",
    onSave: async ({body}) => {
      if (!body?.trim() || !edit) return;
      await run(edit, edit === "defer" ? {note: body} : {draft: {kind: "comment", body}});
    },
  });
  const typing = (mode: "draft" | "defer") => {
    form.accept({body: ""}, row!.binding);
    setEdit(mode);
  };
  const rows: Action[] = [];
  const pending = row?.drafts.find(d => ["sending", "unknown"].includes(d.state));
  const selected = row?.drafts.find(d => d.id === confirm);
  const cancel = () => {
    setConfirm("");
    setLink(false);
    setIndex(0);
  };
  if (!row) {
    for (const entry of watches)
      rows.push({
        label: `#${entry.resource.number} · ${entry.title} · ${entry.identity}`,
        run: () => select(entry.id),
      });
  } else if (confirm) {
    rows.push({label: t({en: "Return without sending", zh: "返回，不发送"}), run: cancel});
    if (selected)
      rows.push({
        label: t({en: "Confirm posting this comment", zh: "确认发送本条评论"}),
        run: () => void run("send", {draft_id: selected.id}),
      });
    if (confirm === "auto")
      rows.push({
        label: t({
          en: "Allow up to 3 automatic read-only model reviews of this discussion, one per changed version",
          zh: "允许本事项最多 3 次自动只读模型评议，每个变更版本至多一次",
        }),
        run: () => void run("enable_reviews"),
      });
    if (confirm === "review")
      rows.push({
        label: t({
          en: "Send this evidence to the configured model for one read-only BTW review",
          zh: "将本版证据交给已配置的模型，执行一次只读 BTW 评议",
        }),
        run: () => void run("review"),
      });
  } else if (link) {
    for (const item of items)
      rows.push({
        label: `${item.title} · ${item.candidate_oid}`,
        run: () => void run("link", {candidate_id: item.id}),
      });
    rows.push({label: t({en: "Back", zh: "返回"}), run: cancel});
  } else if (pending) {
    rows.push({
      label: t({en: "Read back pending comment without resending", zh: "核对未确认的评论，不重复发送"}),
      run: () => void run("reconcile", {draft_id: pending.id}),
    });
  } else {
    rows.push({label: t({en: "Check for changes", zh: "核对最新版本"}), run: () => void run("refresh")});
    if (row.remaining)
      rows.push({
        label: t({en: "Stop automatic model reviews", zh: "停止自动模型评议"}) + " · " + row.remaining,
        run: () => void run("stop_reviews"),
      });
    if (!row.disconnected) {
      rows.push({label: t({en: "Prepare a comment", zh: "准备评论草稿"}), run: () => typing("draft")});
      for (const draft of row.drafts.filter(d => d.state === "draft" && d.binding === row.binding)) {
        rows.push({
          label: t({en: "Preview comment", zh: "预览评论"}) + " · " + draft.content.body,
          run: () => {
            setConfirm(draft.id);
            setIndex(0);
          },
        });
      }
      if (row.active_review)
        rows.push({
          label: t({en: "Recover existing BTW result", zh: "核对已发起的 BTW 结果"}),
          run: () => void run("recover_review"),
        });
      else if (!row.reviews.some(r => r.binding === row.binding))
        rows.push({
          label: t({en: "Request BTW review", zh: "申请 BTW 评议"}),
          run: () => {
            setConfirm("review");
            setIndex(0);
          },
        });
      if (!row.remaining)
        rows.push({
          label: t({en: "Configure automatic BTW review for this discussion", zh: "为本事项配置自动 BTW 评议"}),
          run: () => {
            setConfirm("auto");
            setIndex(0);
          },
        });
      if (items.length)
        rows.push({
          label: t({en: "Link an existing candidate", zh: "关联已有候选"}),
          run: () => {
            setLink(true);
            setIndex(0);
          },
        });
    }
    rows.push({
      label: t({en: "Record conditions for revisiting", zh: "记录暂缓和复审条件"}),
      run: () => typing("defer"),
    });
    for (const review of row.reviews.slice().reverse()) {
      const title =
        review.late || review.binding !== row.binding
          ? t({en: "Historical review", zh: "历史评议"})
          : t({en: "Current review", zh: "当前评议"});
      rows.push({
        label: title + " · " + review.status,
        run: () =>
          setEvidence(
            [
              title,
              review.binding,
              review.answer || review.status,
              review.partial ? t({en: "Truncated", zh: "内容已截断"}) : "",
            ].join("\n"),
          ),
      });
    }
    for (const condition of row.conditions)
      rows.push({
        label: condition.binding.slice(0, 10) + " · " + condition.note,
        run: () => setEvidence(condition.binding + "\n" + condition.note),
      });
    for (const previous of row.history)
      rows.push({
        label: previous.observed_at + " · " + previous.binding.slice(0, 10),
        run: () => setEvidence(previous.binding + "\n" + (previous.refs.head_sha || "")),
      });
  }
  useLayoutEffect(() => {
    if (active.current) scroll.current?.scrollIntoView(active.current);
  }, [id, index, rows.length, evidence]);
  useManagedInput(
    (text, key) => {
      if (matchChord("escape", text, key)) {
        if (evidence) setEvidence("");
        else if (confirm || link) cancel();
        else if (id) select("");
        else onDismiss();
        return;
      }
      if (busy || gate.current) return;
      if (evidence) {
        if (key.upArrow || key.downArrow) scroll.current?.scrollBy(key.upArrow ? -2 : 2);
        return;
      }
      if (key.upArrow) setIndex(i => Math.max(i - 1, 0));
      else if (key.downArrow) setIndex(i => Math.max(0, Math.min(i + 1, rows.length - 1)));
      else if (matchChord("enter", text, key)) rows[index]?.run();
    },
    {isActive: !edit, clipboard: false},
  );
  return (
    <Box flexDirection="column" flexGrow={1} minHeight={0} paddingX={1}>
      <Text bold>{t({en: "Saved follow-ups", zh: "已保存的协作跟进"})}</Text>
      {busy ? <Text>{t({en: "Checking…", zh: "正在核对…"})}</Text> : null}
      {error ? <Text>{clean(error)}</Text> : null}
      {row ? (
        <>
          <Text>
            {clean(row.repository)} · {clean(row.identity)} · #{row.resource.number} {clean(row.title)}
          </Text>
          <Text dimColor>
            {row.state} · {row.last_seen} · {row.binding.slice(0, 10)}
          </Text>
          {row.refs.head_sha ? (
            <Text>
              {row.refs.head_sha} → {row.refs.base_sha}
            </Text>
          ) : null}
          {row.link ? (
            <Text>
              {clean(row.link.title)} · {row.link.oid}
            </Text>
          ) : null}
          {row.disconnected ? <Text>{clean(row.disconnected)}</Text> : null}
        </>
      ) : !watches.length ? (
        <Text>{t({en: "No saved discussions for this account", zh: "此账户没有已保存的讨论"})}</Text>
      ) : null}
      {edit ? (
        <>
          {editor.rows(() =>
            edit === "draft" ? t({en: "Comment", zh: "评论"}) : t({en: "Conditions", zh: "复审条件"}),
          )}
          <Text dimColor>{t({en: "Ctrl+S saves locally", zh: "Ctrl+S 保存到本地"})}</Text>
        </>
      ) : (
        <ScrollBox ref={scroll} flexDirection="column" flexGrow={1}>
          {evidence ? (
            <Text>{clean(evidence)}</Text>
          ) : (
            <>
              {selected ? <Text>{clean(selected.content.body)}</Text> : null}
              {rows.map((action, i) => (
                <SelectionRow selected={i === index} key={i} ref={i === index ? active : undefined}
                  onSelect={busy ? undefined : () => setIndex(i)}
                  onActivate={() => { if (!busy && !gate.current) action.run(); }}>
                  <SelectionText selected={i === index} wrap="truncate-end">
                    {clean(action.label)}
                  </SelectionText>
                </SelectionRow>
              ))}
              {row?.drafts
                .filter(d => d.state !== "draft" || d.binding !== row.binding)
                .map(d => (
                  <Text key={d.id} dimColor>
                    {d.binding.slice(0, 10)} · {d.state} · {clean(d.reason || d.result?.url || d.content.body)}
                  </Text>
                ))}
            </>
          )}
        </ScrollBox>
      )}
    </Box>
  );
}
