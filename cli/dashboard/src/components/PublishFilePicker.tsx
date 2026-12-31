import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Box, Text, ScrollBox, type DOMElement, type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {matchChord} from "../input/bindings.js";
import {useManagedInput, useScrollInput} from "../input/runtime.js";
import {useCopy} from "../ui/PageFrame.js";
import {colors} from "../theme/index.js";
import {SelectionRow, SelectionText} from "./Selection.js";

type Snapshot = {
  base_oid: string;
  source_ref: string;
  files: {path: string; deleted: boolean; version: string}[];
};

export function PublishFilePicker({
  client,
  project,
  onDismiss,
  onSelect,
}: {
  client: BackendClient;
  project: string;
  onDismiss: () => void;
  onSelect: (values: Record<string, string>) => void;
}) {
  const t = useCopy();
  const [source, setSource] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const [marked, setMarked] = useState(new Set<string>());
  const selected = useRef<DOMElement>(null),
    scroll = useRef<ScrollBoxHandle>(null);
  useScrollInput(scroll);
  useEffect(() => {
    let current = true;
    void client
      .callTool("publish.workspace", {project, include_changes: true})
      .then(result => {
        if (!current) return;
        const value = result as Snapshot;
        if (
          !Array.isArray(value?.files) ||
          (value.files.length && !/^worktree:[a-f0-9]{64}$/.test(value.source_ref))
        ) {
          throw Error("PUBLISH_RESPONSE_MISMATCH");
        }
        setSource(value);
      })
      .catch(reason => {
        if (current) setError(String(reason?.message || reason).replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
      });
    return () => {
      current = false;
    };
  }, [client, project]);
  useLayoutEffect(() => {
    if (selected.current) scroll.current?.scrollIntoView(selected.current);
  }, [index, source]);
  const toggle = (name: string) =>
    setMarked(previous => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  const proceed = () => {
    if (!source || !marked.size) return;
    onSelect({
      source_role: "workspace",
      target_role: "workspace",
      method: "squash",
      source_ref: source.source_ref,
      base_oid: source.base_oid,
      target_branch: "publish/formal",
      chosen_files: JSON.stringify(source.files.filter(row => marked.has(row.path)).map(row => row.path)),
    });
  };
  useManagedInput(
    (text, key) => {
      if (matchChord("escape", text, key)) {
        onDismiss();
        return;
      }
      if (!source?.files.length) return;
      if (key.upArrow) setIndex(i => Math.max(0, i - 1));
      else if (key.downArrow) setIndex(i => Math.min(source.files.length, i + 1));
      else if (matchChord("enter", text, key) || (text === " " && !key.paste)) {
        const file = source.files[index];
        if (file) toggle(file.path);
        else proceed();
      }
    },
    {clipboard: false},
  );
  return (
    <Box flexDirection="column" flexGrow={1} minHeight={0}>
      <Text bold>{t({en: "Select working files", zh: "选择工作区文件"})}</Text>
      {error ? (
        <Text color={colors.danger}>{error}</Text>
      ) : !source ? (
        <Text>{t({en: "Reading workspace…", zh: "正在读取工作区…"})}</Text>
      ) : !source.files.length ? (
        <Text dimColor>{t({en: "No local changes", zh: "没有本地变更"})}</Text>
      ) : (
        <>
          <Text dimColor>
            {source.base_oid || t({en: "First commit · empty tree", zh: "首个提交 · 空树基线"})}
          </Text>
          <ScrollBox ref={scroll} flexDirection="column" flexGrow={1}>
            {source.files.map((file, i) => (
              <SelectionRow
                key={file.path}
                ref={index === i ? selected : undefined}
                selected={index === i}
                onSelect={() => setIndex(i)}
                onActivate={() => toggle(file.path)}
              >
                <SelectionText>
                  {marked.has(file.path) ? "[x] " : "[ ] "}
                  {file.deleted ? t({en: "Delete · ", zh: "删除 · "}) : ""}
                  {file.path}
                </SelectionText>
              </SelectionRow>
            ))}
            <SelectionRow
              ref={index === source.files.length ? selected : undefined}
              selected={index === source.files.length}
              onSelect={() => setIndex(source.files.length)}
              onActivate={proceed}
            >
              <SelectionText>
                {marked.size
                  ? t({en: "Prepare selected files", zh: "准备所选文件"})
                  : t({en: "Select at least one file", zh: "请至少选择一个文件"})}
              </SelectionText>
            </SelectionRow>
          </ScrollBox>
        </>
      )}
    </Box>
  );
}
