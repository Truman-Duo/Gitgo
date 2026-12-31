import React, {createRef} from "react";
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import stripAnsi from "strip-ansi";
import chalk from "chalk";
import { Box, ScrollBox, renderSync, type ScrollBoxHandle } from "@anthropic/ink";
import { MarkdownText, StreamingMarkdownText } from "./MarkdownText.js";
import {displayWidth} from "../theme/typography.js";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";

async function renderMarkdown(content: string, width: number, dimColor = false, streaming = false, raw = false, inspect?: (ink: any) => void, background = false): Promise<string> {
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = width; stdout.rows = 80;
  const stderr: any = new PassThrough();
  let output = "";
  stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const Component = streaming ? StreamingMarkdownText : MarkdownText;
  const root = renderSync(
    <Box width={width} backgroundColor={background ? "#123456" : undefined}><Component content={content} width={width} dimColor={dimColor}/></Box>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false},
  );
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    const screen = (instances.get(stdout) as any).frontFrame.screen;
    inspect?.(instances.get(stdout));
    const frame = Array.from({length: screen.height}, (_, y) =>
      Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("").trimEnd(),
    ).join("\n");
    return raw ? output : frame;
  } finally { root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
}

// Inspect emitted terminal foregrounds, rather than asserting component props
// or stripping away the very color contract this regression protects.
function foregroundAt(output: string, needle: string): string | undefined {
  let foreground: string | undefined;
  let plain = "";
  const foregrounds: (string | undefined)[] = [];
  for (const part of output.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      const codes = part.slice(2, -1).split(";").map(Number);
      for (let index = 0; index < codes.length; index++) {
        if (codes[index] === 0 || codes[index] === 39) foreground = undefined;
        if (codes[index] === 38 && codes[index + 1] === 2) {
          foreground = codes.slice(index + 2, index + 5).join(",");
          index += 4;
        }
      }
    } else {
      const text = stripAnsi(part);
      plain += text;
      foregrounds.push(...Array.from({length: text.length}, () => foreground));
    }
  }
  const offset = plain.indexOf(needle);
  expect(offset).toBeGreaterThanOrEqual(0);
  return foregrounds[offset];
}

const chineseTable = [
  "| 项目 | 数据 |",
  "| --- | --- |",
  "| 型号 | be quiet! Dark Rock Pro 5 |",
  "| 总高度 | 168 毫米，安装前应核对机箱限高 |",
  "| 兼容性 | 支持主流桌面平台并需检查内存净空 |",
].join("\n");

test("task markers stay with their text in live and completed checklists", async()=>{
  for(const live of [false,true]){
    const output=await renderMarkdown("- [ ] 不足时不占位\n- [x] **Export** all\n  - [ ] Empty shelf\n- Regular list",60,false,live);
    expect(output).toContain("[ ] 不足时不占位");
    expect(output).toContain("[x] Export all");
    expect(output).toContain("[ ] Empty shelf");
    expect(output).toContain("• Regular list");
    expect(output).not.toContain("• [");
  }
});

