import React from "react";
import {expect, test} from "bun:test";
import chalk from "chalk";
import {PassThrough} from "node:stream";
import {Box, renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {Parser, type Action} from "../../vendor/ink/src/core/termio.js";
import {InputProvider} from "../input/runtime.js";
import {LanguageContext} from "../ui/PageFrame.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {colors, displayWidth} from "../theme/index.js";
import {GeneralTab} from "./config/GeneralTab.js";

const wait = (ms = 85) => new Promise(resolve => setTimeout(resolve, ms));
function mount(language: "en" | "zh", section: "display"|"work" = "display") {
  const previous = chalk.level; chalk.level = 3;
  const stdin: any = new PassThrough(); Object.assign(stdin, {isTTY: true, setRawMode() {}, ref() {}, unref() {}});
  const stdout: any = new PassThrough(); Object.assign(stdout, {isTTY: true, columns: 100, rows: 25});
  const stderr: any = new PassThrough(); stderr.on("data", () => {});
  const parser = new Parser(), emitted: Action[] = [];
  stdout.on("data", (data: Buffer) => emitted.push(...parser.feed(data.toString())));
  const calls: {name: string; args: any}[] = [];
  let footer: any;
  const client: any = {async callTool(name: string, args: any) {
    calls.push({name, args});
    if (name === "product.version") return {version: "1.0.0-alpha.3"};
    if (name === "config.terminals") return {options: [{id: "auto", label: "Current terminal", available: true}], warnings: []};
    if (name === "config.get") return {language, verbose: false, auto_compact: true, agent_routing: "owner",
      prompt_profiles: [{id: "default", label: "Baseline"}]};
    return {ok: true};
  }};
  function Fixture() {const input = useTextInput(); return <InputProvider><LanguageContext.Provider value={language}>
    <Box width="100%" height={stdout.rows} flexDirection="column"><GeneralTab section={section} client={client} project="test" cmdInput={input} contentFocused
      onFooter={value => {footer = value;}} report={() => {}} shell={{back() {}, goToTab() {}, tabPrev() {}, tabNext() {}, leaveContent() {}}}/></Box>
  </LanguageContext.Provider></InputProvider>;}
  const root = renderSync(<Fixture/>, {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false});
  const ink: any = instances.get(stdout);
  ink.setAltScreenActive(true); ink.onRender();
  const line = (y: number) => {const screen = ink.frontFrame.screen; return Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char ?? " ").join("");};
  const locate = (text: string) => {
    const screen = ink.frontFrame.screen;
    for (let y = 0; y < screen.height; y++) {const row = line(y), at = row.indexOf(text); if (at >= 0) return {x: displayWidth(row.slice(0, at)), y};}
    throw Error("Missing rendered text: " + text);
  };
  return {calls, line, locate, emitted, footer: () => footer,
    bold(at: {x: number; y: number}) {return ink.stylePool.get(cellAt(ink.frontFrame.screen, at.x, at.y)!.styleId).some((code: any) => code.code === "\x1b[1m");},
    async send(value: string) {stdin.write(value); await wait();},
    async resize(width: number) {stdout.columns = width; stdout.emit("resize"); await wait();},
    close() {root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); chalk.level = previous;},
  };
}

for (const language of ["en", "zh"] as const) test(`General aligns terminal-cell columns and only the selected field is bold (${language})`, async () => {
  const io = mount(language);
  try {
    await wait();
    const values = language === "zh" ? ["关闭","中文","并排"] : ["OFF","English","Split"];
    for (const width of [100, 40]) {
      await io.resize(width);
      const positions = values.map(value => io.locate(value));
      expect(new Set(positions.map(at => at.x)).size).toBe(1);
      expect(io.bold(positions[0]!)).toBe(true);
      for (const at of positions.slice(1)) expect(io.bold(at)).toBe(false);
    }
    const characters = io.emitted.flatMap(action => action.type === "text" ? action.graphemes
      .filter(g => g.value.trim()).map(g => ({text: g.value, bold: action.style.bold})) : []);
    const owner = language === "zh" ? "并排" : "Split";
    const index = characters.map(char => char.text).join("").indexOf(owner);
    expect(index).toBeGreaterThanOrEqual(0);
    for (const char of characters.slice(index, index + owner.length)) expect(char.bold).toBe(false);
    await io.send("\x1b[B");
    expect(io.bold(io.locate(values[0]!))).toBe(false); expect(io.bold(io.locate(language === "zh" ? "中文" : "English"))).toBe(true);
  } finally {io.close();}
});

test("Work preferences aligns detected tools, search and general fields at both widths",async()=>{
  const io=mount("en","work");
  try{
    await wait();
    for(const width of [100,40]){
      await io.resize(width);
      const values=["ON","Original owner","Baseline","Automatic","System default","●","Not configured"];
      expect(new Set(values.map(value=>io.locate(value).x)).size).toBe(1);
      expect(io.locate("DuckDuckGo").x).toBe(io.locate("●").x+2);
      for(const value of values.slice(1))expect(io.bold(io.locate(value))).toBe(false);
    }
  }finally{io.close();}
});

test("an enum blinks only the current candidate, keeping its field name and brackets stable", async () => {
  const io = mount("zh");
  const waitFor = async (condition: () => boolean) => {
    const deadline = performance.now() + 3000;
    while (!condition()) {
      if (performance.now() >= deadline) throw Error("Blink transition did not render");
      await wait(10);
    }
  };
  try {
    await wait(); const at = io.locate("详细显示"), value = io.locate("关闭");
    await io.send("\r"); expect(io.footer().hidden).toBe(true);
    await waitFor(() => io.line(at.y).includes("<    >"));
    expect(io.line(at.y)).toContain("详细显示");
    await waitFor(() => io.line(at.y).includes("<关闭>"));
    expect(io.locate("关闭").x).toBe(value.x+1);
    expect(io.line(at.y)).not.toMatch(/[›▸█]/);
    await io.send("\x1b[C"); expect(io.line(at.y)).toContain("开启"); expect(io.line(at.y)).not.toContain("关闭");
    await io.send("\x1b[C"); expect(io.line(at.y)).toContain("关闭");
    expect(io.calls.some(call => call.name === "config.set")).toBe(false);
    await io.send("\r"); expect(io.line(at.y)).toContain("详细显示");
    expect(io.calls.find(call => call.name === "config.set")!.args).toEqual({key: "verbose", value: false});
  } finally {io.close();}
});
