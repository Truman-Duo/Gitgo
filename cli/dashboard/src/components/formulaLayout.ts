import {inflateSync} from "node:zlib";
import {mathOutlines} from "../ui/svgAssets.macro.ts" with {type: "macro"};
import type {SvgScene} from "../ui/svgRaster.js";
import type {GraphicsCapability} from "../ui/terminalGraphics.js";
import {type MathLayout, parseMath} from "./markdownMath.js";

// Latin Modern Math uses 1000 units/em. Outlines are fixed local geometry.
// A token can select an outline, never supply XML, a font name, or a URL.
type Glyph = [advance: number, left: number, bottom: number, right: number, top: number, path: string];
type Kind = "ord" | "rel" | "op" | "bin" | "open" | "close" | "space" | "limit" | "integral";
type Box = {width: number; above: number; below: number; paths: string; kind: Kind};
const empty: Box = {width: 0, above: 0, below: 0, paths: "", kind: "space"};
let outlines: Record<string, Glyph> | undefined;

function glyph(key: string, kind: Kind = "ord"): Box {
  if (!outlines) {
    const bytes = inflateSync(Buffer.from(mathOutlines(), "base64"), {maxOutputLength: 320000});
    outlines = JSON.parse(bytes.toString("utf8")).glyphs;
  }
  if (!outlines || !Object.hasOwn(outlines, key)) throw new RangeError("No outline");
  const [advance, left, bottom, right, above, d] = outlines[key]!;
  const shift = Math.max(0, -left);
  return {
    width: Math.max(right, advance) + shift, above, below: -bottom, kind,
    paths: '<path transform="translate(' + shift + ' -1750)" d="' + d + '"/>',
  };
}

function place(box: Box, x: number, y: number, scale = 1) {
  return '<g transform="translate(' + Math.round(x) + " " + Math.round(y) + ")" +
    (scale === 1 ? "" : " scale(" + scale + ")") + '">' + box.paths + "</g>";
}
function smaller(box: Box): Box {
  return {...box, width: box.width * .7, above: box.above * .7, below: box.below * .7, paths: place(box, 0, 0, .7)};
}
function classify(c: string): Kind {
  if ("=<>≤≥≈≠∈∉→".includes(c)) return "rel";
  if ("+-−±×÷·".includes(c)) return "bin";
  if ("([{".includes(c)) return "open";
  if (")]}".includes(c)) return "close";
  return "ord";
}
function variable(c: string) {
  if (c === "h") return "ℎ";
  if (c === "-") return "−";
  if (/^[A-Z]$/.test(c)) return String.fromCodePoint(0x1d434 + c.charCodeAt(0) - 65);
  if (/^[a-z]$/.test(c)) return String.fromCodePoint(0x1d44e + c.charCodeAt(0) - 97);
  if (/^[α-ω]$/.test(c)) return String.fromCodePoint(0x1d6fc + c.charCodeAt(0) - 945);
  return c;
}

function atom(value: string, command?: string): Box {
  if (/^ +$/.test(value)) return {...empty, width: command === "quad" ? 1000 : command === "qquad" ? 2000 : 166};
  if (value === "∑" || value === "∏") return glyph(value === "∑" ? "summation.v1" : "product.v1", "limit");
  if (value === "∫") return glyph("integral.v1", "integral");
  if (/^[a-z]{2,}$/.test(value)) return {...row(Array.from(value, c => glyph(c))), kind: "op"};
  return glyph(variable(value), classify(value));
}

function row(items: Box[]): Box {
  if (items.length === 1) return items[0]!;
  let width = 0, above = 0, below = 0, paths = "", previous: Kind | undefined;
  for (const item of items) {
    const current = item.kind;
    const unary = current === "bin" && (!previous || ["open", "rel", "bin", "op"].includes(previous));
    if (previous && previous !== "space" && current !== "space" && previous !== "open" && current !== "close") {
      if (previous === "rel" || current === "rel") width += 277;
      else if (previous === "bin" || (current === "bin" && !unary)) width += 222;
      else if (previous === "op" || previous === "limit" || previous === "integral") width += 166;
    }
    paths += place(item, width, 0);
    width += item.width;
    above = Math.max(above, item.above);
    below = Math.max(below, item.below);
    previous = unary ? "ord" : current;
    if (width > 160000 || paths.length > 260000) throw new RangeError("Oversized row");
  }
  return {width, above, below, paths, kind: "ord"};
}

