import type {DOMElement} from './dom.js';
import {placedLayout, type CachedLayout} from './node-cache.js';

export type Raster = Readonly<{width: number; height: number; palette: readonly string[]; pixels: Uint8Array; clipRows?: boolean}>;
export type PositionedRaster = {x: number; y: number; columns: number; rows: number; image: Raster};
const encoded = new WeakMap<Raster, string>();
export function validRaster(image: Raster): boolean {
  return Number.isInteger(image?.width) && Number.isInteger(image?.height) && image.width > 0 && image.height > 0
    && image.width <= 2048 && image.height <= 1024 && image.width * image.height <= 524288
    && image.pixels instanceof Uint8Array && image.pixels.length === image.width * image.height
    && image.palette.length > 0 && image.palette.length <= 256 && image.palette.every(color => /^#[0-9a-f]{6}$/i.test(color))
    && image.pixels.every(pixel => pixel < image.palette.length);
}
/** Only bounded pixel data is accepted. No externally supplied escape strings. Index 0 is transparent. */
export function encodeSixel(image: Raster): string {
  const cached = encoded.get(image); if (cached) return cached;
  if (!validRaster(image)) throw Error('INVALID_TERMINAL_RASTER');
  const out = [`\x1bP0;1;0q"1;1;${image.width};${image.height}`];
  image.palette.forEach((color, index) => {
    const channels = [1, 3, 5].map(offset => Math.round(parseInt(color.slice(offset, offset + 2), 16) * 100 / 255));
    out.push(`#${index};2;${channels.join(';')}`);
  });
  for (let y = 0; y < image.height; y += 6) {
    const planes = new Map<number, Uint8Array>();
    for (let bit = 0; bit < 6 && y + bit < image.height; bit++) for (let x = 0; x < image.width; x++) {
      const color = image.pixels[(y + bit) * image.width + x]!;
      if (!color) continue;
      let plane = planes.get(color);
      if (!plane) {plane = new Uint8Array(image.width); planes.set(color, plane);}
      plane[x] |= 1 << bit;
    }
    for (const [color, plane] of planes) {
      let line = '';
      for (const mask of plane) line += String.fromCharCode(63 + mask);
      line = line.replace(/\?+$/, '');
      if (line) out.push(`#${color}`, line.replace(/(.)\1{3,}/g, run => `!${run.length}${run[0]}`), '$');
    }
    out.push('-');
  }
  out.push('\x1b\\'); const value = out.join(''); encoded.set(image, value); return value;
}

// Keep at most one edge fragment per original. Reusing it avoids re-encoding
// identical rows on every unrelated cursor or progress tick.
const edges = new WeakMap<Raster, Raster & {offset: number}>();
function visibleRows(image: Raster, offset: number, height: number): Raster {
  if (!offset && height === image.height) return image;
  const cached = edges.get(image);
  if (cached?.offset === offset && cached.height === height) return cached;
  const pixels = image.pixels.subarray(offset * image.width, (offset + height) * image.width);
  const slice = {...image, pixels, height, offset};
  edges.set(image, slice);
  return slice;
}

/** Paged graphics stay whole. Row-aligned flowing graphics may only draw
 * their intersection with the painted scroll view, never over the footer. */
export function collectRasters(root: DOMElement, columns: number, rows: number): PositionedRaster[] {
  const result: PositionedRaster[] = [];
  let fixed = 0;
  type Clip = {left: number; top: number; right: number; bottom: number};
  const visit = (node: DOMElement, parent: CachedLayout | undefined, inScroll: boolean, clip: Clip) => {
    if (node.style.display === 'none' || node.isHidden) return;
    const rect = placedLayout(node, parent);
    const viewport = node.scrollViewportHeight;
    const scrolling = inScroll || viewport !== undefined;
    let bounds = clip;
    if (rect && (node.style.overflow === 'hidden' || viewport !== undefined)) {
      const top = viewport === undefined ? rect.y : node.scrollViewportTop ?? rect.y;
      bounds = {left: Math.max(clip.left, rect.x), top: Math.max(clip.top, top),
        right: Math.min(clip.right, rect.x + rect.width), bottom: Math.min(clip.bottom, top + (viewport ?? rect.height))};
      if (bounds.left >= bounds.right || bounds.top >= bounds.bottom) return;
    }
    const image = node.attributes.terminalRaster as Raster | undefined;
    if (image && rect && rect.width > 0 && rect.height > 0 && rect.x >= bounds.left
      && rect.x + rect.width <= bounds.right && rect.y < bounds.bottom && rect.y + rect.height > bounds.top
      && validRaster(image)) {
      const y = Math.max(rect.y, bounds.top), height = Math.min(rect.y + rect.height, bounds.bottom) - y;
      if (image.clipRows && image.height % rect.height === 0 && image.width % rect.width === 0) {
        const pitch = image.height / rect.height;
        result.push({x: rect.x, y, columns: rect.width, rows: height, image: visibleRows(image, (y - rect.y) * pitch, height * pitch)});
      } else if (!scrolling && fixed < 2 && height === rect.height) {
        fixed++;
        result.push({x: Math.floor(rect.x), y: Math.floor(y), columns: Math.floor(rect.width), rows: Math.floor(height), image});
      }
    }
    for (const child of node.childNodes) if (child.nodeName !== '#text') visit(child as DOMElement, rect, scrolling, bounds);
  };
  visit(root, undefined, false, {left: 0, top: 0, right: columns, bottom: rows});
  return result;
}
export function sameRasters(a: readonly PositionedRaster[] = [], b: readonly PositionedRaster[] = []): boolean {
  return a.length === b.length && a.every((value, index) => {
    const next = b[index]!;
    return value.image === next.image && value.x === next.x && value.y === next.y && value.columns === next.columns && value.rows === next.rows;
  });
}
export function clearRasters(images: readonly PositionedRaster[], columns: number, rows: number): string {
  let output = '\x1b[0m';
  for (const image of images) for (let row = image.y; row < Math.min(rows, image.y + image.rows); row++)
    output += `\x1b[${row + 1};${image.x + 1}H` + ' '.repeat(Math.max(0, Math.min(image.columns, columns - image.x)));
  return output + '\x1b[H';
}
