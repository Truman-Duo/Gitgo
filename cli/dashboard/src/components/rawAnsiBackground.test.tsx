import React from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import chalk from "chalk";
import {Box, RawAnsi, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";

test("raw rows inherit a message background around explicit span backgrounds and across lines", async () => {
  const previous = chalk.level;
  chalk.level = 3;
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = 4; stdout.rows = 2;
  const stderr: any = new PassThrough(); stdout.on("data", () => {});
  const line = "A\x1b[48;2;170;187;204mB\x1b[49mC";
  const root = renderSync(<Box width={4} backgroundColor="#123456"><RawAnsi lines={[line, line]} width={4}/></Box>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    const ink: any = instances.get(stdout);
    for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) {
      const codes = ink.stylePool.get(cellAt(ink.frontFrame.screen, x, y)!.styleId)
        .map((style: any) => style.code).join("");
      expect(codes).toContain(x === 1 ? "\x1b[48;2;170;187;204m" : "\x1b[48;2;18;52;86m");
    }
  } finally {
    root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); chalk.level = previous;
  }
});
