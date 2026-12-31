import React from "react";
import {test, expect} from "bun:test";
import {PassThrough} from "node:stream";
import {renderSync} from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import {cellAt} from "../../vendor/ink/src/core/screen.js";
import {App} from "./App.js";
import {InputProvider} from "../input/runtime.js";
import {observeOne} from "./PublishInbox.js";

const notice = {
  watch_id: "a",
  expected_revision: 2,
  binding: "version-2",
  number: 9,
  head: "a".repeat(40),
  repository: "team/project",
  title: "Check persistence",
  review: "Verify cold restart",
  deferred: true,
  eligible: false,
  pending: false,
  last_seen: new Date().toISOString(),
  disconnected: "",
};

test("polling never calls a model on read, without quota, or after a project switch", async () => {
  const calls: string[] = [];
  let observed = {...notice};
  const client: any = {
    async callTool(name: string, args: any) {
      calls.push(name);
      if (name === "publish.inbox") return {watches: [observed]};
      if (name === "publish.watch") return {request_id: args.request_id, effect_state: "committed"};
      if (name === "runtime.btw") expect(args.publish_review.automatic).toBe(true);
    },
  };
  await observeOne(client, "test", [notice], () => true);
  expect(calls).toEqual([]);
  const due = {...notice, eligible: true, review: ""};
  await observeOne(client, "test", [due], () => false);
  expect(calls).toEqual([]);
  await observeOne(client, "test", [due], () => true);
  expect(calls).toEqual(["publish.watch", "publish.inbox"]);
  observed = due;
  await observeOne(client, "test", [due], () => true);
  expect(calls.filter(name => name === "runtime.btw")).toHaveLength(1);
});

for (const first of [true, false]) test(first
  ? "a new review stays above the editor until explicitly deferred, then opens below it"
  : "two deferred reviews can be opened from chat with no workers, keeping the input draft", async () => {
  const stdin: any = new PassThrough();
  Object.assign(stdin, {isTTY: true, setRawMode() {}, ref() {}, unref() {}});
  const stdout: any = new PassThrough();
  Object.assign(stdout, {isTTY: true, columns: 110, rows: 36});
  stdout.on("data", () => {});
  const stderr: any = new PassThrough();
  stderr.on("data", () => {});
  const calls: string[] = [];
  const writes: any[] = [];
  let deferred = !first;
  const client: any = {
    ready: true,
    close() {},
    async callTool(op: string, args: any) {
      calls.push(op);
      if (op === "config.get") return {language: "en", verbose: false, auto_compact: true};
      if (op === "project.overview")
        return {
          projects: [{name: "follow-test", workspace: "C:/fixture", runtime_summary: {state_available: true}}],
        };
      if (op === "project.enter") return {ok: true, name: "follow-test"};
      if (op === "publish.watch") {
        writes.push(args);
        deferred = true;
        return {request_id: args.request_id, effect_state: "committed"};
      }
      if (op === "publish.inbox")
        return {
          watches: [
            {...notice, deferred},
            ...(first ? [] : [{...notice, watch_id: "b", binding: "version-3", number: 10, title: "Second discussion"}]),
          ],
        };
      return {};
    },
  };
  const root = renderSync(
    <InputProvider>
      <App client={client} />
    </InputProvider>,
    {stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false},
  );
  const wait = () => new Promise(resolve => setTimeout(resolve, 130));
  const send = async (value: string) => {
    stdin.write(value);
    await wait();
  };
  const ink: any = instances.get(stdout);
  const text = () => {
    const screen = ink.frontFrame.screen;
    return Array.from({length: screen.height}, (_, y) =>
      Array.from({length: screen.width}, (_, x) => cellAt(screen, x, y)?.char || " ").join(""),
    ).join("\n");
  };
  try {
    ink.setAltScreenActive(true);
    ink.onRender();
    await wait();
    await send("\r");
    await wait();
    await send("my draft");
    expect(calls).toContain("publish.inbox");
    if (first) {
      expect(text()).toContain("Check persistence");
      expect(text().indexOf("Check persistence")).toBeLessThan(text().indexOf("my draft"));
      const lines = text().split("\n"), y = lines.findIndex(line => line.includes("Later"));
      const x = lines[y]!.indexOf("Later") + 1;
      const click = "\x1b[<0;"+x+";"+(y+1)+"M\x1b[<0;"+x+";"+(y+1)+"m";
      await send(click);
      expect(writes).toHaveLength(0);
      await send(click);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({action: "defer", watch_id: "a", expected_revision: 2});
      expect(text()).not.toContain("Check persistence");
    }
    await send("\t");
    await send("\r");
    expect(text()).toContain("Collaboration");
    await send("\r");
    expect(text()).toContain("Check persistence");
    expect(text().indexOf("Check persistence")).toBeGreaterThan(text().indexOf("my draft"));
    if (!first) {
      await send("\x1b[C");
      expect(text()).toContain("Second discussion");
    }
    await send("\r");
    expect(text()).toContain(notice.head);
    await send("\r");
    expect(text()).toContain(notice.head);
    await send("\x1b");
    expect(text()).not.toContain(notice.head);
    await send("\x1b");
    expect(text()).toContain("my draft");
    expect(writes).toHaveLength(first ? 1 : 0);
    expect(
      calls.some(name => ["runtime.btw", "publish.watch.send", "runtime.chat"].includes(name)),
    ).toBe(false);
  } finally {
    root.unmount();
    root.cleanup();
    stdin.destroy();
    stdout.destroy();
    stderr.destroy();
  }
});
