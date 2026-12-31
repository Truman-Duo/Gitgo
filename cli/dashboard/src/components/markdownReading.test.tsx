import React, {createRef} from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import stripAnsi from "strip-ansi";
import chalk from "chalk";
import {
  Box,
  ScrollBox,
  Text,
  TerminalWriteProvider,
  renderSync,
  stringWidth,
  type ScrollBoxHandle,
} from "@anthropic/ink";
import {ContentViewport} from "../ui/ContentViewport.js";
import {ChatPanel} from "./ChatPanel.js";
import {AgentDetail} from "./AgentDetail.js";
import {BtwPanel} from "./BtwPanel.js";
import {InputLayer, InputProvider, useManagedInput} from "../input/runtime.js";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {FormulaFeedback} from "./MarkdownReader.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {colors} from "../theme/tokens.js";
import {MULTI_CLICK_TIMEOUT_MS} from "../../vendor/ink/src/core/events/click-event.js";
import {codeRows, columnsOf, fencedBody} from "./MarkdownBlocks.js";
import {layoutMath} from "./markdownMath.js";
import {paragraphLines} from "./markdownParagraph.js";
import {MarkdownText, StreamingMarkdownText} from "./MarkdownText.js";

test("TeX layout keeps stacked operators and matrix columns, or returns the whole source to the renderer", () => {
  const math = layoutMath(String.raw`W^2=\frac{\sum_{i=1}^n t_i^2}{n},\quad W=\sqrt{W^2}`, true)!;
  expect(math.lines.length).toBeGreaterThan(3);
  expect(math.lines.join("\n")).toMatch(/∑[\s\S]+i=1[\s\S]+─+[\s\S]+n/);
  expect(math.lines.some(l => l.includes("√"))).toBe(true);
  expect(layoutMath("n_0+x^2", false)?.lines).toEqual(["n₀+x²"]);
  for (const env of ["bmatrix", "pmatrix", "matrix", "vmatrix"]) {
    const m = layoutMath("\\begin{" + env + "}1&22\\\\33&4\\end{" + env + "}", true)!;
    expect(m.lines).toHaveLength(2);
    expect(stringWidth(m.lines[0]!)).toBe(stringWidth(m.lines[1]!));
    expect(m.lines[1]).toContain("33");
  }
  for (const s of [
    "\\noSuch{abc}",
    "\\frac{1}",
    "\\sqrt[3]{x}",
    "x_1_2",
    "x^{",
    "x".repeat(1300),
    "{".repeat(40) + "n" + "}".repeat(40),
    "\\begin{matrix}1&2\\\\3\\end{matrix}",
  ])
    expect(layoutMath(s, true)).toBeUndefined();
});

test("fences copy verbatim and highlight only known, budgeted languages", () => {
  const original = "  a\t= 1\r\n\r\n    `$10`\r\n";
  expect(fencedBody("~~~~js\r\n" + original + "~~~~\r\n", "")).toBe(original);
  expect(fencedBody("```js\nx\n``", "")).toBe("x\n``");
  expect(fencedBody("~~~\na\n\n~~~", "")).toBe("a\n\n");
  const body = "  ab  🤝🏽c é\n\nxyz";
  for (const lang of ["", "bogus", "js"]) {
    const lines = codeRows(body, lang, 6, false);
    expect(lines.map(l => stripAnsi(l)).join("")).toBe(body.replaceAll("\n", ""));
    expect(lines.some(l => stripAnsi(l) === "")).toBe(true);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(6);
  }
  expect(stripAnsi(codeRows("\x1b]52;c;YWJj\x07", "unknown", 60, false).join(""))).not.toContain("\x1b");
  expect(columnsOf("a🤝🏽Z", 2, 2)).toBe(" Z");
  expect(columnsOf("a🤝🏽Z", 0, 2)).toBe("a ");
  const previous = chalk.level;
  try {
    chalk.level = 3;
    const mixed = 'const title="测试é👩‍💻🤝🏽x";   ';
    expect(stripAnsi(codeRows(mixed, "ts", 7, false).join(""))).toBe(mixed);
    expect(codeRows("const n = 1;", "ts", 40, false).join("")).toContain("\x1b[");
  } finally {
    chalk.level = previous;
  }
});

