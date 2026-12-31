// Shared split/unified diff with soft wrapping in each code column.
import React, { memo, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Ansi, Box, Text, measureElement, stringWidth, type Color, type DOMElement } from "@anthropic/ink";
import {expandTabs} from "../../vendor/ink/src/core/tabstops.js";
import {supportsLanguage} from "cli-highlight";
import {highlightCode} from "../theme/syntax.js";
import {DiffLayoutContext} from "../theme/diffLayoutContext.js";
import {useCopy} from "../ui/PageFrame.js";
import type { FileDiff, DiffHunk, DiffLine, DiffLayout } from "../types.js";
import {VirtualContent} from "./VirtualContent.js";
import {
  colors,
  usePanelSize,
  diffAvail,
  diffLineNo,
  unifiedColWidth,
  splitColWidth,
  canUseSplitDiff,
  DIFF_PADDING_X,
} from "../theme/index.js";

type Row = {
  oldLine: number | null;
  oldText: string | null;
  newLine: number | null;
  newText: string | null;
  type: "change" | "remove" | "add" | "context";
};

export function alignHunk(hunk: DiffHunk): Row[] {
  const rows: Row[] = [];
  let oldNo = hunk.oldStart;
  let newNo = hunk.newStart;
  const ls = hunk.lines;
  let i = 0;
  while (i < ls.length) {
    const l = ls[i];
    if (l.type === "remove") {
      const removed: DiffLine[] = [];
      while (i < ls.length && ls[i]!.type === "remove") removed.push(ls[i++]!);
      const added: DiffLine[] = [];
      while (i < ls.length && ls[i]!.type === "add") added.push(ls[i++]!);
      const count = Math.max(removed.length, added.length);
      for (let offset = 0; offset < count; offset++) {
        const old = removed[offset];
        const next = added[offset];
        rows.push({
          oldLine: old ? oldNo++ : null,
          oldText: old?.text ?? null,
          newLine: next ? newNo++ : null,
          newText: next?.text ?? null,
          type: old && next ? "change" : old ? "remove" : "add",
        });
      }
    } else if (l.type === "add") {
      rows.push({ oldLine: null, oldText: null, newLine: newNo++, newText: l.text, type: "add" });
      i++;
    } else {
      rows.push({ oldLine: oldNo++, oldText: l.text, newLine: newNo++, newText: l.text, type: "context" });
      i++;
    }
  }
  return rows;
}

type CellStyle = { fg?: Color; bg?: Color };

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  c: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", h: "c", hpp: "cpp",
  cs: "csharp", css: "css", go: "go", html: "html", htm: "html",
  java: "java", js: "javascript", jsx: "javascript", json: "json",
  md: "markdown", py: "python", rs: "rust", sh: "bash", sql: "sql",
  ts: "typescript", tsx: "typescript", xml: "xml", yaml: "yaml", yml: "yaml",
};

function languageForPath(path: string): string | undefined {
  const extension = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() || "";
  const language = LANGUAGE_BY_EXTENSION[extension];
  return language && supportsLanguage(language) ? language : undefined;
}

const SIGN_COLUMNS = 2;

function codeColumns(width: number) {
  return width >= 2 + SIGN_COLUMNS ? width - SIGN_COLUMNS : width;
}

function CodeCell({sign, text, width, style, language}: {
  sign: string; text: string | null; width: number; style: CellStyle;
  language?: string;
}) {
  const contentWidth = codeColumns(width);
  const source = expandTabs(text ?? "");
  return <Box width={width} flexShrink={0} minHeight={1} backgroundColor={text === null ? undefined : style.bg}>
    {contentWidth < width ? <Box width={SIGN_COLUMNS} flexShrink={0}><Text color={style.fg}>{sign}</Text></Box> : null}
    {source ? <Box width={contentWidth} flexShrink={0} flexDirection="column">
      {language ? <Ansi>{highlightCode(source, language, false)}</Ansi> : <Text color={style.fg}>{source}</Text>}
    </Box> : null}
  </Box>;
}

function oldCellStyle(type: Row["type"]): CellStyle {
  if (type === "remove" || type === "change") return { fg: colors.diff.removed, bg: colors.diff.removedBg };
  return {};
}
function newCellStyle(type: Row["type"]): CellStyle {
  if (type === "add" || type === "change") return { fg: colors.diff.added, bg: colors.diff.addedBg };
  return {};
}

