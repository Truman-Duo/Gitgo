// Component-only diagnostic. This is not visible-terminal input/scroll latency.
// Run the identical script at base and head with the same Bun and dependencies.
import React from "react";
import {PassThrough} from "node:stream";
import chalk from "chalk";
import {Box, renderSync} from "@anthropic/ink";
import instances from "../vendor/ink/src/core/instances.js";
import {StreamingMarkdownText} from "../src/components/MarkdownText.js";

chalk.level = 3;
const sample = "| Record | Rule | Result | Evidence |\n|---|---|---|---|\n" +
  Array.from({length: 24}, (_, i) => `| **R${i}** | 使用 \`actualEnd\` 中文é👩‍💻 | ${"readable content ".repeat(3)} | [test](https://example.test/${i}) |`).join("\n") + "\n\n";
const summary = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {samples: values.length, p50Ms: +sorted[Math.floor(sorted.length * .5)]!.toFixed(2), p95Ms: +sorted[Math.ceil(sorted.length * .95) - 1]!.toFixed(2)};
};
const results = [];
for (const width of [80, 24]) {
  const mount: number[] = [], update: number[] = [];
  for (let run = 0; run < 25; run++) {
    const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
    stdin.ref = () => stdin; stdin.unref = () => stdin;
    const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = width; stdout.rows = 40;
    const stderr: any = new PassThrough(); stdout.on("data", () => {});
    const draw = (tail: string) => <Box width={width}><StreamingMarkdownText content={sample + tail} width={width}/></Box>;
    const start = performance.now();
    const root = renderSync(draw("Streaming"), {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
    const ink: any = instances.get(stdout);
    ink.onRender();
    const mounted = performance.now() - start;
    const next = performance.now();
    root.rerender(draw("Streaming with an appended fragment"));
    ink.onRender();
    const updated = performance.now() - next;
    // Five warm-up runs, then twenty measured runs. No wall-clock sleeps in metrics.
    if (run >= 5) { mount.push(mounted); update.push(updated); }
    root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  results.push({width, rows: 24, mountAndForcedPaint: summary(mount), appendAndForcedPaint: summary(update)});
}
console.log(JSON.stringify({runtime: Bun.version, platform: process.platform, sampleBytes: Buffer.byteLength(sample), results}, null, 2));
