import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {deflateSync} from "node:zlib";

/** Build-time only: embed the pinned WASM bytes in Bun and Node bundles alike. */
export function svgWasmBase64() {
  return readFileSync(createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm")).toString("base64");
}

/** Only ship numeric path data. No TeX toolchain is used for a normal build. */
export function mathOutlines() {
  const directory = new URL("../../vendor/gitgo-math/", import.meta.url);
  const read = (file: string) => readFileSync(new URL(file, directory), "utf8").replace(/\r\n/g, "\n");
  const glyphs = JSON.parse(read("outlines.json"));
  for (const entry of Object.values(glyphs)) {
    if (!Array.isArray(entry) || entry.length !== 6 || !entry.slice(0, 5).every(Number.isFinite)
      || typeof entry[5] !== "string" || !/^[0-9., ASMCLHVQZtsclvhqz-]+$/.test(entry[5]))
      throw new Error("Invalid local math outline");
  }
  const data = {credit: read("README.md").split("\n\n")[1], license: read("GUST-FONT-LICENSE.txt"), glyphs};
  return deflateSync(JSON.stringify(data), {level: 9}).toString("base64");
}