function statusColor(status: FileDiff["status"]): Color {
  return status === "added" ? colors.diff.added : status === "deleted" ? colors.diff.removed : colors.named.gray;
}

function FileHeader({ file }: { file: FileDiff }) {
  const t=useCopy();
  const status=file.status==="added" ? t({en:"added",zh:"新增"})
    : file.status==="deleted" ? t({en:"deleted",zh:"删除"}) : t({en:"modified",zh:"修改"});
  return (
    <Box flexDirection="row" gap={1}>
      <Text bold color={statusColor(file.status)}>{file.file}</Text>
      <Text bold>{status}</Text>
      <Text bold color={colors.diff.added}>+{file.additions}</Text>
      <Text bold color={colors.diff.removed}>-{file.deletions}</Text>
    </Box>
  );
}

function SideLine({ lineNo, text, sign, style, digits, colW, language }: {
  lineNo: number | null;
  text: string | null;
  sign: string;
  style: CellStyle;
  digits: number;
  colW: number;
  language?: string;
}) {
  return (
    <>
      <Box width={digits} flexShrink={0}>
        <Text color={colors.diff.lineNumber}>{diffLineNo(lineNo, digits)}</Text>
      </Box>
      <CodeCell sign={sign} text={text} width={colW} style={style} language={language}/>
    </>
  );
}

function SplitFile({ file, avail, digits, maxRows }: { file: FileDiff; avail: number; digits: number; maxRows: number }) {
  const rows: Row[] = useMemo(() => file.hunks.flatMap(alignHunk), [file.hunks]);
  const visible = useMemo(() => rows.slice(0, maxRows), [rows, maxRows]);
  const keys = useMemo(() => visible.map((_, index) => String(index)), [visible]);
  const widths = useMemo(() => visible.map(row => Math.max(
    stringWidth(expandTabs(row.oldText ?? "")), stringWidth(expandTabs(row.newText ?? "")))), [visible]);
  const colW = splitColWidth(avail, digits);
  const language = languageForPath(file.file);

  return (
    <Box flexDirection="column">
      <FileHeader file={file} />
      <VirtualContent itemKeys={keys} estimateRows={(_key,index)=>Math.ceil(widths[index]! / codeColumns(colW))} layoutKey={colW}>{idx => {
        const r = visible[idx]!;
        const oldSign = r.type === "remove" || r.type === "change" ? "-" : " ";
        const newSign = r.type === "add" || r.type === "change" ? "+" : " ";
        return (
          <Box key={idx} flexDirection="row" gap={1}>
            <SideLine lineNo={r.oldLine} text={r.oldText} sign={oldSign} style={oldCellStyle(r.type)} digits={digits} colW={colW} language={language} />
            <Box width={1} flexShrink={0} borderStyle="single" borderColor={colors.divider.color}
              borderTop={false} borderBottom={false} borderRight={false}/>
            <SideLine lineNo={r.newLine} text={r.newText} sign={newSign} style={newCellStyle(r.type)} digits={digits} colW={colW} language={language} />
          </Box>
        );
      }}</VirtualContent>
    </Box>
  );
}

function maxLineDigits(file: FileDiff): number {
  let maxLine = 0;
  for (const h of file.hunks) {
    let o = h.oldStart, n = h.newStart;
    for (const l of h.lines) {
      if (l.type !== "add") { maxLine = Math.max(maxLine, o); o++; }
      if (l.type !== "remove") { maxLine = Math.max(maxLine, n); n++; }
    }
  }
  return Math.max(1, String(maxLine).length);
}

