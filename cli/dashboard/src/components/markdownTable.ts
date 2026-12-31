import {getGraphemeSegmenter} from "../../vendor/ink/src/core/utils/grapheme.js";
import {stringWidth} from "../../vendor/ink/src/core/stringWidth.js";

export type CellStyle = {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  formula?: number;
};
export type CellSpan = {text: string; style: CellStyle};
export type TableCell = {text: string; spans: CellSpan[]};

/** Keep the same GFM inline semantics as Inline, including readable link targets. */
export function printable(value: string) {
  // RawAnsi is a trusted renderer. A response must never author terminal controls.
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�").replace(/\t/g, "    ");
}

/** A style belongs to the whole glyph containing its first code point.
 * Do this before emitting ANSI: switching colors inside a glyph splits it in Ink. */
export function alignSpans(spans: CellSpan[]): TableCell {
  const text = spans.map(span => span.text).join("");
  if (spans.length < 2 || !/[^\x00-\x7f]/.test(text)) return {text, spans};
  let index = 0;
  let end = spans[0]!.text.length;
  let start = 0;
  const aligned: CellSpan[] = [];
  for (const part of getGraphemeSegmenter().segment(text)) {
    if (part.index < end) continue;
    const style = spans[index]!.style;
    if (part.index > start) aligned.push({text: text.slice(start, part.index), style});
    start = part.index;
    while (index + 1 < spans.length && start >= end) end += spans[++index]!.text.length;
  }
  if (start < text.length) aligned.push({text: text.slice(start), style: spans[index]!.style});
  return {text, spans: aligned};
}

export function tableCell(cell: any, formula?: (token: any) => {text: string; id: number}): TableCell {
  const spans: CellSpan[] = [];
  const append = (text: string, style: CellStyle) => {
    // Materialize the typography helper's four-cell tabs before handing the
    // prewrapped grid to Ink, whose raw output otherwise uses eight-cell stops.
    if (text) spans.push({text: printable(text), style});
  };
  function visit(tokens: any[], style: CellStyle) {
    for (const token of tokens) {
      const nested = token.tokens || [];
      switch (token.type) {
        case "strong":
          visit(nested, {...style, bold: true});
          break;
        case "em":
          visit(nested, {...style, italic: true});
          break;
        case "del":
          visit(nested, {...style, strikethrough: true});
          break;
        case "codespan":
          append(token.text, {...style, code: true});
          break;
        case "link": {
          const linked = {...style, underline: true};
          visit(nested, linked);
          if (token.href) append(` (${token.href})`, linked);
          break;
        }
        case "inlineMath": {
          const value = formula?.(token);
          append(value?.text ?? token.raw, value ? {...style, formula: value.id} : style);
          break;
        }
        case "br":
          append("\n", style);
          break;
        default:
          if (token.tokens) visit(nested, style);
          else append(String(token.text ?? token.raw ?? ""), style);
      }
    }
  }
  visit(cell?.tokens || [{type: "text", text: cell?.text ?? ""}], {});
  return alignSpans(spans);
}

/** Slice already-aligned spans at UTF-16 offsets emitted by the line breaker. */
export function paintLines(cell: TableCell, lines: {start: number; end: number; width: number}[]) {
  let index = 0,
    offset = 0;
  return lines.map(({start, end, width}) => {
    const spans: CellSpan[] = [];
    while (offset < end && index < cell.spans.length) {
      const span = cell.spans[index]!;
      const next = offset + span.text.length;
      if (next > start) {
        const text = span.text.slice(Math.max(0, start - offset), end - offset);
        if (text) spans.push({text, style: span.style});
      }
      if (next > end) break;
      index++;
      offset = next;
    }
    return {spans, width};
  });
}

export function fastLines(text: string, width: number) {
  const lines: {start: number; end: number; width: number}[] = [];
  let start = 0,
    used = 0;
  for (const {index, segment} of getGraphemeSegmenter().segment(text)) {
    const columns = stringWidth(segment);
    if (segment === "\n" || (index > start && used + columns > width)) {
      lines.push({start, end: index, width: used});
      used = 0;
      start = index;
    }
    if (segment === "\n") start++;
    else used += columns;
  }
  lines.push({start, end: text.length, width: used});
  return lines;
}

export function wrapTableCell(cell: TableCell, width: number) {
  return paintLines(cell, fastLines(cell.text, width));
}
