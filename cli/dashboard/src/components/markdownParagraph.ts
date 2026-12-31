import {Rules} from "@cto.af/linebreak";
import {stringWidth} from "../../vendor/ink/src/core/stringWidth.js";
import {getGraphemeSegmenter} from "../../vendor/ink/src/core/utils/grapheme.js";
import {terminalWidthRevision} from "../../vendor/ink/src/core/terminalWidth.js";
import {fastLines, paintLines, type TableCell} from "./markdownTable.js";

const rules = new Rules();
type Line = {start: number; end: number; width: number};
type Point = {at: number; x: number; end: number; used: number};
const maxPoints = 768,
  maxPairs = 24000;

/** Left-aligned Knuth–Plass variant. Fixed glyph widths, ragged right glue,
 * no invented hyphens. Only break opportunities that are also glyph ends
 * enter the active set. The input is one hard line, without its newline. */
function optimal(text: string, width: number): Line[] | undefined {
  const stops = new Set<number>();
  for (const b of rules.breaks(text)) {
    if (b.required && b.position !== text.length) return;
    stops.add(b.position);
    if (stops.size > maxPoints) return;
  }
  let x = 0,
    used = 0,
    end = 0;
  const points: Point[] = [{at: 0, x, used, end}];
  for (const {segment, index} of getGraphemeSegmenter().segment(text)) {
    x += stringWidth(segment);
    const at = index + segment.length;
    if (segment !== " " || at === text.length) {
      end = at;
      used = x;
    }
    if (stops.has(at)) points.push({at, x, end, used});
  }
  if (points.at(-1)!.at !== text.length) return;
  const cost = Array<number>(points.length).fill(Infinity);
  const previous = new Int32Array(points.length);
  cost[0] = 0;
  let pairs = 0;
  for (let i = 1; i < points.length; i++) {
    const to = points[i]!;
    for (let j = i - 1; j >= 0; j--) {
      if (++pairs > maxPairs) return;
      const from = points[j]!;
      const filled = to.used - from.x;
      if (filled > width) break;
      if (filled <= 0 || !Number.isFinite(cost[j])) continue;
      const slack = (width - filled) / width;
      const last = i === points.length - 1;
      const badness = last ? (filled < width * 0.2 ? 18 : 0) : 100 * slack ** 3;
      const score = cost[j]! + (10 + badness) ** 2;
      if (score < cost[i]!) {
        previous[i] = j;
        cost[i] = score;
      }
    }
    if (!Number.isFinite(cost[i])) return;
  }
  const lines: Line[] = [];
  for (let i = points.length - 1; i > 0; i = previous[i]!) {
    const from = points[previous[i]!]!,
      to = points[i]!;
    lines.push({start: from.at, end: to.end, width: to.used - from.x});
  }
  return lines.reverse();
}

export function paragraphLines(text: string, width: number, streaming = false) {
  const lines: Line[] = [];
  let start = 0;
  for (const part of text.split("\n")) {
    const size = stringWidth(part);
    const fits = size <= width;
    const balanced =
      !fits && !streaming && part.length <= 4096 && width >= 8 && width <= 400 && text.length <= 8192;
    const rows = fits
      ? [{start: 0, end: part.length, width: size}]
      : (balanced && optimal(part, width)) || fastLines(part, width);
    for (const row of rows) lines.push({...row, start: start + row.start, end: start + row.end});
    start += part.length + 1;
  }
  return lines;
}

// Store only break offsets, independent of color/style. The lexer owns the
// lifetime of the token. Do not retain past widths or growing stream chunks.
const cached = new WeakMap<object, {width: number; revision: number; text: string; lines: Line[]}>();
export function paragraphLayout(token: object, cell: TableCell, width: number, streaming: boolean) {
  const item = cached.get(token);
  if (!streaming && item?.width === width && item.revision === terminalWidthRevision && item.text === cell.text) {
    return paintLines(cell, item.lines);
  }
  const lines = paragraphLines(cell.text, width, streaming);
  if (!streaming && lines.length <= 128 && cell.text.length <= 4096) {
    cached.set(token, {width, revision: terminalWidthRevision, text: cell.text, lines});
  }
  return paintLines(cell, lines);
}
