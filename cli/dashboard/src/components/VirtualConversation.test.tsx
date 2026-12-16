import React, {createRef} from "react";
import {expect, test} from "bun:test";
import {PassThrough} from "node:stream";
import {Box, Text, ScrollBox, renderSync, useTerminalSize, useVirtualScroll} from "@anthropic/ink";
import type {ScrollBoxHandle} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import type {ChatMessage} from "../types.js";
import {VirtualConversation} from "./VirtualConversation.js";

function mountedText(node: any): string {
  if (node?.nodeName === "#text") return String(node.nodeValue || "");
  return (node?.childNodes || []).map(mountedText).join("");
}

test("resize preserves the visible item after scrolling past unmeasured history", async () => {
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 100; stdout.rows = 18;
  const stderr: any = new PassThrough(); stdout.on("data", () => {}); stderr.on("data", () => {});
  const scrollRef = createRef<ScrollBoxHandle>();
  const keys = Array.from({length: 400}, (_, index) => `row-${index}`);
  let visibleStart = -1;
  function Fixture() {
    const {columns} = useTerminalSize();
    const rows = columns < 80 ? 8 : 4;
    const virtual = useVirtualScroll({scrollRef, itemKeys: keys, estimateSize: rows, layoutKey: columns});
    visibleStart = virtual.visibleStart;
    return <Box height={18} width="100%" flexDirection="column"><ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column">
      <Box height={virtual.before} flexShrink={0}/>
      {keys.slice(virtual.start, virtual.end).map(key =>
        <Box key={key} ref={virtual.itemRef(key)} height={rows} flexShrink={0}><Text>{key}</Text></Box>)}
      <Box height={virtual.after} flexShrink={0}/>
    </ScrollBox></Box>;
  }
  const root = renderSync(<Fixture/>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const settle = () => new Promise(resolve => setTimeout(resolve, 100));
  try {
    await settle();
    scrollRef.current!.scrollTo(800);
    await settle();
    expect(visibleStart).toBe(200);
    stdout.columns = 50;
    stdout.emit("resize");
    await settle();
    expect(visibleStart).toBe(200);
    expect(scrollRef.current!.isSticky()).toBe(false);
    stdout.columns = 100;
    stdout.emit("resize");
    await settle();
    expect(visibleStart).toBe(200);
  } finally {
    root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();
  }
});

test("conversation mounts a moving message window instead of the full history", async () => {
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = false; stdout.columns = 90; stdout.rows = 16;
  const stderr: any = new PassThrough(); stdout.on("data", () => {}); stderr.on("data", () => {});
  const scrollRef = createRef<ScrollBoxHandle>();
  const messages: ChatMessage[] = Array.from({length: 1000}, (_, index) => ({
    role: "assistant",
    content: `VIRTUAL_ROW_${index}`,
    timestamp: `2026-09-15T00:00:${String(index).padStart(2, "0")}Z`,
    message_id: `message-${index}`,
  }));
  const root = renderSync(
    <Box flexDirection="column" width={90} height={16}>
      <VirtualConversation messages={messages} streaming={null} contentWidth={86} scrollRef={scrollRef}/>
    </Box>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false},
  );
  const settle = () => new Promise(resolve => setTimeout(resolve, 80));
  try {
    await settle();
    let text = mountedText((instances.get(stdout) as any).rootNode);
    expect(text).toContain("VIRTUAL_ROW_999");
    expect(text).not.toContain("VIRTUAL_ROW_0");
    expect((text.match(/VIRTUAL_ROW_/g) || []).length).toBeLessThan(40);

    scrollRef.current?.scrollTo(0);
    expect(scrollRef.current?.isSticky()).toBe(false);
    await settle();
    text = mountedText((instances.get(stdout) as any).rootNode);
    expect(text).toContain("VIRTUAL_ROW_0");
    expect(text).not.toContain("VIRTUAL_ROW_999");
    expect((text.match(/VIRTUAL_ROW_/g) || []).length).toBeLessThan(40);
  } finally {
    root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();
  }
});

