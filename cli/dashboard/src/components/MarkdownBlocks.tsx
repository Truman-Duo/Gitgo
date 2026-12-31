import React, {useMemo, useState} from "react";
import chalk from "chalk";
import stripAnsi from "strip-ansi";
import {Box, RawAnsi, TerminalRaster, Text, stringWidth, wrapAnsi} from "@anthropic/ink";
import {useEffectiveBindings} from "../input/runtime.js";
import {useCopy} from "../ui/PageFrame.js";
import {colors} from "../theme/tokens.js";
import {highlightCode} from "../theme/syntax.js";
import {SelectionText} from "./Selection.js";
import {DetailViewport} from "./DetailViewport.js";
import {VirtualContent} from "./VirtualContent.js";
import {useMarkdownReader} from "./MarkdownReader.js";
import {fastLines, printable} from "./markdownTable.js";
import {useGraphicsCapability} from "../ui/terminalGraphics.js";
import {outlinePalette, useSvgRaster} from "../ui/svgRaster.js";
import {formulaScene} from "./formulaLayout.js";
import {layoutMath} from "./markdownMath.js";
import {getGraphemeSegmenter} from "../../vendor/ink/src/core/utils/grapheme.js";

/** Source excludes only the Markdown fences; neither the last newline
 * nor any indentation/blank line belongs to the visual representation. */
export function fencedBody(raw: string, fallback: string) {
  const open = /^ {0,3}(`{3,}|~{3,})[^\r\n]*(?:\r?\n|$)/.exec(raw);
  if (!open) return fallback;
  const body = raw.slice(open[0].length);
  const close = /(?:^|\n)( {0,3})(`{3,}|~{3,})[ \t]*(?:\r?\n)*$/.exec(body);
  return close && close[2]![0] === open[1]![0] && close[2]!.length >= open[1]!.length
    ? body.slice(0, close.index + (body[close.index] === "\n" ? 1 : 0))
    : body;
}

function plainRows(source: string, width: number) {
  return fastLines(source, width).map(({start, end}) => source.slice(start, end));
}

export function codeRows(source: string, language: string, width: number, muted: boolean) {
  const body = printable(source.replace(/\r\n?/g, "\n").replace(/\n$/, ""));
  const plain = chalk.hex(muted ? colors.chat.reasoningFg : colors.syntax.foreground);
  // No language guessing or costly highlighting on unbounded/hostile inputs.
  if (!muted && language && body.length <= 16384 && !/[^\n]{1025}/.test(body)) {
    const colored = highlightCode(body, language, false);
    if (colored !== body) {
      const paint = wrapAnsi(colored, width, {hard: true, wordWrap: false, trim: false}).split("\n");
      // Some ANSI wrappers normalize Unicode or collapse spaces. If painting
      // changes a single source glyph, prefer exact, uncolored code rows.
      if (stripAnsi(paint.join("")) === body.replaceAll("\n", "")) return paint;
    }
  }
  return plainRows(body, width).map(line => plain(line));
}

function PreparedRows({lines, width}: {lines: string[]; width: number}) {
  const keys = useMemo(
    () => Array.from({length: Math.ceil(lines.length / 10)}, (_, i) => String(i)),
    [lines.length],
  );
  if (lines.length < 60) return <RawAnsi lines={lines} width={width} />;
  return (
    <VirtualContent
      itemKeys={keys}
      minimumItems={6}
      layoutKey={width}
      estimateRows={(_, i) => Math.min(10, lines.length - i * 10)}
    >
      {i => <RawAnsi lines={lines.slice(i * 10, i * 10 + 10)} width={width} />}
    </VirtualContent>
  );
}