// Display shifts, limits, axis (250) and rule thickness (40) use the font's MATH metrics.
function fraction(top: Box, bottom: Box): Box {
  const width = Math.max(top.width, bottom.width) + 216;
  const up = Math.max(677, 250 + 20 + 120 + top.below);
  const down = Math.max(686, bottom.above - 250 + 20 + 120);
  const paths = place(top, (width - top.width) / 2, -up) + place(bottom, (width - bottom.width) / 2, down) +
    '<rect x="60" y="-270" width="' + (width - 120) + '" height="40"/>';
  return {width, above: up + top.above, below: down + bottom.below, paths, kind: "ord"};
}

function root(body: Box): Box {
  const need = body.above + body.below + 188;
  let sign: Box | undefined;
  for (const name of ["√", "radical.v1", "radical.v2", "radical.v3", "radical.v4"]) {
    const candidate = glyph(name);
    if (candidate.above + candidate.below >= need) {sign = candidate; break;}
  }
  if (!sign) throw new RangeError("Radical exceeds available sizes");
  const above = body.above + 188 + (sign.above + sign.below - need) / 2;
  const paths = place(sign, 0, sign.above - above) + place(body, sign.width + 30, 0) +
    '<rect x="' + (sign.width - 22) + '" y="' + Math.round(-above) + '" width="' + (body.width + 112) + '" height="40"/>';
  return {width: sign.width + body.width + 90, above, below: sign.above + sign.below - above, paths, kind: "ord"};
}

function scripts(base: Box, lower?: Box, upper?: Box): Box {
  const sub = lower && smaller(lower), sup = upper && smaller(upper);
  let {width, above, below, paths, kind} = base;
  if (kind === "limit") {
    width = Math.max(width, sub?.width ?? 0, sup?.width ?? 0);
    paths = place(base, (width - base.width) / 2, 0);
    if (sup) {
      above += 200 + sup.below;
      paths += place(sup, (width - sup.width) / 2, -above);
      above += sup.above;
    }
    if (sub) {
      below += 167 + sub.above;
      paths += place(sub, (width - sub.width) / 2, below);
      below += sub.below;
    }
  } else {
    const up = Math.max(363, above - 250, 108 + (sup?.below ?? 0));
    const down = Math.max(247, below + 150, (sub?.above ?? 0) - 344, sup && sub ? 160 + sup.below + sub.above - up : 0);
    if (sup) {
      paths += place(sup, base.width + 20, -up);
      above = Math.max(above, up + sup.above);
      width = Math.max(width, base.width + sup.width + 56);
    }
    if (sub) {
      const x = kind === "integral" ? base.width * .52 : base.width + 20;
      paths += place(sub, x, down);
      below = Math.max(below, down + sub.below);
      width = Math.max(width, x + sub.width + 56);
    }
  }
  return {width, above, below, paths, kind};
}

const layout: MathLayout<Box> = {
  atom, row, fraction, root, scripts,
  // Keep the existing cell-aligned matrix reader until stretchy delimiters are supported.
  matrix() {throw new RangeError("Use the text matrix");},
};

export function formulaScene(source: string, columns: number, cap: GraphicsCapability, color: string): SvgScene | null {
  if (!cap.sixel || !/^#[0-9a-f]{6}$/i.test(color) || columns < 1) return null;
  const box = parseMath(source, layout);
  if (!box?.paths || box.above + box.below <= 0 || box.paths.length > 260000) return null;
  const {cellWidth, cellHeight} = cap;
  const scale = cellHeight * 1.46 / 1000;
  const width = Math.ceil((box.width * scale + 6) / cellWidth) * cellWidth;
  const height = Math.ceil(((box.above + box.below) * scale + 6) / cellHeight) * cellHeight;
  // Never shrink a long expression into an unreadable thumbnail. Retain the paged text reader.
  if (width > columns * cellWidth || width > 2048 || height > 1024 || width * height > 524288) return null;
  const baseline = (height + (box.above - box.below) * scale) / 2;
  // Align the maths axis on a physical pixel centre (even rules straddle two pixels).
  const axis = 250 * scale, inset = Math.round(40 * scale) % 2 ? .5 : 0;
  const y = Math.round(baseline - axis - inset) + inset + axis;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '"><g fill="#fff" transform="translate(3 ' + y + ") scale(" + scale + ')">' + box.paths + "</g></svg>";
  return {width, height, svg, ink: color};
}