describe("terminal markdown tables", () => {
  test("very narrow views retain every header and record even below the minimum grid width",async()=>{
    const source="| ID | B | C |\n|---|---|---|\n| 甲 | 乙 | 丙 |\n| 丁 | 戊 | 己 |";
    for(const width of [2,4,6]){
      const frame=await renderMarkdown(source,width);
      expect(frame.replace(/[─\s]/g,"")).toBe("ID甲B乙C丙ID丁B戊C己");
      for(const line of frame.split("\n"))expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("screen retains accents, skin tone and joined emoji across style changes", async () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      const source = "| Key | Styled |\n|---|---|\n| x | **e**́ **🤝**🏽 `👩`‍💻 |";
      for (const width of [42, 13]) {
        const frame = await renderMarkdown(source, width);
        for (const cluster of ["é", "🤝🏽", "👩‍💻"]) expect(frame).toContain(cluster);
      }
    } finally { chalk.level = previous; }
  });

  test("table cells and rules inherit the surrounding message background", async () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      await renderMarkdown("| Key | Value |\n|---|---|\n| **R** | `CODE` |", 32, false, false, false, ink => {
        const screen = ink.frontFrame.screen;
        for (let y = 0; y < screen.height; y++) for (let x = 0; x < 32; x++) {
          const cell = cellAt(screen, x, y)!;
          const codes = ink.stylePool.get(cell.styleId).map((s: any) => s.code).join("");
          expect(codes).toContain("\x1b[48;2;18;52;86m");
        }
      }, true);
    } finally {chalk.level = previous;}
  });

  test("prewrapped styled rows remain complete when clipped and scrolled by the outer viewport", async () => {
    const source = "| Key | Value |\n|---|---|\n" + Array.from({length: 12}, (_, i) =>
      `| **R${i}** | \`a\tb\` 中文👩‍💻 |`).join("\n");
    const expected = (await renderMarkdown(source, 32)).split("\n");
    const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
    stdin.ref = () => stdin; stdin.unref = () => stdin;
    const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 32; stdout.rows = 6;
    const stderr: any = new PassThrough(); stdout.on("data", () => {});
    const scroll = createRef<ScrollBoxHandle>();
    const root = renderSync(<Box width={32} height={6}><ScrollBox ref={scroll} flexDirection="column">
      <MarkdownText content={source} width={32}/>
    </ScrollBox></Box>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
    const settle = () => new Promise(resolve => setTimeout(resolve, 40));
    try {
      await settle();
      for (const offset of [0, 3, expected.length - 6, 0]) {
        scroll.current!.scrollTo(offset);
        await settle();
        const screen = (instances.get(stdout) as any).frontFrame.screen;
        const actual = Array.from({length: 6}, (_, y) => Array.from({length: screen.width}, (_, x) =>
          cellAt(screen, x, y)?.char ?? " ").join("").trimEnd());
        expect(actual).toEqual(expected.slice(offset, offset + 6));
      }
      expect(expected.some(line => line.includes("a    b"))).toBe(true);
      for (const line of expected) expect(displayWidth(line)).toBe(32);
    } finally {root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();}
  });

  test("separates logical rows rather than wrapped lines", async () => {
    const output = await renderMarkdown(chineseTable, 18);
    expect(output.split("\n").filter(line => line.startsWith("├"))).toHaveLength(3);
    const groups = output.split(/\n├[^\n]*\n/);
    expect(groups[1]).toContain("型号");
    const rowKey = (group: string) => group.split("\n").filter(line => line.startsWith("│")).map(line => line.split("│")[1]!.trim()).join("");
    expect(rowKey(groups[2]!)).toBe("总高度");
    expect(rowKey(groups[3]!)).toBe("兼容性");
    expect(groups[1]!.split("\n").length).toBeGreaterThan(1);
  });

  test("retains nested cell styles and link destinations in actual Ink cells", async () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      for (const streaming of [false, true]) {
        const source = "| Key | Value |\n|---|---|\n| Row | **BOLD *ITALIC*** `CODE` [LINK](https://e.test) ~~GONE~~ |";
        const output = await renderMarkdown(source, 80, false, streaming, true, ink => {
          const screen = ink.frontFrame.screen;
          const cells: {char: string; codes: string}[] = [];
          for (let y = 0; y < screen.height; y++) for (let x = 0; x < screen.width; x++) {
            const cell = cellAt(screen, x, y)!;
            cells.push({char: cell.char, codes: ink.stylePool.get(cell.styleId).map((s: any) => s.code).join("")});
          }
          const text = cells.map(cell => cell.char).join("");
          for (const [word, codes] of [["BOLD", [1]], ["ITALIC", [1, 3]], ["LINK", [4]], ["GONE", [9]]] as const) {
            const offset = text.indexOf(word);
            expect(offset).toBeGreaterThanOrEqual(0);
            for (const code of codes) expect(cells[offset]!.codes).toContain(`\x1b[${code}m`);
          }
        });
        expect(foregroundAt(output, "CODE")).toBe("203,168,127");
        expect(stripAnsi(output)).toContain("https://e.test");
      }
    } finally { chalk.level = previous; }
  });

  test("preserves GFM literals and complete graphemes across narrow styled cells", async () => {
    const source = "| Key | Value |\n|---|---|\n| A | **é👩‍💻中文** `a\\|b` \\*literal\\* |\n| B | [target](https://e.test/path) |";
    for (const width of [8, 18, 40]) {
      const output = await renderMarkdown(source, width);
      const cells = output.split("\n").filter(line => line.startsWith("│")).map(line => line.split("│").at(-2)!.trim()).join("");
      expect(cells).toContain("é👩‍💻中文");
      expect(cells).toContain("*literal*");
      expect(cells).toContain("https://e.test/path");
      expect(output).not.toContain("�");
      for (const line of output.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("matches completed frames as one mounted stream grows, completes, resets and resizes", async () => {
    const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
    stdin.ref = () => stdin; stdin.unref = () => stdin;
    const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 48; stdout.rows = 120;
    const stderr: any = new PassThrough(); stdout.on("data", () => {});
    const source = "Intro\n\n| Key | Value |\n|---|---|\n| One | **bold** `a\\|b` |\n| Two | [link](https://e.test) 中文👩‍💻 |\n\nAfter";
    const draw = (content: string, width: number, complete = false) => <Box width={width}>{complete
      ? <MarkdownText content={content} width={width}/>
      : <StreamingMarkdownText content={content} width={width}/>}</Box>;
    const root = renderSync(draw("", 48), {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
    try {
      const states = Array.from({length: Math.ceil(source.length / 11)}, (_, index) => ({content: source.slice(0, (index + 1) * 11), width: 48}));
      states.push(...[18, 8, 70, 48].map(width => ({content: source, width})), {content: "Replacement\n\n" + chineseTable, width: 48});
      for (const {content, width} of states) {
        stdout.columns = width; stdout.emit("resize");
        root.rerender(draw(content, width));
        await new Promise(resolve => setTimeout(resolve, 20));
        const screen = (instances.get(stdout) as any).frontFrame.screen;
        const frame = Array.from({length: screen.height}, (_, y) =>
          Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("").trimEnd(),
        ).join("\n");
        expect(frame).toBe(await renderMarkdown(content, width));
      }
      stdout.columns = 48; stdout.emit("resize");
      root.rerender(draw(source, 48, true));
      await new Promise(resolve => setTimeout(resolve, 20));
      const screen = (instances.get(stdout) as any).frontFrame.screen;
      const frame = Array.from({length: screen.height}, (_, y) =>
        Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("").trimEnd(),
      ).join("\n");
      expect(frame).toBe(await renderMarkdown(source, 48));
    } finally { root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  });

  test("uses the chat emphasis color for inline code in completed and streaming messages", async () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      for (const streaming of [false, true]) {
        const output = await renderMarkdown("Normal `HighlightedCode` text", 70, false, streaming, true);
        expect(foregroundAt(output, "HighlightedCode")).toBe("203,168,127");
        expect(foregroundAt(output, "Normal")).toBe("240,240,240");
      }
    } finally {
      chalk.level = previous;
    }
  });
  test("emits bright body and muted reasoning across nested Markdown and streaming blocks", async () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      const content = "# Heading\n\nPlain **Strong** *Emphasis* [Link](https://example.com)\n\n- ListItem\n\n| Label | Value |\n| --- | --- |\n| Row | TableCell |\n\nLastBlock";
      for (const streaming of [false, true]) {
        for (const muted of [false, true]) {
          const output = await renderMarkdown(content, 70, muted, streaming, true);
          for (const needle of ["Heading", "Plain", "Strong", "Emphasis", "Link", "ListItem", "TableCell", "LastBlock"]) {
            expect(foregroundAt(output, needle)).toBe(muted ? "168,168,168" : "240,240,240");
          }
        }
      }
    } finally {
      chalk.level = previous;
    }
  });
  test("uses terminal cell width and wraps CJK cells without destructive ellipsis", async () => {
    const output = await renderMarkdown(chineseTable, 60);
    for (const text of ["项目", "数据", "型号", "总高度", "兼容性", "168 毫米", "内存净空"]) {
      expect(output).toContain(text);
    }
    expect(output).not.toContain("项…");
    expect(output).not.toContain("数…");
    const topRule = output.split("\n").find(line => line.startsWith("┌"));
    expect(topRule?.length).toBe(60);
  });

  test("keeps a narrow CJK table as a bounded grid with wrapped cells", async () => {
    const output = await renderMarkdown(chineseTable, 18);
    expect(output).toContain("项目");
    expect(output).toContain("型号");
    expect(output).toContain("┌");
    expect(output).toContain("└");
    expect(output).not.toContain("项目:");
    for (const line of output.trimEnd().split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(18);
    expect(output).not.toContain("项…");
  });

  test("keeps more than four columns in a wide table and retains all narrow column groups", async () => {
    const source = "| C1 | C2 | C3 | C4 | C5 | C6 |\n|---|---|---|---|---|---|\n|甲|乙|丙|丁|戊|己|";
    const wide = await renderMarkdown(source, 70);
    expect(wide.split("\n").some(line => ["C1", "C2", "C3", "C4", "C5", "C6"].every(value => line.includes(value)))).toBe(true);
    for (const width of [8, 14, 18]) {
      const narrow = await renderMarkdown(source, width);
      for (const value of ["甲", "乙", "丙", "丁", "戊", "己"]) expect(narrow).toContain(value);
      expect(narrow.split("┌").length).toBeGreaterThan(2);
      expect(narrow.split("甲").length).toBeGreaterThan(2);
      for (const line of narrow.trimEnd().split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});