function UnifiedFile({ file, avail, digits, maxRows }: { file: FileDiff; avail: number; digits: number; maxRows: number }) {
  const numberedWidth = unifiedColWidth(avail, digits);
  const showNumbers = numberedWidth >= 2 + SIGN_COLUMNS;
  const colW = showNumbers ? numberedWidth : avail;
  const language = languageForPath(file.file);
  const rows = useMemo(() => {
    const rows: {line: DiffLine; lineNo: number; sign: string}[] = [];
    for (const hunk of file.hunks) {
      let old = hunk.oldStart, next = hunk.newStart;
      for (const line of hunk.lines) {
        if (rows.length >= maxRows) return rows;
        const lineNo = line.type === "remove" ? old : next;
        if (line.type !== "add") old++;
        if (line.type !== "remove") next++;
        const sign = line.type === "add" ? "+" : line.type === "remove" ? "-" : " ";
        rows.push({line, lineNo, sign});
      }
    }
    return rows;
  }, [file.hunks, maxRows]);
  const keys = useMemo(() => rows.map((_, index) => String(index)), [rows]);
  const widths = useMemo(() => rows.map(row => stringWidth(expandTabs(row.line.text))), [rows]);

  return (
    <Box flexDirection="column">
      <FileHeader file={file} />
      <VirtualContent itemKeys={keys} estimateRows={(_key,index)=>Math.ceil(widths[index]! / codeColumns(colW))} layoutKey={colW}>{index => {
          const {line: l, lineNo, sign} = rows[index]!;
          const fg = l.type === "add" ? colors.diff.added : l.type === "remove" ? colors.diff.removed : undefined;
          const bg = l.type === "add" ? colors.diff.addedBg : l.type === "remove" ? colors.diff.removedBg : undefined;
          return (
            <Box flexDirection="row" gap={1}>
              {showNumbers ? <Box width={digits} flexShrink={0}>
                <Text color={colors.diff.lineNumber}>{diffLineNo(lineNo, digits)}</Text>
              </Box> : null}
              <CodeCell sign={sign} text={l.text} width={colW} style={{fg, bg}} language={language}/>
            </Box>
          );
      }}</VirtualContent>
    </Box>
  );
}

export const DiffView = memo(function DiffView({ files, width, layout, maxRows, marginTop = 1 }: {
  files: FileDiff[]; width?: number; layout?: DiffLayout; maxRows?: number; marginTop?: number;
}) {
  const t = useCopy();
  const savedLayout = useContext(DiffLayoutContext);
  const { w: terminalWidth } = usePanelSize({ minWidth: 30 });
  const panelWidth = Math.max(1, Math.min(terminalWidth, width ?? terminalWidth));
  const panel = useRef<DOMElement>(null);
  const [allocatedWidth, setAllocatedWidth] = useState(panelWidth);
  useLayoutEffect(() => {
    if (!panel.current) return;
    const measured = Math.floor(measureElement(panel.current).width);
    if (measured > 0) setAllocatedWidth(previous => previous === measured ? previous : measured);
  });
  const avail = diffAvail(Math.min(panelWidth, allocatedWidth));
  let remaining = maxRows === undefined ? Infinity : Math.max(1, Math.floor(maxRows));
  let omitted = false;
  const visible = files.flatMap(file => {
    if (remaining <= 0) { omitted = true; return []; }
    const digits = maxLineDigits(file);
    const split = (layout ?? savedLayout) === "split" && file.status === "modified"
      && canUseSplitDiff(avail, digits);
    const rows = split ? file.hunks.flatMap(alignHunk).length
      : file.hunks.reduce((count, hunk) => count + hunk.lines.length, 0);
    const limit = Math.min(rows, Math.max(0, remaining - 1));
    remaining -= 1 + limit; // File header and logical patch rows.
    if (limit < rows) omitted = true;
    return [{file, split, limit, digits}];
  });
  return (
    <Box ref={panel} width={panelWidth} maxWidth="100%" flexDirection="column" flexShrink={0}
      marginTop={marginTop} overflowX="hidden" backgroundColor={colors.diff.bg} paddingX={DIFF_PADDING_X}>
      {visible.map(({file, split, limit, digits}, i) => (
        <Box key={i} flexDirection="column" marginTop={i === 0 ? 0 : 1}>
          {split ? <SplitFile file={file} avail={avail} digits={digits} maxRows={limit}/>
            : <UnifiedFile file={file} avail={avail} digits={digits} maxRows={limit}/>}
        </Box>
      ))}
      {omitted ? <Text dimColor>{t({en:"… additional changes omitted",zh:"… 已省略其余改动"})}</Text> : null}
    </Box>
  );
});
