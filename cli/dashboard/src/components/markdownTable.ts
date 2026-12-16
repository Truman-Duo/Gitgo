import {displayWidth, wrap} from "../theme/typography.js";

export type CellStyle = {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
};
export type CellSpan = {text: string; style: CellStyle};
export type TableCell = {text: string; spans: CellSpan[]};

/** Keep the same GFM inline semantics as Inline, including readable link targets. */
export function tableCell(cell: any): TableCell {
  const spans: CellSpan[] = [];
  const append = (text: string, style: CellStyle) => {
    // Materialize the typography helper's four-cell tabs before handing the
    // prewrapped grid to Ink, whose raw output otherwise uses eight-cell stops.
    if (text) spans.push({text: text.replace(/\t/g, "    "), style});
  };
  function visit(tokens: any[], style: CellStyle) {
    for (const token of tokens) {
      const nested = token.tokens || [];
      switch (token.type) {
        case "strong": visit(nested, {...style, bold: true}); break;
        case "em": visit(nested, {...style, italic: true}); break;
        case "del": visit(nested, {...style, strikethrough: true}); break;
        case "codespan": append(token.text, {...style, code: true}); break;
        case "link": {
          const linked = {...style, underline: true};
          visit(nested, linked);
          if (token.href) append(` (${token.href})`, linked);
          break;
        }
        case "br": append("\n", style); break;
        default:
          if (token.tokens) visit(nested, style);
          else append(String(token.text ?? token.raw ?? ""), style);
      }
    }
  }
  visit(cell?.tokens || [{type: "text", text: cell?.text ?? ""}], {});
  return {text: spans.map(span => span.text).join(""), spans};
}

/** Wrap the complete text before slicing style runs, so a style boundary cannot
 * split a combining sequence or ZWJ emoji. Offsets refer to rendered text only;
 * the stored Markdown remains untouched. */
export function wrapTableCell(cell: TableCell, width: number) {
  let spanIndex = 0;
  let spanOffset = 0;
  function consume(count: number): CellSpan[] {
    const result: CellSpan[] = [];
    while (count > 0 && spanIndex < cell.spans.length) {
      const span = cell.spans[spanIndex]!;
      const length = Math.min(count, span.text.length - spanOffset);
      result.push({text: span.text.slice(spanOffset, spanOffset + length), style: span.style});
      count -= length;
      spanOffset += length;
      if (spanOffset === span.text.length) { spanIndex++; spanOffset = 0; }
    }
    return result;
  }
  let offset = 0;
  return wrap(cell.text, width).map(text => {
    const spans = consume(text.length);
    offset += text.length;
    if (cell.text[offset] === "\n") { consume(1); offset++; }
    return {spans, width: displayWidth(text)};
  });
}