test("UAX line opportunities respect graphemes, punctuation, hard breaks and bounded fallback", () => {
  const text = "看板上的文字（交接）需要保持可读，切换宽度后再检查。";
  const parts = (s: string, w: number, live = false) =>
    paragraphLines(s, w, live).map(l => s.slice(l.start, l.end));
  for (const w of [9, 12, 16, 20]) {
    const rows = parts(text, w);
    expect(rows.join("")).toBe(text);
    for (const row of rows) {
      expect(row).not.toMatch(/^[，。）]|（$/);
      expect(stringWidth(row)).toBeLessThanOrEqual(w);
    }
  }
  const english = "alpha beta gamma delta";
  expect(parts(english, 12).join(" ")).toBe(english);
  expect(parts("one\n\nthree", 8)).toEqual(["one", "", "three"]);
  for (const live of [false, true]) {
    const long = "é🤝🏽👩‍💻".repeat(1100);
    const lines = parts(long, 11, live);
    expect(lines.join("")).toBe(long);
    for (const row of lines) expect(row).not.toMatch(/^[́🏽‍]|‍$/u);
  }
});

const wait = (ms = 90) => new Promise(r => setTimeout(r, ms));
function screen(source: string, width = 64, outer = false, fixture?: React.ReactNode) {
  const stdin: any = new PassThrough();
  Object.assign(stdin, {isTTY: true, setRawMode() {}, ref() {}, unref() {}});
  const stdout: any = new PassThrough();
  Object.assign(stdout, {isTTY: true, columns: width, rows: 25});
  const stderr: any = new PassThrough();
  stdout.resume();
  stderr.resume();
  const feedback: string[] = [];
  const writes: string[] = [],
    input: string[] = [];
  const ref = createRef<ScrollBoxHandle>();
  function Parent() {
    useManagedInput(
      (s, k) => {
        input.push(k.return ? "ENTER" : s);
        return true;
      },
      {priority: 1, clipboard: false},
    );
    return null;
  }
  const tree = (text: string, live = false) => {
    const Frame = live ? StreamingMarkdownText : MarkdownText;
    const block = fixture ?? <Frame width={width} content={text} />;
    return (
      <InputProvider>
        <TerminalWriteProvider value={s => writes.push(s)}>
          <FormulaFeedback.Provider value={message => feedback.push(message)}>
          <Parent />
          {outer ? (
            <Box width={width} height={20} flexDirection="column">
              <ContentViewport scrollRef={ref}>
                <ScrollBox ref={ref} flexDirection="column" flexGrow={1}>
                  {block}
                  <Box height={40} flexShrink={0}>
                    <Text>following</Text>
                  </Box>
                </ScrollBox>
              </ContentViewport>
            </Box>
          ) : (
            block
          )}
          </FormulaFeedback.Provider>
        </TerminalWriteProvider>
      </InputProvider>
    );
  };
  const root = renderSync(tree(source), {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const ink: any = instances.get(stdout);
  ink.setAltScreenActive(true);
  ink.onRender();
  function frame() {
    const s = ink.frontFrame.screen;
    return Array.from({length: s.height}, (_, y) =>
      Array.from({length: s.width}, (_, x) => cellAt(s, x, y)?.char || " ")
        .join("")
        .trimEnd(),
    )
      .join("\n")
      .trimEnd();
  }
  const press = async (s: string) => {
    stdin.write(s);
    await wait();
  };
  return {
    frame,
    press,
    input,
    writes,
    ref,
    feedback,
    async click(label: string, times = 1, settle = true) {
      const rows = frame().split("\n"),
        y = rows.findIndex(s => s.includes(label));
      expect(y).toBeGreaterThanOrEqual(0);
      const x = stringWidth(rows[y]!.slice(0, rows[y]!.indexOf(label)));
      const pos = ";" + (x + 1) + ";" + (y + 1);
      for (let i = 0; i < times; i++) await press("\x1b[<0" + pos + "M\x1b[<0" + pos + "m");
      if (settle) await wait(times === 1 ? MULTI_CLICK_TIMEOUT_MS + 60 : 100);
    },
    cellStyle(x: number, y: number) {
      const cell = cellAt(ink.frontFrame.screen, x, y);
      return cell ? ink.stylePool.get(cell.styleId).map((style: {code: string}) => style.code).join("") : "";
    },
    async update(text: string, live: boolean) {
      root.rerender(tree(text, live));
      await wait();
    },
    close() {
      root.unmount();
      root.cleanup();
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
    },
  };
}

test("click the individual formula, toggle and leave with the keyboard, including a table and wide display", async () => {
  const src = "First $n_0$ then $x^2$.\n\n| A | B |\n|---|---|\n| v | $y_2$ |\n\n$$\\frac{a}{b}$$";
  const io = screen(src);
  try {
    await wait();
    expect(io.frame()).toContain("First n₀ then x².");
    await io.click("x²");
    expect(io.frame()).toContain("First n₀ then $x^2$.");
    await io.press("\r");
    expect(io.frame()).toContain("First n₀ then x².");
    await io.click("y₂");
    expect(io.frame()).toContain("$y_2$");
    await io.press("\x1br");
    await io.press("\r");
    expect(io.frame()).toContain("$$\\frac{a}{b}$$");
    await io.press("\x1b");
    await io.press("z");
    expect(io.input).toEqual(["z"]);
  } finally {
    io.close();
  }
});

test("partial delimiters remain readable and completion preserves prices, code and unsupported commands", async () => {
  const io = screen("");
  try {
    const start = "Pay $10 or $20. Escaped \\$x\\$ and `$a_b$`.\r\n\r\n";
    await io.update(start + "$$\\sqrt{n", true);
    expect(io.frame()).toContain("$$\\sqrt{n");
    const complete = start + "$$\\sqrt{n}$$\r\n\r\n~~~txt\r\n  $not_math$\r\n~~~\r\n\r\n$$\\other{v}$$";
    await io.update(complete, true);
    const finished = io.frame();
    for (const value of ["$10 or $20", "$x$", "$a_b$", "√n", "$not_math$", "$$\\other{v}$$"])
      expect(finished).toContain(value);
    await io.update(complete, false);
    expect(io.frame()).toBe(finished);
    await io.update("> ~~~js\n> x = `$x_2$`\n> ~~~\n\n- [x] **Export** all\n  - [ ] next", false);
    expect(io.frame()).toContain("`$x_2$`");
    expect(io.frame()).toContain("[x] Export all");
    expect(io.frame()).toContain("[ ] next");
    await io.update("$$\\frac{1}{\n\n~~~js\nconst y = '$x_2$';\n~~~", true);
    expect(io.frame()).toContain("$$\\frac{1}{");
    expect(io.frame()).toContain("const y = '$x_2$';");
    expect(io.frame()).not.toContain("~~~");
    const link = "[link][ref]\n\nmore\n\n";
    await io.update(link, true);
    await io.update(link + "[ref]: https://example.test", true);
    expect(io.frame()).toContain("link (https://example.test)");
    expect(io.frame()).not.toContain("[ref]:");
  } finally {
    io.close();
  }
});

test("a long code reader keeps boundary scrolling until focus leaves and copies the unwrapped source", async () => {
  const source = Array.from({length: 82}, (_, i) => "  sample_" + i + "=`$2`;").join("\r\n") + "\r\n";
  const before = process.env.SSH_CONNECTION,
    tmux = process.env.TMUX;
  process.env.SSH_CONNECTION = "test-osc-only";
  delete process.env.TMUX;
  const io = screen("~~~ts\r\n" + source + "~~~", 40, true);
  try {
    await wait(155);
    expect(io.frame()).toContain("sample_0=");
    await io.click(io.frame().includes("Copy") ? "Copy" : "复制");
    expect(io.writes.some(s => s.includes(Buffer.from(source).toString("base64")))).toBe(true);
    io.writes.length = 0;
    await io.press("\r");
    expect(io.writes.some(s => s.includes(Buffer.from(source).toString("base64")))).toBe(true);
    await io.press("\x1b[F");
    await wait(160);
    expect(io.frame()).toContain("sample_81=");
    expect(io.ref.current!.getScrollTop()).toBe(0);
    const row = io.frame().split("\n").findIndex(line => line.includes("sample_81=")) + 1;
    const wheel = (direction: number) => "\x1b[<" + direction + ";5;" + row + "M";
    await io.press(wheel(65).repeat(3));
    expect(io.ref.current!.getScrollTop()).toBe(0);
    expect(io.ref.current!.getPendingDelta()).toBe(0);
    await io.press(wheel(64));
    expect(io.frame()).not.toContain("sample_81=");
    await io.press(wheel(65));
    expect(io.frame()).toContain("sample_81=");
    await io.press("\x1b[B");
    await io.press("\x1b[6~");
    await wait();
    expect(io.ref.current!.getScrollTop()).toBe(0);
    expect(io.ref.current!.getPendingDelta()).toBe(0);
    expect(io.input).toEqual([]);
    await io.press("\x1b");
    await io.press("\x1b[6~");
    expect(io.input).toHaveLength(1);
    io.input.length = 0;
    await io.press("z");
    expect(io.input).toEqual(["z"]);
    await io.update("> ~~~ts\r\n>   value\r\n> ~~~", false);
    await io.press("\x1br");
    await io.press("\x1bc");
    expect(io.writes.some(s => s.includes(Buffer.from("  value\r\n").toString("base64")))).toBe(true);
  } finally {
    io.close();
    if (before === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = before;
    if (tmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = tmux;
  }
});

test("a wide equation pages as one grid and retains both ends, gaps and explicit breaks", async () => {
  const io = screen("one  \ntwo\n\n$$1234567890abcdefghi$$\n\nthree", 12);
  try {
    await wait();
    expect(io.frame()).toContain("one\ntwo\n\n1234567890ab");
    await io.press("\x1br");
    await io.press("\x1b[C");
    expect(io.frame()).toContain("890abcdefghi");
    await io.press("\x1b[D");
    expect(io.frame()).toContain("1234567890ab");
    await io.press("\r");
    expect(io.frame().replaceAll("\n", "")).toContain("$$1234567890abcdefghi$$");
    await io.press("\x1b");
    await io.press("\r");
    expect(io.input).toEqual(["ENTER"]);
  } finally {
    io.close();
  }
});

test("promoting a growing code block to a stable block keeps the reader and its scroll offset", async () => {
  const code = "~~~\n" + Array.from({length: 80}, (_, i) => "row_" + i).join("\n") + "\n~~~";
  const io = screen("", 40, true);
  try {
    await io.update(code.slice(0, -3), true);
    await io.press("\x1br");
    await io.press("\x1b[F");
    await wait(130);
    expect(io.frame()).toContain("row_79");
    await io.update(code + "\n\nAnswer follows.", true);
    expect(io.frame()).toContain("row_79");
    expect(io.frame()).toContain("Answer follows.");
    await io.press("\x1b[H");
    await wait(130);
    expect(io.frame()).toContain("row_0");
  } finally {
    io.close();
  }
});

for (const child of [false, true])
  test(
    "BTW reads its own formula without activating the underlying " + (child ? "process" : "main conversation"),
    async () => {
      let calls = 0,
        dismissed = 0;
      const client: any = {
        ready: true,
        close() {},
        async callTool() {
          calls++;
          return {answer: "Side $y^2$", sidecar_id: "s"};
        },
      };
      const messages: any[] = ["Start", "Main $x^2$"].map((content, i) => ({
        role: i ? "assistant" : "user",
        content,
        timestamp: "2026-10-24T00:00:00Z",
        message_id: "m" + i,
      }));
      const props = {messages, streaming: null, cols: 100, scrollChatRef: {current: null}};
      const io = screen(
        "",
        100,
        false,
        <Box width={100} height={25} flexDirection="column">
          <Box height={9} minHeight={0} flexShrink={0}>
            {child ? (
              <AgentDetail
                {...props}
                rows={25}
                toolEvents={[]}
                process={{process_id: "b", display_name: "B", steps_used: 1, max_steps: 10} as any}
              />
            ) : (
              <ChatPanel {...props} />
            )}
          </Box>
          <Box maxHeight={15} flexDirection="column">
            <InputLayer priority={100}>
              <BtwPanel
                client={client}
                project="p"
                processId="a"
                question="Ask"
                answer=""
                sidecarId="s"
                processes={{}}
                cols={100}
                maxBodyRows={8}
                onDismiss={() => {
                  dismissed++;
                }}
                onApply={() => {}}
              />
            </InputLayer>
          </Box>
        </Box>,
      );
      try {
        await wait(180);
        expect(io.frame()).toContain("Main x²");
        expect(io.frame()).toContain("Side y²");
        const ssh = process.env.SSH_CONNECTION, tmux = process.env.TMUX;
        try {
          process.env.SSH_CONNECTION = "isolated-osc-52";
          delete process.env.TMUX;
          await io.click("y²", 2);
          expect(io.frame()).toContain("Formula copy requested");
          expect(io.writes.join("")).toContain(Buffer.from("$y^2$").toString("base64"));
          expect(io.feedback).toEqual([]);
          expect(io.frame()).toContain("Side y²");
        } finally {
          if (ssh === undefined) delete process.env.SSH_CONNECTION; else process.env.SSH_CONNECTION = ssh;
          if (tmux === undefined) delete process.env.TMUX; else process.env.TMUX = tmux;
        }
        await io.press("\x1br");
        await io.press("\r");
        expect(io.frame()).toContain("Main x²");
        expect(io.frame()).toContain("Side $y^2$");
        await io.press("\x1b");
        expect(dismissed).toBe(0);
        await io.press("\x1b");
        expect(dismissed).toBe(1);
        expect(calls).toBe(1);
      } finally {
        io.close();
      }
    },
  );

test("keyboard targeting skips clipped formulas and a replaced message cannot reuse a selected source", async () => {
  const source =
    "| No | Equation |\n|---|---|\n" +
    Array.from({length: 26}, (_, i) => "| " + i + " | $x_{" + i + "}$ |").join("\n");
  const io = screen(source, 42, true);
  try {
    await wait(130);
    io.ref.current!.scrollTo(15);
    await wait(180);
    expect(io.frame()).not.toContain("x₀");
    await io.press("\x1br");
    await io.press("\r");
    expect(io.frame()).toContain("$x_{6}$");
    await io.update(source.replace(/x_/g, "y_"), false);
    await io.press("\r");
    expect(io.input).toEqual(["ENTER"]);
    expect(io.frame()).not.toContain("$y_");
  } finally {
    io.close();
  }
});

test("double-click copies exactly the original math, with no source toggle, copy row or next Enter captured", async () => {
  const ssh=process.env.SSH_CONNECTION, tmux=process.env.TMUX;
  process.env.SSH_CONNECTION="isolated-osc-52";
  delete process.env.TMUX;
  const io = screen("Two $x^2$ $y_3$.\n\n| A | B |\n|---|---|\n| v | $y_2$ |\n\n$$\\frac{a}{b}$$");
  try {
    await wait(130);
    const initial = io.frame();
    const check = async (label:string, expected:string) => {
      io.writes.length=0;
      io.feedback.length=0;
      await io.click(label, 2);
      expect(io.frame()).toEqual(initial);
      expect(io.writes).toHaveLength(1);
      expect(io.writes[0]).toContain(Buffer.from(expected).toString("base64"));
      expect(io.feedback).toHaveLength(1);
      expect(io.feedback[0]).toMatch(/^(Formula copy requested|已请求复制公式)$/);
      await wait(MULTI_CLICK_TIMEOUT_MS);
      expect(io.frame()).toEqual(initial);
    };
    await check("x²","$x^2$");
    await check("y₂","$y_2$");
    await check("a","$$\\frac{a}{b}$$");
    await io.press("\r");
    expect(io.input).toEqual(["ENTER"]);
    await io.click("x²");
    expect(io.frame()).toContain("$x^2$");
    expect(io.frame()).not.toMatch(/Copy|复制/);
    io.writes.length=0;
    await io.click("$x^2$", 2);
    expect(io.frame()).toContain("$x^2$");
    expect(io.writes).toHaveLength(1);
    expect(io.writes[0]).toContain(Buffer.from("$x^2$").toString("base64"));
    await io.press("\r");
    expect(io.input).toEqual(["ENTER", "ENTER"]);
    expect(io.frame()).toContain("$x^2$");
  } finally {
    io.close();
    if (ssh===undefined) delete process.env.SSH_CONNECTION; else process.env.SSH_CONNECTION=ssh;
    if (tmux===undefined) delete process.env.TMUX; else process.env.TMUX=tmux;
  }
}, 12000);

test("a delayed first click cannot open a replacement formula or copy neighboring text", async () => {
  const io = screen("Left $x^2$.");
  try {
    await wait(130);
    await io.click("x²", 1, false);
    await io.update("Left $z^3$.",false);
    await wait(MULTI_CLICK_TIMEOUT_MS);
    expect(io.frame()).toContain("Left z³.");
    expect(io.writes).toEqual([]);
    await io.click("z³",1,false);
    await io.press("\x1b");
    await wait(MULTI_CLICK_TIMEOUT_MS);
    expect(io.frame()).toContain("Left z³.");
  } finally {io.close();}
});

test("only successful formula copies get a centered selection-colored plate at the input", async () => {
  const previous = chalk.level;
  chalk.level = 3;
  const confirmation = {id: 1, tone: "success" as const, owner: "unit"};
  try {
    for (const width of [31, 76]) for (const text of ["Formula copied", "公式已复制"]) {
      const success = {...confirmation, text};
      const io = screen("", width, false, <Box width={width} flexDirection="column">
        <FeedbackMessage formula feedback={success}/>
        <FeedbackMessage feedback={{...success, text: "Saved"}}/>
        <FeedbackMessage formula feedback={{...success, text: "Failed", tone: "error"}}/>
      </Box>);
      try {
        await wait();
        const [first, normal, failed] = io.frame().split("\n");
        // frame() preserves the trailing cell of each double-width character as a space.
        const x = first!.indexOf(success.text[0]!);
        expect(first!.replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
        expect(x).toBeGreaterThan(0);
        expect(Math.abs(2 * x + stringWidth(text) - width)).toBeLessThanOrEqual(1);
        expect(normal).toBe("Saved");
        expect(failed).toBe("Failed");
        const bg = [1, 3, 5].map(i => parseInt(colors.chat.userBg.slice(i, i+2),16)).join(";");
        expect(io.cellStyle(x, 0)).toContain("38;2;177;185;249");
        expect(io.cellStyle(x, 0)).toContain("48;2;" + bg);
        expect(io.cellStyle(x - 1, 0)).toContain("48;2;" + bg);
        expect(io.cellStyle(0, 0)).not.toContain("48;2;");
        expect(io.cellStyle(0, 1)).toContain("38;2;63;185;80");
        expect(io.cellStyle(0, 2)).toContain("38;2;248;81;73");
      } finally {io.close();}
    }
  } finally {chalk.level = previous;}
});