export function CodeBlock({token, width, muted}: {token: any; width: number; muted: boolean}) {
  const body = fencedBody(token.sourceRaw ?? token.raw, token.text);
  const language = printable(String(token.lang || "").split(/\s+/)[0]!);
  const inset = width >= 5 ? 2 : 0;
  const available = Math.max(1, width - inset);
  const rows = useMemo(() => codeRows(body, language, available, muted), [body, language, available, muted]);
  const reader = useMarkdownReader([body], true);
  const t = useCopy(),
    bindings = useEffectiveBindings();
  const title = t(reader.status ?? {en: "Copy", zh: "复制"});
  const hint = bindings.displayLabel("markdown.next");
  const action = title + (available >= stringWidth(language + title + hint) + 5 ? " · " + hint : "");
  return (
    <Box
      flexDirection="column"
      width={width}
      flexShrink={0}
      ref={reader.header}
      {...(inset
        ? {
            borderStyle: "single" as const,
            borderLeft: true,
            borderRight: false,
            borderBottom: false,
            borderTop: false,
            borderColor: colors.named.gray,
            paddingLeft: 1,
          }
        : {})}
    >
      {reader.keys()}
      <Box flexWrap="wrap" flexDirection="row" justifyContent="space-between" width={available} flexShrink={0}>
        {language ? <Text color={colors.chat.reasoningFg}>{language}</Text> : null}
        <Box
          onClick={e => {
            e.stopImmediatePropagation();
            reader.activate(0);
          }}
          clickMode="action"
        >
          <SelectionText
            variant="block"
            selected={reader.selected === 0}
            color={reader.status?.error ? colors.danger : colors.chat.emphasis}
          >
            {action}
          </SelectionText>
        </Box>
      </Box>
      <Box flexDirection="column" flexShrink={0} onClick={() => reader.select(0)}>
        <DetailViewport
          framed={false}
          width={available}
          maxRows={12}
          enabled={!!reader.owner && rows.length > 12}
          keyboardActive={reader.selected === 0}
          onClose={reader.close}
        >
          <PreparedRows lines={rows} width={available} />
        </DetailViewport>
      </Box>
    </Box>
  );
}

/** Keep every row in the same column system; never split a wide glyph on
 * the left into the next cell or leak half of it past the right margin. */
export function columnsOf(line: string, left: number, width: number) {
  let col = 0,
    result = "";
  for (const {segment} of getGraphemeSegmenter().segment(line)) {
    const next = col + stringWidth(segment);
    if (col >= left + width) break;
    if (next > left) {
      if (col < left || next > left + width)
        result += " ".repeat(Math.min(next, left + width) - Math.max(left, col));
      else result += segment;
    }
    col = next;
  }
  return result;
}

export function FormulaBlock({token, width, muted}: {token: any; width: number; muted: boolean}) {
  const raw = String(token.sourceRaw ?? token.raw).trimEnd();
  const cap = useGraphicsCapability();
  const color = muted ? colors.chat.reasoningFg : colors.chat.assistantFg;
  const scene = useMemo(() => token.closed ? formulaScene(token.text, width, cap, color) : null,
    [token.closed, token.text, width, cap, color]);
  const {image} = useSvgRaster(scene);
  const math = useMemo(() => token.closed && !image ? layoutMath(token.text, true) : undefined,
    [token.closed, token.text, image]);
  const limit = Math.max(0, (math?.width ?? 0) - width);
  const [position, setPosition] = useState(0);
  const left = Math.min(position, limit);
  const reader = useMarkdownReader(
    [raw],
    false,
    limit
      ? direction => {
          if (reader.expanded(0)) return false;
          setPosition(Math.min(limit, Math.max(0, left + direction * Math.max(1, width - 2))));
          return true;
        }
      : undefined,
  );
  const source = (!math && !image) || reader.expanded(0);
  const lines = source ? plainRows(printable(raw.replace(/\r\n?/g, "\n")), width)
    : math?.lines.map(l => columnsOf(l, left, width)) ?? [];
  const ink = chalk.hex(muted ? colors.chat.reasoningFg : colors.chat.emphasis);
  const draw = reader.selected === 0 ? ink.inverse : ink;
  const graphic = useMemo(() => {
    if (source || !image) return null;
    return reader.selected === 0 ? {...image, palette: outlinePalette(colors.chat.emphasis)} : image;
  }, [image, reader.selected, source]);
  const actionAt = (col: number, row: number) => {
    const extent = graphic ? graphic.width / cap.cellWidth : stringWidth(lines[row] ?? "");
    return col >= 0 && col < extent ? 0 : undefined;
  };
  return (
    <Box ref={reader.header} flexDirection="column" width={width} flexShrink={0}>
      {reader.keys()}
      <Box
        flexDirection="column"
        onActionAt={actionAt}
        onClick={e => {
          if (actionAt(e.localCol, e.localRow) === undefined) return;
          e.stopImmediatePropagation();
          reader.formulaClick(0, e.clickCount);
        }}
        clickMode="text"
      >
        {graphic ? (
          <TerminalRaster image={graphic} columns={graphic.width / cap.cellWidth} rows={graphic.height / cap.cellHeight} />
        ) : (
          <PreparedRows lines={lines.map(l => draw(l))} width={width} />
        )}
      </Box>
      {!source && math && limit > 0 ? (
        <Text color={colors.chat.reasoningFg}>
          ← {left + 1}–{left + width}/{math.width} →
        </Text>
      ) : null}
    </Box>
  );
}
