import {useEffect, useMemo, useState} from "react";
import {initWasm, Resvg} from "@resvg/resvg-wasm";
import {svgWasmBase64} from "./svgAssets.macro.ts" with {type: "macro"};
import type {Raster} from "@anthropic/ink";
import {colors} from "../theme/index.js";

export type SvgScene = {svg: string; width: number; height: number; ink?: string};
let initializing: Promise<void> | undefined;
export function initializeSvgRenderer() {
  return initializing ??= initWasm(Buffer.from(svgWasmBase64(), "base64"));
}

const channel = (hex: string) => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
const background = channel(colors.graph.background);
const palette = [colors.graph.background, colors.graph.background, ...[...colors.graph.lanes, colors.graph.inactive, colors.graph.selected]
  .flatMap(color => {const rgb = channel(color); return Array.from({length: 28}, (_, index) => "#" + rgb.map((value, axis) =>
    Math.round(background[axis]! + (value - background[axis]!) * (index + 1) / 28).toString(16).padStart(2, "0")).join(""));})];
const rgbPalette = palette.map(channel);

/** Keyboard focus changes the foreground without a rerasterization. */
export function outlinePalette(ink: string) {
  const rgb = channel(ink);
  return Array.from({length: 32}, (_, n) => "#" + rgb.map((value, axis) =>
    Math.round(background[axis]! + (value - background[axis]!) * n / 31).toString(16).padStart(2, "0")).join(""));
}

/** One ink for outlines. Integrate subpixel coverage before the terminal
 * scales the cell. A small edge correction keeps single-pixel strokes distinct.
 * Multicolor publish graphs use their original palette below. */
function inkRaster(scene: SvgScene, rgba: Uint8Array, zoom: number): Raster {
  const {width, height} = scene;
  const shades = outlinePalette(scene.ink!);
  const coverage = new Float32Array(width * height);
  const pixels = new Uint8Array(coverage.length);
  for (let i = 0; i < pixels.length; i++) {
    const x = (i % width) * zoom, y = Math.floor(i / width) * zoom;
    let alpha = 0;
    for (let dy = 0; dy < zoom; dy++) for (let dx = 0; dx < zoom; dx++)
      alpha += rgba[((y + dy) * width * zoom + x + dx) * 4 + 3]!;
    coverage[i] = alpha / (255 * zoom * zoom);
  }
  for (let i = 0; i < pixels.length; i++) {
    const v = coverage[i]!;
    if (v === 0) continue;
    const edge = 4 * v - (i % width ? coverage[i - 1]! : 0) - ((i + 1) % width ? coverage[i + 1]! : 0)
      - (coverage[i - width] ?? 0) - (coverage[i + width] ?? 0);
    // Preserve partial coverage on the outside of fine diagonals. A bare
    // sharpening filter can erase these samples before the terminal scales them.
    const coverageAfterSharpening = Math.min(1, Math.max(.7 * v, v + .08 * edge));
    pixels[i] = Math.round(31 * Math.pow(coverageAfterSharpening, .78));
  }
  return {width, height, pixels, palette: shades, clipRows: true};
}

/** SVG is generated internally from numeric geometry. No repository text, URLs or fonts enter the renderer. */
export function renderSvgRaster(scene: SvgScene): Raster {
  if (!Number.isInteger(scene.width) || !Number.isInteger(scene.height) || scene.width < 1 || scene.height < 1
    || (scene.ink !== undefined && !/^#[0-9a-f]{6}$/i.test(scene.ink))
    || scene.width > 2048 || scene.height > 1024 || scene.width * scene.height > 524288 || scene.svg.length > 262144
    || /<(?:image|text|foreignObject|script)\b|(?:href|url\s*\()/i.test(scene.svg)) throw Error("INVALID_GRAPH_SVG");
  // Oversampling must stay inside the same renderer allocation ceiling.
  const zoom = scene.ink ? Math.min(3, Math.floor(Math.min(2048 / scene.width, 1024 / scene.height,
    Math.sqrt(524288 / (scene.width * scene.height))))) : 1;
  const resvg = new Resvg(scene.svg, {font: {loadSystemFonts: false}, shapeRendering: 2,
    ...(zoom > 1 ? {fitTo: {mode: "zoom" as const, value: zoom}} : {})});
  let rendered: ReturnType<typeof resvg.render> | undefined;
  try {
    rendered = resvg.render();
    if (rendered.width !== scene.width * zoom || rendered.height !== scene.height * zoom) throw Error("GRAPH_SVG_SIZE_MISMATCH");
    if (scene.ink) return inkRaster(scene, rendered.pixels, zoom);
    const rgba = rendered.pixels, pixels = new Uint8Array(scene.width * scene.height), cache = new Map<number, number>();
    for (let index = 0; index < pixels.length; index++) {
      const offset = index * 4, alpha = rgba[offset + 3]! / 255;
      if (alpha < .01) continue;
      // resvg exposes premultiplied RGBA. Applying alpha again would darken thin edges.
      const rgb = [0, 1, 2].map(axis => Math.round(rgba[offset + axis]! + background[axis]! * (1 - alpha)));
      const key = rgb[0]! * 65536 + rgb[1]! * 256 + rgb[2]!;
      let nearest = cache.get(key);
      if (nearest === undefined) {
        let distance = Infinity; nearest = 1;
        for (let color = 1; color < rgbPalette.length; color++) {
          const candidate = rgbPalette[color]!, next = (rgb[0]! - candidate[0]!) ** 2 + (rgb[1]! - candidate[1]!) ** 2 + (rgb[2]! - candidate[2]!) ** 2;
          if (next < distance) {distance = next; nearest = color;}
        }
        cache.set(key, nearest);
      }
      pixels[index] = nearest;
    }
    return {width: scene.width, height: scene.height, palette, pixels};
  } finally {rendered?.free(); resvg.free();}
}

export function useSvgRaster(scene: SvgScene | null) {
  const [state, setState] = useState<{ready: boolean; error: string}>({ready: false, error: ""});
  const enabled = !!scene;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void initializeSvgRenderer().then(() => {if (active) setState({ready: true, error: ""});},
      () => {if (active) setState({ready: false, error: "SVG_RENDERER_UNAVAILABLE"});});
    return () => {active = false;};
  }, [enabled]);
  return useMemo(() => {
    if (!scene || !state.ready) return {image: null, error: state.error};
    try {return {image: renderSvgRaster(scene), error: ""};}
    catch {return {image: null, error: "GRAPH_SVG_RENDER_FAILED"};}
  }, [scene, state]);
}