for (const table of [false, true]) test(`virtualized width reflow preserves a semantic mid-history anchor (${table ? "table" : "prose"})`, async () => {
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 100; stdout.rows = 18;
  const stderr: any = new PassThrough(); stdout.on("data", () => {}); stderr.on("data", () => {});
  const scrollRef = createRef<ScrollBoxHandle>();
  const messages: ChatMessage[] = Array.from({length: 180}, (_, index) => ({
    role: "assistant",
    content: `REFLOW_ANCHOR_${index} ${"wrapping content ".repeat(5)}` + (table
      ? "\n\n| Key | Rule | Result |\n|---|---|---|\n| **A** | 使用 `actualEnd` 中文 | [evidence](https://e.test) |\n| **B** | 保持原定结束 | é👩‍💻 |"
      : ""),
    timestamp: `2026-09-15T00:00:${String(index).padStart(2, "0")}Z`,
    message_id: `reflow-${index}`,
  }));
  function Fixture() {
    const {columns} = useTerminalSize();
    const width = columns || stdout.columns;
    return <Box flexDirection="column" width="100%" height={18}>
      <VirtualConversation messages={messages} streaming={null}
        contentWidth={width - 4} scrollRef={scrollRef}/>
    </Box>;
  }
  const root = renderSync(<Fixture/>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const settle = () => new Promise(resolve => setTimeout(resolve, 100));
  const ids = () => [...mountedText((instances.get(stdout) as any).rootNode)
    .matchAll(/REFLOW_ANCHOR_(\d+)/g)].map(match => Number(match[1]));
  try {
    await settle();
    scrollRef.current?.scrollTo(360);
    await settle();
    const before = ids();
    expect(before.length).toBeGreaterThan(0);
    const semanticAnchor = before[Math.floor(before.length / 2)]!;
    expect(scrollRef.current?.isSticky()).toBe(false);

    stdout.columns = 56;
    stdout.emit("resize");
    await settle();
    const after = ids();
    expect(after).toContain(semanticAnchor);
    expect(after).not.toContain(179);
    expect(scrollRef.current?.isSticky()).toBe(false);
  } finally {
    root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();
  }
});

test("reading a table during streaming and repeated resize preserves visible rows on return", async () => {
  const stdin: any = Object.assign(new PassThrough(), {isTTY: true, setRawMode() {}, ref() {}, unref() {}});
  const stdout: any = Object.assign(new PassThrough(), {isTTY: true, columns: 100, rows: 18});
  const stderr: any = new PassThrough();
  stdout.resume();
  stderr.resume();
  const scroll = createRef<ScrollBoxHandle>();
  const message = (index: number): ChatMessage => ({
    role: "assistant", timestamp: "now", message_id: `table-${index}`,
    content: [
      "| ID | Rule | Result |", "|---|---|---|",
      `| **A${index}** | 使用 \`actualEnd\` 中文 | [evidence](https://e.test) |`,
      `| **B${index}** | 保持原定结束 | é👩‍💻 |`,
    ].join("\n"),
  });
  const history = Array.from({length: 180}, (_, index) => message(index));
  const reply = message(180);
  function Fixture({length = 0, complete = false}) {
    const {columns, rows} = useTerminalSize();
    const streaming = length ? {
      text: reply.content.slice(0, length), reasoning: "", visibility: "public" as const, tools: [], notices: [],
      timestamp: "2026-12-16T00:00:00Z",
    } : null;
    return <Box flexDirection="column" width="100%" height={rows}>
      <VirtualConversation messages={complete ? [...history, {...reply, status: "completed"}] : history}
        streaming={streaming} contentWidth={columns - 4} scrollRef={scroll}/>
    </Box>;
  }
  const root = renderSync(<Fixture/>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const visible = async () => {
    await new Promise(resolve => setTimeout(resolve, 120));
    const screen = (instances.get(stdout) as any).frontFrame.screen;
    return Array.from({length: screen.height}, (_, y) => {
      const line = Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("");
      return line.match(/[AB]\d+/)?.[0] ?? "";
    });
  };
  try {
    await visible();
    scroll.current!.scrollTo(360);
    const before = await visible();
    const middle = before.filter(Boolean)[2];
    expect(middle).toBeDefined();
    for (const length of [30, 80, reply.content.length]) {
      root.rerender(<Fixture length={length}/>);
      expect(await visible()).toEqual(before);
    }
    root.rerender(<Fixture complete/>);
    expect(await visible()).toEqual(before);
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const [columns, rows] of [[56, 18], [56, 12], [100, 18]]) {
        Object.assign(stdout, {columns, rows});
        stdout.emit("resize");
        const frame = await visible();
        expect(frame).toContain(middle);
        expect(scroll.current!.isSticky()).toBe(false);
        if (columns === 100) expect(frame).toEqual(before);
      }
    }
    scroll.current!.scrollToBottom();
    expect(await visible()).toContain("B180");
    expect(scroll.current!.isSticky()).toBe(true);
  } finally {
    root.unmount();
    root.cleanup();
    stdin.destroy();
    stdout.destroy();
    stderr.destroy();
  }
});

test("terminal guide closes at the result while process notices stay folded; waiting never closes", async () => {
  const stdin: any = new PassThrough(); stdin.isTTY = true; stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin; stdin.unref = () => stdin;
  const stdout: any = new PassThrough(); stdout.isTTY = true; stdout.columns = 100; stdout.rows = 18;
  const stderr: any = new PassThrough(); stdout.on("data", () => {}); stderr.on("data", () => {});
  const scroll = createRef<ScrollBoxHandle>();
  const messages: ChatMessage[] = [
    {role: "user", content: "Inspect", timestamp: "now", message_id: "u"},
    {role: "assistant", content: "Failure explanation", status: "failed", timestamp: "now", message_id: "a"},
    {role: "system", content: "Knowledge proposal saved", timestamp: "now", message_id: "n"},
  ];
  const draw = (rows: ChatMessage[]) => <Box height={18} width={100}><VirtualConversation
    messages={rows} streaming={null} contentWidth={96} scrollRef={scroll}/></Box>;
  const root = renderSync(draw(messages), {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const settle = () => new Promise(resolve => setTimeout(resolve, 70));
  try {
    await settle();
    const ink: any = instances.get(stdout);
    const text = ink.getLastOutput ? ink.getLastOutput() : ink.lastOutput;
    // Endpoint nodes are real Ink output, independent of stored message roles.
    const mounted = mountedText(ink.rootNode);
    expect(mounted).toContain("└"); expect(mounted).not.toContain("┗"); expect(mounted).not.toContain("Knowledge proposal saved");
    root.rerender(draw([messages[0]!, {...messages[1]!, status: "awaiting_user"}]));
    await settle();
    expect(mountedText(ink.rootNode)).not.toContain("└");
  } finally {root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy();}
});
