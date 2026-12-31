import {expect, test} from "bun:test";
import {formulaScene} from "./formulaLayout.js";
import {layoutMath} from "./markdownMath.js";
import {initializeSvgRenderer, renderSvgRaster} from "../ui/svgRaster.js";
import {graphicsCapability} from "../../vendor/ink/src/hooks/use-terminal-graphics.js";
import {collectRasters, encodeSixel, validRaster, type Raster} from "../../vendor/ink/src/core/raster.js";
import {nodeCache} from "../../vendor/ink/src/core/node-cache.js";
import type {DOMElement} from "@anthropic/ink";

const terminal = graphicsCapability([61, 4, 6], 10, 20);
const ink = "#f0f0f0";
const equations = [
  "x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}",
  "\\sum_{i=1}^{n} i=\\frac{n(n+1)}{2}",
  "\\mathbb{E}[X]=\\int_{-\\infty}^{\\infty} x f(x)\\,dx",
  "P=\\frac{\\alpha+\\beta}{1+\\sigma^2}",
  "\\mathbb{R}\\ni a",
];

test("display equations have their own local outlines, clipped to integral cells at the reported resolution", async () => {
  await initializeSvgRenderer();
  for (const [cw, ch] of [[10, 20], [8, 16], [14, 28], [24, 48]]) {
    const cap = graphicsCapability([61,4], cw, ch);
    for (const formula of equations.slice(0,4)) {
      const scene = formulaScene(formula, 72, cap, ink)!;
      expect(scene.width % cap.cellWidth).toBe(0);
      expect(scene.height % cap.cellHeight).toBe(0);
      expect(scene.svg).not.toMatch(/<text|<image|<script|href|url\(/i);
      const raster = renderSvgRaster(scene);
      expect(validRaster(raster)).toBe(true);
      expect(raster.clipRows).toBe(true);
      expect(raster.palette.at(-1)).toBe(ink);
      expect(raster.pixels.includes(31)).toBe(true);
      expect(new Set(raster.pixels).size).toBeGreaterThan(15);
      expect(encodeSixel(raster)).toStartWith("\x1bP0;1;0q");
    }
  }
});

test("thin antialiased edges survive beside a fully covered stroke", async () => {
  await initializeSvgRenderer();
  const raster = renderSvgRaster({
    width: 12, height: 6, ink,
    svg: '<svg width="12" height="6" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="2.94" y="0" width="1.12" height="6" fill="white"/></svg>',
  });
  const row = raster.pixels.slice(24, 36);
  expect(row[1]).toBe(0);
  expect(row[2]).toBeGreaterThan(0);
  expect(row[3]).toBe(31);
  expect(row[4]).toBeGreaterThan(0);
  expect(row[5]).toBe(0);
});

test("unavailable graphics, unrecognized notation, streams and very wide equations use the text reader", () => {
  expect(formulaScene(equations[0]!, 5, terminal, ink)).toBeNull();
  expect(formulaScene(equations[0]!, 80, graphicsCapability(), ink)).toBeNull();
  for (const text of ["", "\\frac{1}{", "x_1_2", "\\input{a}", "x".repeat(1300),
    "\\includegraphics{file:///test}", "\\def\\x{1}", "x\x1b[0m", "\\sqrt[3]{x}", equations[4]!]) {
    expect(formulaScene(text, 80, terminal, ink)).toBeNull();
  }
  expect(layoutMath(equations[2]!, true)?.lines.join("")).toContain("𝔼");
  expect(layoutMath("n_0+x^2", false)?.lines).toEqual(["n₀+x²"]);
  const scene = formulaScene("<script>", 80, terminal, ink);
  expect(scene?.svg ?? "").not.toContain("<script>");
});

function node(y: number, rows: number, image?: Raster): DOMElement {
  const value = {nodeName:"ink-box", style:{}, childNodes:[], attributes:{terminalRaster:image}} as unknown as DOMElement;
  nodeCache.set(value, {x:0, y, top:y, width:2, height:rows});
  return value;
}

test("a scrolling chat shows all visible formulas; first and last are sliced at viewport rows only", () => {
  const root = node(0, 20), list = node(3, 7), inner = node(-1, 12);
  root.childNodes.push(list);
  list.scrollViewportTop = 3;
  list.scrollViewportHeight = 7;
  list.childNodes.push(inner);
  const image: Raster = {width:4, height:6, palette:["#000000","#ffffff"], pixels:new Uint8Array(24),clipRows:true};
  image.pixels.fill(1, 8);
  for (const y of [0, 3, 6, 9]) inner.childNodes.push(node(y,3,image));
  const visible = () => collectRasters(root, 10, 20);
  const result = visible();
  expect(result.map(v => [v.y,v.rows,v.image.height])).toEqual([[3,2,4],[5,3,6],[8,2,4]]);
  expect(result[0]!.image.pixels.every(p => p === 1)).toBe(true);
  expect(result[2]!.image.pixels[0]).toBe(0);
  // A blit only moves the cached wrapper. Descendant positions must follow it.
  nodeCache.set(inner, {x:0, y:-1, top:-4, width:2, height:12});
  expect(visible().map(v => [v.y,v.rows])).toEqual([[3,2],[5,3],[8,2]]);
  list.isHidden = true;
  expect(visible()).toHaveLength(0);
});
