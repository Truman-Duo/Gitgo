import React from "react";
import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { renderSync } from "@anthropic/ink";
import instances from "../../vendor/ink/src/core/instances.js";
import { cellAt } from "../../vendor/ink/src/core/screen.js";
import { App } from "./App.js";
import { FooterDrawer } from "./FooterDrawer.js";
import { NotificationDrawer } from "./NotificationDrawer.js";
import { InputProvider } from "../input/runtime.js";
import { NativeOperationError, type BackendClient } from "../backend/client.js";
import { EXPERIENCE_PENDING_CHANGED, EXPERIENCE_PENDING_LIST, EXPERIENCE_PENDING_OPEN, EXPERIENCE_PENDING_RESOLVE,
  EXPERIENCE_PENDING_REVISE, EXPERIENCE_PENDING_SOURCE, EXPERIENCE_PENDING_BTW,
  type ExperienceIndexHint, type ExperiencePendingItem } from "../backend/experiencePending.js";

const save: ExperiencePendingItem = {
  pending_id: "save-1", version: "v1", kind: "run_to_instance", summary: "Preserve the run\nOriginal evidence",
};
const share: ExperiencePendingItem = {
  pending_id: "share-1", version: "v1", kind: "instance_to_abstract", summary: "Share the comparison\nApproved readers",
};

function fixture(supported = true, content?: React.ReactNode, review = false, draft = false,
                 initialHints: ExperienceIndexHint[] = [], library = false) {
  const stdin: any = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout: any = new PassThrough();
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 28 });
  const stderr: any = new PassThrough();
  stdout.on("data", () => {});
  stderr.on("data", () => {});
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const snapshots = new Map<string, ExperiencePendingItem[]>([["alpha", [save, share]], ["beta", []]]);
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  const pendingReads = () => calls.filter(call => call.op === EXPERIENCE_PENDING_LIST);
  const decisions = () => calls.filter(call => call.op === EXPERIENCE_PENDING_RESOLVE);
  const event = (value: Record<string, unknown>) => { for (const listener of listeners) listener(value); };
  let hold: Promise<unknown> | undefined;
  let decisionReceipt: Promise<void> | undefined;
  let btwReceipt: Promise<void> | undefined;
  let failPreview = false;
  let failSource = false;
  let pages = false;
  let shareExcerpt = "Reviewed excerpt";
  let shareHints = initialHints;
  let libraryRead: ((before:unknown)=>unknown) | undefined;
  let alphaId="id-alpha";
  const client: BackendClient = {
    ready: true,
    supportsOperation: op => supported && (op === EXPERIENCE_PENDING_LIST ||
      (library && op === "experience.library") ||
      (review && (op === EXPERIENCE_PENDING_OPEN || op === EXPERIENCE_PENDING_RESOLVE)) ||
      (draft && [EXPERIENCE_PENDING_REVISE, EXPERIENCE_PENDING_SOURCE, EXPERIENCE_PENDING_BTW].includes(op))),
    close() {},
    subscribeEvents(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async callTool(op, args = {}) {
      calls.push({ op, args });
      if (library && op === "experience.share.outgoing") return {
        project_id: "id-alpha", next: null,
        items: [{project:"beta",title:"Shared case",share_id:"shared000",target_project_id:"id-beta",
          version:"v1",access:"excerpt",excerpt:"Contract note",index_hints:[],provider_id:null,provider_revision:null}],
        route: {provider_id:"remote-test",model:"simulated",endpoint:"https://local.invalid",provider_revision:"simulated-V1"},
      };
      if(library && op==="experience.library" && libraryRead)return libraryRead(args.before);
      if(op==="lesson.search")return [{rule:"Legacy fallback rule"}];
      if (library && op === "experience.library") return {
        project_id: "id-alpha", next: null, discovery: {enabled:false, version:null},
        items: [{case_id:"saved", version:"v4", created_at:"2026-12-13", reason:"Compare saved revisions",
          integrity:"complete", needs_review:false}],
      };
      if (library && op === "experience.share.suggest") {
        snapshots.set("alpha", [save, share]);
        return {...share, project_id:"id-alpha", status:"pending"};
      }
      if (op === "project.overview") return { projects: ["alpha", "beta"].map(name => ({
        name, workspace: `C:/fixture/${name}`, project_id: name==="alpha"?alphaId:`id-${name}`,
        runtime_summary: { state_available: true, daemon_online: false },
      })) };
      if (op === "project.enter") return { ok: true, name: args.name };
      if (op === "project.list") return ["alpha","beta","gamma"].map(name => ({name,project_id:"id-"+name}));
      if (op === "runtime.status") return { state_available: true, daemon_online: false, processes: {} };
      if (op === "config.get") return { language: "en", verbose: false };
      if (op === EXPERIENCE_PENDING_LIST) {
        if (hold) {
          const paused = hold;
          hold = undefined;
          return paused;
        }
        return { project_id: args.project==="alpha"?alphaId:`id-${args.project}`, items: snapshots.get(args.project) };
      }
      if (op === "runtime.btw" && draft) {
        const pendingReply = btwReceipt;
        btwReceipt = undefined;
        await pendingReply;
        const note = args.experience_review?.working_draft?.note;
        const excerpt = args.experience_review?.working_draft?.excerpt;
        if (excerpt !== undefined) return {answer:"Revised excerpt", experience_draft:{excerpt:excerpt + " Revised by BTW."}};
        return note === undefined ? {answer:'{"reason":"BTW grounded draft"}',
          experience_draft:{reason:"BTW grounded draft"}} : {
          answer:"Revised use", experience_draft:{note:note + " Clarified by BTW."},
        };
      }
      if (op === EXPERIENCE_PENDING_OPEN || op === EXPERIENCE_PENDING_RESOLVE ||
          (draft && [EXPERIENCE_PENDING_REVISE, EXPERIENCE_PENDING_SOURCE, EXPERIENCE_PENDING_BTW].includes(op))) {
        const items = snapshots.get(args.project) ?? [];
        const item = items.find(candidate => candidate.pending_id === args.pending_id);
        if (!item || item.version !== args.version) throw new NativeOperationError("EXPERIENCE_VERSION_CHANGED", "Read the current candidate", {});
        const identity = { ...item, project_id: args.project==="alpha"?alphaId:`id-${args.project}` };
        if (op === EXPERIENCE_PENDING_OPEN && failPreview) {
          failPreview = false;
          throw new Error("Preview read failed.");
        }
        if (op === EXPERIENCE_PENDING_REVISE) {
          if (args.patch.excerpt !== undefined) shareExcerpt = args.patch.excerpt;
          if (item.kind === "instance_to_abstract" && args.patch.index_hints) shareHints = args.patch.index_hints;
          const next = { ...item, version: item.version === "v1" ? "v2" : "v3", summary: args.patch.reason ?? args.patch.note ?? item.summary };
          snapshots.set(args.project, items.map(candidate => candidate === item ? next : candidate));
          event({ event: EXPERIENCE_PENDING_CHANGED, project: args.project, project_id: identity.project_id });
          return { ...next, project_id: identity.project_id, status: "pending" };
        }
        if (op === EXPERIENCE_PENDING_SOURCE) {
          if (failSource) { failSource = false; throw new Error("Source read failed."); }
          return {text:args.offset ? "Second excerpt" : "Retained evidence",
            next_offset:args.offset + 17, has_more:pages && args.offset === 0};
        }
        if (op === EXPERIENCE_PENDING_BTW) return { ...identity, context_id: "bounded-context",
          service: "model.test", model: "project-model", context: { kind: item.kind,
            draft: args.working_draft ?? { reason: item.summary },
            evidence: [{ seq: 5, tool: "read_file", excerpt: "Retained evidence" }] } };
        if (op === EXPERIENCE_PENDING_OPEN && item.kind === "abstract_to_instance") return {
          ...identity, status: "pending",
          candidate: { question: "Which design reveals problems earlier?", draft: {
            note: item.summary, outcome: "adapted", claims: [{
              id: "local", text: "Design B showed the mismatch during setup.", evidence: [], inspiration: ["old"],
              observation: { seq: 5, source: 1, conditions: "Same scripted input." },
            }],
          } },
          parents: [{ id: "old", share_id: "share-prior", title: "Field comparison", available: true }],
          preview: { events: [{ seq: 5, event: "tool_result", tool_name: "read_file",
            sources: [{ kind: "event", state: "available" }, { kind: "detail", state: "available" }] }] },
        };
        if (op === EXPERIENCE_PENDING_OPEN) return item.kind === "run_to_instance"
          ? { ...identity, status: "pending", candidate: { first_seq: 5, last_seq: 5, integrity: "complete" },
               preview: { reason: item.summary, events: [{ seq: 5, event: "tool_result", tool_name: "read_file",
                 ...(draft ? { sources: [{ kind: "file_content", state: "available" }] } : {}) }] } }
          : { ...identity, status: "pending", candidate: { title: "Share the comparison", excerpt: shareExcerpt,
              audience: library && item.version === "v1" ? [] : [{ project: "beta", project_id: "id-beta", access: "excerpt" }], keywords: [], originals: [],
              ...(shareHints.length ? { index_hints: shareHints } : {}) },
              ...(draft ? {preview: {events: [{seq: 7, event:"tool_result", tool_name:"read_file",
                sources:[{kind:"file_content",state:"available"}]}]}} : {}) };
        snapshots.set(args.project, items.filter(candidate => candidate !== item));
        event({ event: EXPERIENCE_PENDING_CHANGED, project: args.project, project_id: identity.project_id });
        if (decisionReceipt) {
          const paused = decisionReceipt;
          decisionReceipt = undefined;
          await paused;
        }
        return { ...identity, status: args.action === "accept" ? "committed" : "discarded" };
      }
      return {};
    },
  };
  const root = renderSync(<InputProvider>{content ?? <App client={client}/>}</InputProvider>, {
    stdin, stdout, stderr, patchConsole: false, exitOnCtrlC: false,
  });
  const ink: any = instances.get(stdout);
  ink.setAltScreenActive(true);
  ink.onRender();
  const view = () => {
    const screen = ink.frontFrame.screen;
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char || " ").join(""));
  };
  const pause = (ms = 110) => new Promise(resolve => setTimeout(resolve, ms));
  const send = async (key: string) => { stdin.write(key); await pause(); };
  const locate = (text: string) => {
    const lines = view();
    const row = lines.findIndex(line => line.includes(text));
    if (row < 0) throw new Error("No visible text: " + text);
    return {row, col: lines[row]!.indexOf(text)};
  };
  return {
    snapshots, calls, pendingReads, decisions, view,
    libraryReader(read:(before:unknown)=>unknown){libraryRead=read;},
    rebindAlpha(){alphaId="new-alpha";event({event:"project_lifecycle_changed"});},
    simulateReadFailures() { failPreview = true; failSource = true; pages = true; },
    text: () => view().join("\n"),
    pause,
    send,
    write: (value: string) => stdin.write(value),
    locate,
    isAction: (text: string) => {
      const {row, col} = locate(text);
      return ink.isActionAt(col, row);
    },
    click: async (text: string, count: 1 | 2 = 1) => {
      const {row, col} = locate(text);
      await send(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`.repeat(count));
    },
    event,
    holdNextRead: (deferred: Promise<unknown>) => { hold = deferred; },
    holdNextDecision: (deferred: Promise<void>) => { decisionReceipt = deferred; },
    holdNextBtw: (deferred: Promise<void>) => { btwReceipt = deferred; },
    resize: async (columns: number) => { stdout.columns = columns; stdout.emit("resize"); await pause(220); },
    close: () => { root.unmount(); root.cleanup(); stdin.destroy(); stdout.destroy(); stderr.destroy(); },
  };
}

test("the app notifications drawer opens both pending kinds in the shared experience list", async () => {
  const ui = fixture();
  try {
    await ui.pause();
    await ui.send("\r");
    expect(ui.pendingReads()).toEqual([{ op: EXPERIENCE_PENDING_LIST, args: {
      project: "alpha", expected_project_id: "id-alpha",
    } }]);
    const notice = "Notifications (2)";
    expect(ui.view().find(line => line.includes(notice))?.indexOf(notice)).toBe(100 - notice.length - 1);
    await ui.resize(34);
    expect(ui.text()).toContain("Notices 2");
    await ui.resize(100);

    await ui.send("local chat draft");
    await ui.send("\t");
    await ui.send("\r");
    expect(ui.text()).toContain("Experience pending (2)");
    expect(ui.text()).toContain("local chat draft");
    await ui.send("\r");
    expect(ui.text()).toContain("experience (2)");
    expect(ui.text()).toContain("Awaiting project save · Preserve the run");
    expect(ui.text()).toContain("Awaiting sharing · Share the comparison");
    await ui.send("\x1b[B");
    await ui.send("\r");
    expect(ui.text()).toContain("Approved readers");
    await ui.send("\x1b");
    await ui.send("\x1b");
    expect(ui.text()).toContain("Experience pending (2)");
    await ui.send("\x1b");
    expect(ui.text()).toContain("local chat draft");
    expect(ui.text()).toContain(notice);
    expect(ui.pendingReads()).toHaveLength(1);
    expect(ui.calls.some(call => call.op.startsWith("experience.") && call.op !== EXPERIENCE_PENDING_LIST)).toBe(false);

    await ui.click(notice);
    await ui.click("Experience pending (2)");
    expect(ui.view().some(line => line.trim() === "Notifications")).toBe(false);
    expect(ui.text()).toContain("Experience pending (2)");
    await ui.send("\r");
    expect(ui.text()).toContain("Awaiting project save · Preserve the run");
    await ui.click("Awaiting sharing · Share the comparison", 2);
    expect(ui.text()).toContain("Approved readers");
    await ui.send("\x1b");
    await ui.send("\x1b");
    await ui.send("\x1b");
    await ui.send("\t");
    await ui.send("\x15");
    await ui.send("/");
    await ui.send("runtime");
    await ui.send("\r");
    expect(ui.text()).toContain("experience (2)");
    await ui.send("\r");
    await ui.send("\r");
    expect(ui.text()).toContain("Awaiting sharing · Share the comparison");

    ui.event({ event: EXPERIENCE_PENDING_CHANGED, project: "alpha", project_id: "wrong-project" });
    ui.event({ event: EXPERIENCE_PENDING_CHANGED, project: "beta", project_id: "id-beta" });
    ui.event({ event: "lessons_harvested", project: "alpha", count: 50 });
    await ui.pause();
    expect(ui.pendingReads()).toHaveLength(1);

    const changed = { event: EXPERIENCE_PENDING_CHANGED, project: "alpha", project_id: "id-alpha" };
    await ui.send("\r");
    expect(ui.text()).toContain("Original evidence");
    ui.snapshots.set("alpha", [{ ...save, version: "v2", summary: "Updated run preview" }, share]);
    ui.event(changed);
    await ui.pause();
    expect(ui.text()).toContain("Updated run preview");
    expect(ui.text()).not.toContain("Original evidence");

    ui.snapshots.set("alpha", [share]);
    ui.event(changed);
    ui.event(changed);
    await ui.pause();
    expect(ui.text()).toContain("experience (1)");
    expect(ui.text()).not.toContain("Preserve the run");
    expect(ui.pendingReads()).toHaveLength(4);
    ui.snapshots.set("alpha", []);
    ui.event(changed);
    await ui.pause();
    expect(ui.text()).toContain("No pending experience.");
    expect(ui.text()).not.toContain("experience (");

    ui.holdNextRead(Promise.resolve({ project_id: "id-beta", items: [save] }));
    ui.event(changed);
    await ui.pause();
    expect(ui.text()).toContain("Pending experience is unavailable.");
    expect(ui.text()).not.toContain("Preserve the run");
    await ui.send("\r");
    expect(ui.text()).toContain("No pending experience.");

    await ui.send("\x1b");
    await ui.send("\x1b");
    await ui.send("\x1b");
    expect(ui.text()).not.toContain("Notifications");
  } finally {
    ui.close();
  }
}, 15000);

test("experience review defers, saves a run, and confirms exactly the previewed sharing scope", async () => {
  const ui = fixture(true, undefined, true);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.send("\r");
    await ui.send("\r");
    expect(ui.text()).toContain("read_file");
    expect(ui.text()).not.toContain("5 read_file");
    expect(ui.text()).toContain("Review project save");
    expect(ui.text()).toContain("2. Save to project");
    await ui.send("\r");
    expect(ui.text()).toContain("Awaiting project save · Preserve the run");
    expect(ui.decisions()).toHaveLength(0);

    await ui.send("\r");
    await ui.click("Save to project");
    expect(ui.decisions()).toHaveLength(0);
    let deliver!: () => void;
    ui.holdNextDecision(new Promise(resolve => { deliver = resolve; }));
    await ui.send("\r");
    expect(ui.text()).toContain("Recording decision…");
    await ui.send("\r");
    expect(ui.decisions()).toEqual([{ op: EXPERIENCE_PENDING_RESOLVE, args: {
      project: "alpha", expected_project_id: "id-alpha", pending_id: "save-1", version: "v1", action: "accept",
    } }]);
    deliver();
    await ui.pause();
    expect(ui.text()).toContain("Experience saved to project.");
    expect(ui.text()).toContain("experience (1)");

    await ui.send("\r");
    expect(ui.text()).toContain("beta · Read excerpt");
    expect(ui.text()).toContain("Reviewed excerpt");
    expect(ui.text()).toContain("Review sharing");
    const shareOption = ui.view().findIndex(line => line.includes("2. Confirm sharing"));
    expect(ui.text()).not.toContain("Later");
    expect(ui.text()).toContain("1. Back to list");
    expect(shareOption).toBeGreaterThan(ui.view().findIndex(line => line.includes("1. Back to list")));
    await ui.click("Confirm sharing", 2);
    expect(ui.decisions().at(-1)?.args).toEqual({
      project: "alpha", expected_project_id: "id-alpha", pending_id: "share-1", version: "v1", action: "accept",
    });
    expect(ui.text()).toContain("Experience shared with the approved projects.");
    expect(ui.text()).toContain("No pending experience.");
  } finally {
    ui.close();
  }
});

test("all three review cards use the same numbered actions and inert descriptions", async () => {
  const ui = fixture(true, undefined, true, true);
  ui.snapshots.set("alpha", [save, share, {pending_id:"use-1",version:"v1",kind:"abstract_to_instance",summary:"Compare conditions"}]);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (3)");
    await ui.click("Experience pending (3)",2);
    for (const [label,confirm] of [["Awaiting project save","Save to project"],["Awaiting sharing","Confirm sharing"],
      ["Awaiting use review","Save project use"]]) {
      await ui.click(label,2);
      expect(ui.text()).not.toContain("Later");
      expect(ui.text()).not.toContain("Ask BTW");
      for (const [index,option] of ["View sources","Edit draft",confirm,"Discard candidate"].entries()) {
        expect(ui.isAction((index+1)+". "+option)).toBe(true);
        const line = ui.view().findIndex(row => row.includes((index+1)+". "+option));
        const description = ui.view()[line+1]!.replace(/^[^a-zA-Z]+/,"").split("  ")[0]!;
        expect(description.length).toBeGreaterThan(10);
        expect(ui.isAction(description)).toBe(false);
        if (index === 1) await ui.click(description,2);
      }
      await ui.click("Discard candidate");
      await ui.send("\x1b");
      expect(ui.text()).toContain("Pending experience");
    }
    expect(ui.decisions()).toHaveLength(0);
    expect(ui.calls.some(call => call.op === EXPERIENCE_PENDING_REVISE || call.op === EXPERIENCE_PENDING_BTW)).toBe(false);
  } finally { ui.close(); }
}, 15000);

test("an unavailable review or source can be retried and double-clicks open exactly one source page", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    ui.simulateReadFailures();
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.click("Experience pending (2)", 2);
    await ui.click("Awaiting project save", 2);
    expect(ui.text()).not.toContain("Save to project");
    await ui.click("Retry preview",2);
    await ui.click("View sources",2);
    expect(ui.text()).not.toContain("5/0");
    await ui.click("read_file · File contents");
    expect(ui.calls.some(call => call.op === EXPERIENCE_PENDING_SOURCE)).toBe(false);
    await ui.click("read_file · File contents",2);
    expect(ui.text()).toContain("Source unavailable.");
    expect(ui.text()).not.toContain("Reading source");
    await ui.click("Retry",2);
    expect(ui.text()).toContain("Retained evidence");
    await ui.click("Next excerpt");
    expect(ui.text()).toContain("Retained evidence");
    await ui.send("\r");
    expect(ui.text()).toContain("Second excerpt");
    await ui.click("Previous excerpt",2);
    expect(ui.text()).toContain("Retained evidence");
    expect(ui.calls.filter(call => call.op === EXPERIENCE_PENDING_SOURCE).map(call => call.args.offset))
      .toEqual([0,0,17,0]);
    await ui.send("\x1b");
    await ui.send("\x1b");
    await ui.send("\r");
    expect(ui.text()).toContain("Experience sources");
    expect(ui.decisions()).toHaveLength(0);
  } finally { ui.close(); }
}, 15000);

test("sharing keeps local grants out of BTW, merges the reply with the manual edit and requires separate approval", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.click("Experience pending (2)",2);
    await ui.click("Awaiting sharing",2);
    await ui.click("Edit draft",2);
    await ui.send(" Keep this.");
    await ui.click("beta",2);
    await ui.send("\x1b[D");
    await ui.send("\r");
    await ui.send("\t");
    await ui.send("\t");
    expect(ui.text()).toContain("Tell BTW what to change");
    const working = ui.calls.find(call => call.op === EXPERIENCE_PENDING_BTW)?.args.working_draft;
    expect(working).toEqual({title:"Share the comparison",excerpt:"Reviewed excerpt Keep this.",keywords:[]});
    await ui.click("View what will be sent");
    expect(ui.text()).toContain("Retained evidence");
    expect(ui.text()).not.toContain("id-beta");
    await ui.send("\t");
    await ui.send("Clarify.");
    await ui.send("\r");
    await ui.click("Use suggestion",2);
    expect(ui.text()).toContain("Discover only");
    expect(ui.calls.some(call => call.op === EXPERIENCE_PENDING_REVISE)).toBe(false);
    await ui.send(" Checked.");
    await ui.send("\x13");
    expect(ui.calls.find(call=>call.op===EXPERIENCE_PENDING_REVISE)?.args.patch).toEqual({
      excerpt:"Reviewed excerpt Keep this. Revised by BTW. Checked.",
      audience:[{project:"beta", project_id:"id-beta",access:"discover"}],
    });
    expect(ui.decisions()).toHaveLength(0);
    await ui.click("Confirm sharing",2);
    expect(ui.decisions().map(c=>c.args.version)).toEqual(["v2"]);
  } finally { ui.close(); }
},15000);

test("a sharing reviewer can exclude an index hint before approving the revised version", async () => {
  const ui = fixture(true, undefined, true, true, [
    {path:["Readiness", "Independent signal"], aliases:[], relation:"An indicator moved before the latch."},
  ]);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.send("\r");
    await ui.click("Awaiting sharing", 2);
    expect(ui.text()).toContain("Shared search hints");
    expect(ui.text()).toContain("Independent signal");
    expect(ui.isAction("Independent signal")).toBe(false);
    await ui.click("Edit draft", 2);
    await ui.click("Independent signal");
    await ui.send("\r");
    await ui.send("\x1b[C");
    expect(ui.text()).toContain("Excluded");
    await ui.send("\x13");
    expect(ui.calls.find(call => call.op === EXPERIENCE_PENDING_REVISE)?.args).toEqual({
      project: "alpha", expected_project_id: "id-alpha", pending_id: "share-1",
      version: "v1", patch: {index_hints: []},
    });
    expect(ui.text()).not.toContain("Independent signal");
    expect(ui.decisions()).toHaveLength(0);
    await ui.click("Confirm sharing", 2);
    expect(ui.decisions().map(call => call.args.version)).toEqual(["v2"]);
  } finally {
    ui.close();
  }
}, 15000);

test("a use review edits in place, lends unsaved text to BTW, then saves exactly the reviewed version", async () => {
  const ui = fixture(true, undefined, true, true);
  ui.snapshots.set("alpha", [{pending_id: "use-1", version: "v1", kind: "abstract_to_instance",
    summary: "Measure time to first feedback."}]);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (1)");
    await ui.click("Experience pending (1)", 2);
    await ui.send("\r");
    expect(ui.text()).toContain("Inspired by · Field comparison");
    expect(ui.text()).toContain("Observed in this run · read_file · Details");
    expect(ui.text()).not.toContain("5/1");
    expect(ui.text()).toContain("How the reference was used");
    expect(ui.text()).not.toContain("Notifications (1)");
    expect(ui.isAction("View sources")).toBe(true);
    expect(ui.isAction("Read the evidence retained for this use.")).toBe(false);
    expect(ui.isAction("Edit draft")).toBe(true);
    expect(ui.isAction("Edit the draft directly or ask BTW to help.")).toBe(false);
    await ui.click("Edit the draft directly or ask BTW to help.", 2);
    expect(ui.text()).toContain("Review project use");
    await ui.click("Edit draft");
    await ui.send("\r");
    expect(ui.text()).toContain("Pending draft");
    await ui.send("\x15");
    await ui.send("Review feedback before confirmation.");
    await ui.send("\t");
    expect(ui.text()).toContain("Review feedback before confirmation.");
    expect(ui.text()).toContain("Tell BTW what to change");
    expect(ui.calls.find(call => call.op === EXPERIENCE_PENDING_BTW)?.args.working_draft)
      .toEqual({note:"Review feedback before confirmation.", outcome:"adapted"});
    expect(ui.calls.some(call => call.op === "runtime.btw" || call.op === EXPERIENCE_PENDING_REVISE)).toBe(false);
    let reply!: () => void;
    ui.holdNextBtw(new Promise<void>(resolve => { reply = resolve; }));
    await ui.send("Clarify the timing.");
    await ui.send("\r");
    expect(ui.calls.find(call => call.op === "runtime.btw")?.args.experience_review).toEqual({
      project_id:"id-alpha", pending_id:"use-1", version:"v1", context_id:"bounded-context", approved:true,
      working_draft:{note:"Review feedback before confirmation.",outcome:"adapted"},
    });
    expect(ui.text()).not.toContain("Tell BTW what to change");
    expect(ui.text()).not.toContain("Use suggestion");
    reply();
    await ui.pause();
    const rows = ui.view();
    const actionRow = rows.findIndex(row => row.includes("Return to editor"));
    expect(rows[actionRow]).toContain("Use suggestion");
    const followUpRow = rows.findIndex(row => row.includes("Follow-up"));
    expect(followUpRow).toBeGreaterThan(-1);
    expect(followUpRow).toBeLessThan(actionRow);
    expect(ui.text()).toContain("Review feedback before confirmation. Clarified by BTW.");
    await ui.send("Keep the observation explicit.");
    await ui.send("\r");
    expect(ui.calls.filter(call => call.op === "runtime.btw").at(-1)?.args.question)
      .toBe("Keep the observation explicit.");
    await ui.click("Use suggestion");
    expect(ui.text()).toContain("Follow-up");
    await ui.send("\r");
    await ui.send("\r");
    await ui.send("More local detail.");
    await ui.click("Ask BTW to redraft");
    expect(ui.calls.filter(call=>call.op===EXPERIENCE_PENDING_BTW).at(-1)?.args.working_draft)
      .toEqual({note:"Review feedback before confirmation. Clarified by BTW.\nMore local detail.",outcome:"adapted"});
    await ui.send("A further clarification.");
    await ui.send("\r");
    await ui.click("Return to editor");
    await ui.send("\r");
    expect(ui.text()).not.toContain("Use suggestion");
    await ui.send("\x13");
    expect(ui.text()).toContain("Review feedback before confirmation.");
    expect(ui.calls.find(call => call.op === EXPERIENCE_PENDING_REVISE)?.args.patch)
      .toEqual({note:"Review feedback before confirmation. Clarified by BTW.\nMore local detail."});
    await ui.click("Save project use");
    expect(ui.decisions()).toHaveLength(0);
    await ui.send("\r");
    expect(ui.decisions()).toEqual([{op: EXPERIENCE_PENDING_RESOLVE, args: {
      project: "alpha", expected_project_id: "id-alpha", pending_id: "use-1", version: "v2", action: "accept",
    }}]);
    expect(ui.text()).toContain("Use saved to project.");
  } finally {
    ui.close();
  }
}, 15000);

test("source review and both draft paths leave confirmation bound to the last saved version", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.send("\r");
    await ui.send("\r");
    await ui.click("View sources");
    expect(ui.calls.some(call => call.op === EXPERIENCE_PENDING_SOURCE)).toBe(false);
    await ui.send("\r");
    await ui.send("\r");
    expect(ui.text()).toContain("Retained evidence");
    await ui.send("\x1b");
    await ui.send("\x1b");
    await ui.click("Edit draft");
    await ui.send("\r");
    expect(ui.text()).toContain("Reason to keep");
    await ui.send("\x15");
    await ui.send("Manual draft");
    await ui.send("\x13");
    expect(ui.text()).toContain("Manual draft");
    expect(ui.decisions()).toHaveLength(0);
    expect(ui.text()).not.toContain("Ask BTW to redraft");
    await ui.click("Edit draft", 2);
    await ui.send(" Second pass.");
    await ui.click("Ask BTW to redraft");
    expect(ui.text()).toContain("model.test");
    expect(ui.text()).toContain("Tell BTW what to change");
    const working = ui.calls.find(call => call.op === EXPERIENCE_PENDING_BTW)?.args.working_draft;
    expect(working).toEqual({first_seq:5,last_seq:5,reason:"Manual draft Second pass."});
    expect(ui.calls.some(call => call.op === "runtime.btw")).toBe(false);
    await ui.send("Clarify the observation");
    await ui.send("\r");
    expect(ui.calls.find(call => call.op === "runtime.btw")?.args.experience_review).toEqual({
      project_id: "id-alpha", pending_id: "save-1", version: "v2", context_id: "bounded-context", approved: true, working_draft:working,
    });
    expect(ui.text()).toContain("Return to editor");
    await ui.click("Use suggestion",2);
    expect(ui.text()).toContain("Reason to keep");
    expect(ui.text()).toContain("Unsaved changes");
    await ui.send(" Final.");
    await ui.send("\x13");
    expect(ui.text()).toContain("BTW grounded draft Final.");
    expect(ui.decisions()).toHaveLength(0);
    await ui.click("Save to project");
    await ui.send("\r");
    expect(ui.decisions().map(call => call.args.version)).toEqual(["v3"]);
  } finally {
    ui.close();
  }
}, 15000);

test("a changed experience revision returns to review before the new candidate can be discarded", async () => {
  const ui = fixture(true, undefined, true);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.click("Notifications (2)");
    await ui.send("\r");
    await ui.send("\r");
    expect(ui.text()).toContain("Complete selection");
    ui.snapshots.set("alpha", [{ ...save, version: "v2", summary: "Current selection" }, share]);
    await ui.click("Save to project");
    await ui.send("\r");
    expect(ui.text()).toContain("This candidate changed.");
    expect(ui.text()).toContain("Awaiting project save · Current selection");
    expect(ui.text()).not.toContain("Experience saved to project.");

    await ui.send("\r");
    await ui.click("Discard candidate");
    expect(ui.text()).toContain("Remove this candidate from pending review.");
    expect(ui.decisions()).toHaveLength(1);
    await ui.send("\r");
    expect(ui.decisions().at(-1)?.args).toEqual({
      project: "alpha", expected_project_id: "id-alpha", pending_id: "save-1", version: "v2", action: "discard",
    });
    expect(ui.text()).toContain("Candidate discarded.");
    expect(ui.text()).toContain("Awaiting sharing · Share the comparison");
  } finally {
    ui.close();
  }
});

test("a late project snapshot never enters the next project and revisiting reads from the host", async () => {
  const ui = fixture();
  let resolveOld!: (value: unknown) => void;
  ui.holdNextRead(new Promise(resolve => { resolveOld = resolve; }));
  try {
    await ui.pause();
    await ui.send("\r");
    expect(ui.pendingReads()).toHaveLength(1);
    await ui.send("\x1b[D");
    await ui.send("\x1b[B");
    await ui.send("\r");
    expect(ui.pendingReads().at(-1)?.args).toEqual({ project: "beta", expected_project_id: "id-beta" });
    resolveOld({ project_id: "id-alpha", items: [save] });
    await ui.pause();
    expect(ui.text()).not.toContain("Notifications");
    await ui.send("\x1b[D");
    await ui.send("\x1b[A");
    await ui.send("\r");
    expect(ui.pendingReads().at(-1)?.args).toEqual({ project: "alpha", expected_project_id: "id-alpha" });
    expect(ui.text()).toContain("Notifications (2)");
    await ui.send("/");
    await ui.send("runtime lesson");
    await ui.send("\r");
    expect(ui.text()).toContain("experience (2)");
    await ui.send("\r");
    expect(ui.text()).toContain("Awaiting sharing · Share the comparison");
  } finally {
    ui.close();
  }
});

test("saved experience creates only a private proposal, opens the right review and requires explicit audience", async () => {
  const ui = fixture(true, undefined, true, true, [], true);
  ui.snapshots.set("alpha", [save]);
  try {
    await ui.pause();
    for (const key of ["\r", "/", "runtime lesson", "\r"]) await ui.send(key);
    expect(ui.text()).toContain("Saved experience");
    expect(ui.text()).toContain("Compare saved revisions");
    expect(ui.text()).not.toContain("Legacy proposals");
    expect(ui.calls.some(c=>c.op==="lesson.list")).toBe(false);
    await ui.click("Compare saved revisions");
    expect(ui.text()).not.toContain("Prepare sharing draft");
    await ui.send("\r");
    await ui.click("Prepare sharing draft");
    expect(ui.calls.some(c => c.op === "experience.share.suggest")).toBe(false);
    await ui.send("\r");
    await ui.pause();
    expect(ui.calls.find(c => c.op === "experience.share.suggest")?.args).toMatchObject({
      project:"alpha", expected_project_id:"id-alpha", case_id:"saved", version:"v4",
    });
    expect(ui.text()).toContain("Review sharing");
    expect(ui.text()).not.toContain("Confirm sharing");
    await ui.send("\r");
    await ui.click("beta", 2);
    for (const key of ["\x1b[C", "\x1b[C", "\r", "\x13"]) await ui.send(key);
    expect(ui.calls.find(c => c.op === EXPERIENCE_PENDING_REVISE)?.args.patch).toMatchObject({
      audience: [{project:"beta",project_id:"id-beta",access:"excerpt"}],
    });
    expect(ui.text()).toContain("Confirm sharing");
    expect(ui.decisions()).toHaveLength(0);
    await ui.click("Confirm sharing", 2);
    expect(ui.decisions()).toHaveLength(1);
    expect(ui.decisions()[0]!.args).toMatchObject({pending_id:"share-1",version:"v2",action:"accept"});
    expect(ui.calls.some(c => c.op === "experience.share.egress")).toBe(false);
  } finally {
    ui.close();
  }
});

test("unsubmitted edits survive tab switches and snapshot failure, Esc discards only the local draft", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    await ui.pause();
    for (const key of ["\r", "\t", "\r", "\r", "\r"]) await ui.send(key);
    await ui.click("Edit draft", 2);
    await ui.send(" KEEP-946");
    await ui.click("contract");
    expect(ui.text()).not.toContain("KEEP-946");
    await ui.click("experience");
    expect(ui.view().map(row=>row.trim()).join("\n")).toContain("Preserve the run\nOriginal evidence KEEP-946");
    await ui.send("\r");
    ui.holdNextRead(Promise.resolve({project_id:"another-project",items:[share]}));
    ui.event({event:EXPERIENCE_PENDING_CHANGED,project:"alpha",project_id:"id-alpha"});
    await ui.pause();
    expect(ui.text()).toContain("Cannot verify this draft");
    expect(ui.text()).toContain("KEEP-946");
    await ui.send("\x13");
    expect(ui.calls.some(c=>c.op===EXPERIENCE_PENDING_REVISE)).toBe(false);
    await ui.send("\r");
    expect(ui.text()).toContain("KEEP-946");
    expect(ui.text()).not.toContain("Cannot verify");
    await ui.send("\x1b");
    expect(ui.text()).toContain("Review project save");
    await ui.click("Edit draft",2);
    expect(ui.text()).not.toContain("KEEP-946");
    expect(ui.decisions()).toHaveLength(0);
  } finally { ui.close(); }
}, 10000);

test("an obsolete draft is read-only and never applies to the replacement version", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    await ui.pause();
    for (const key of ["\r", "\t", "\r", "\r", "\r"]) await ui.send(key);
    await ui.click("Edit draft",2);
    await ui.send("local-only");
    ui.snapshots.set("alpha", [{...save,version:"v2",summary:"Updated note"}]);
    ui.event({event:EXPERIENCE_PENDING_CHANGED,project:"alpha",project_id:"id-alpha"});
    await ui.pause();
    expect(ui.text()).toContain("read-only");
    expect(ui.text()).toContain("local-only");
    for (const key of ["\x13", "\t", "\r"]) await ui.send(key);
    expect(ui.calls.some(c=>[EXPERIENCE_PENDING_REVISE,EXPERIENCE_PENDING_BTW].includes(c.op))).toBe(false);
    await ui.send("\x1b");
    await ui.send("\r");
    await ui.click("Edit draft",2);
    expect(ui.text()).toContain("Updated note");
    expect(ui.text()).not.toContain("local-only");
  } finally { ui.close(); }
}, 10000);

test("a replacement project never inherits the suspended editor even for a repeated candidate identity", async()=>{
  const ui=fixture(true,undefined,true,true);
  try{
    await ui.pause();
    for (const key of ["\r", "\t", "\r", "\r", "\r"]) await ui.send(key);
    await ui.click("Edit draft",2);
    await ui.send("private-old-project");
    await ui.click("contract");
    ui.rebindAlpha();
    await ui.pause(300);
    expect(ui.pendingReads().at(-1)?.args.expected_project_id).toBe("new-alpha");
    await ui.click("experience");
    await ui.send("\r");
    await ui.send("\r");
    await ui.click("Edit draft",2);
    expect(ui.text()).toContain("Preserve the run");
    expect(ui.text()).not.toContain("private-old-project");
  }finally{ui.close();}
},10000);

test("search reads the current project's saved library across pages and opens the reviewed entry",async()=>{
  const ui=fixture(true,undefined,true,true,[],true);
  const title="Keep the missing-file observation";
  ui.libraryReader(before=>({
    project_id:"id-alpha",discovery:{enabled:false,version:null},next:before===null?25:null,
    items:[{case_id:before===null?"different":"saved",version:"v4",created_at:"2026-12-13",
      reason:before===null?"Different summary":title+"\nInspection details.",needs_review:false}],
  }));
  try{
    await ui.pause();
    for(const key of ["\r","/","runtime lesson","\r"])await ui.send(key);
    expect(ui.text()).not.toContain("No lessons recorded");
    const beforeSearch=ui.calls.length;
    await ui.click("Search",2);
    await ui.send(title);
    expect(ui.text()).toContain(title);
    await ui.send("\r");
    expect(ui.calls.slice(beforeSearch).filter(c=>c.op==="experience.library").map(c=>c.args)).toEqual(
      [null,25].map(before=>({project:"alpha",expected_project_id:"id-alpha",before})));
    expect(ui.calls.some(c=>c.op==="lesson.search"||c.op==="experience.shared.search"||c.op==="experience.open")).toBe(false);
    expect(ui.text()).not.toContain("Different summary");
    await ui.send("\r");
    expect(ui.text()).toContain("Inspection details.");
    expect(ui.text()).toContain("Prepare sharing draft");
    expect(ui.calls.some(c=>c.op==="experience.share.suggest")).toBe(false);
  }finally{ui.close();}
},10000);

test("saved search distinguishes a missing match, a mismatched project, a retry and corrected text",async()=>{
  const ui=fixture(true,undefined,true,true,[],true);
  let valid=false;
  ui.libraryReader(()=>({project_id:valid?"id-alpha":"id-beta",discovery:{enabled:false,version:null},next:null,
    items:[{case_id:"case",version:"v1",question:"Read boundaries",reason:valid?"":"Private note",
      outcome:"idea",needs_review:true}]}));
  try{
    await ui.pause();
    for(const key of ["\r","/","runtime lesson","\r"])await ui.send(key);
    await ui.click("Search",2);await ui.send("read");await ui.send("\r");
    expect(ui.text()).toContain("Could not load. Retry");
    expect(ui.text()).not.toContain("Read boundaries");
    expect(ui.text()).not.toContain("Private note");
    valid=true;await ui.send("\r");
    expect(ui.text()).toContain("Needs review · Read boundaries");
    await ui.send("\r");
    expect(ui.text()).not.toContain("Prepare sharing draft");
    await ui.send("\x1b");await ui.send("\x1b");await ui.send(" nothing");await ui.send("\r");
    expect(ui.text()).toContain("No matching saved cases.");
  }finally{ui.close();}
},10000);

test("legacy search stays explicit with a current library and remains available on an older host",async()=>{
  for(const library of [true,false]){
    const ui=fixture(true,undefined,true,true,[],library);
    try{
      await ui.pause();
      for(const key of ["\r","/","runtime lesson","\r"])await ui.send(key);
      if(library)await ui.click("Legacy lessons",2);
      const beforeSearch=ui.calls.length;
      await ui.click(library?"Search legacy":"Search",2);
      await ui.send("fallback");await ui.send("\r");
      expect(ui.text()).toContain("Legacy fallback rule");
      expect(ui.calls.slice(beforeSearch).some(c=>c.op==="experience.library")).toBe(false);
      if(library){
        await ui.send("\x1b");await ui.send("\x1b");
        expect(ui.text()).toContain("Compare saved revisions");
      }
    }finally{ui.close();}
  }
},10000);

test("the active form and manual edit survive leaving the tab and recovery before a single save",async()=>{
  const ui=fixture(true,undefined,true,true,[],true);
  ui.snapshots.set("alpha",[share]);
  try{
    await ui.pause();
    for(const key of ["\r","\t","\r","\r","\r","\r"])await ui.send(key);
    await ui.send(" Keep local");
    await ui.click("Title",2);
    await ui.send(" updated");
    await ui.click("contract");
    await ui.send("\x1b");
    expect(ui.text()).toContain("Reviewed excerpt Keep local");
    expect(ui.text()).toContain("Share the comparison updated");
    ui.holdNextRead(Promise.resolve(null));
    ui.event({event:EXPERIENCE_PENDING_CHANGED,project:"alpha",project_id:"id-alpha"});
    await ui.pause();
    expect(ui.text()).toContain("Cannot verify");
    await ui.click("Retry",2);
    await ui.send("\x13");
    expect(ui.calls.filter(c=>c.op===EXPERIENCE_PENDING_REVISE).map(c=>c.args)).toEqual([
      {project:"alpha",expected_project_id:"id-alpha",pending_id:share.pending_id,version:share.version,
        patch:{title:"Share the comparison updated",excerpt:"Reviewed excerpt Keep local"}},
    ]);
    expect(ui.decisions()).toHaveLength(0);
  }finally{ui.close();}
},10000);

test("search can continue past its page budget without claiming absence or reading hidden fields",async()=>{
  const ui=fixture(true,undefined,true,true,[],true);
  let beforeSearch=0;
  const pages=()=>ui.calls.slice(beforeSearch).filter(c=>c.op==="experience.library").map(c=>c.args.before);
  ui.libraryReader(before=>({
    project_id:"id-alpha",discovery:{enabled:false,version:null},next:before===1?null:Number(before??6)-1,
    items:[{case_id:"case"+before,version:"v1",question:"Which conditions?",needs_review:false,
      reason:before===1?"REVIEWED  METHOD":"Different answer",nomination:{reason:"reviewed method"}}],
  }));
  try{
    await ui.pause();
    for(const key of ["\r","/","runtime lesson","\r"])await ui.send(key);
    beforeSearch=ui.calls.length;
    await ui.click("Search",2);await ui.send("reviewed method");await ui.send("\r");
    expect(pages()).toEqual([null,5,4,3,2]);
    expect(ui.text()).toContain("Search older cases");
    expect(ui.text()).not.toContain("No matching saved cases.");
    expect(ui.text()).not.toContain("Which conditions?");
    await ui.send("\r");
    expect(pages()).toEqual([null,5,4,3,2,1]);
    await ui.click("Which conditions?",2);
    expect(ui.text()).toContain("REVIEWED  METHOD");
  }finally{ui.close();}
},10000);

test("a host without the capability receives no unimplemented pending request", async () => {
  const ui = fixture(false);
  try {
    await ui.pause();
    await ui.send("\r");
    await ui.send("/");
    await ui.send("runtime");
    await ui.send("\r");
    expect(ui.text()).toContain("experience");
    expect(ui.text()).not.toContain("Notifications");
    expect(ui.pendingReads()).toHaveLength(0);
  } finally {
    ui.close();
  }
});

test("the notification drawer routes different groups to their own destinations", async () => {
  const opened: string[] = [];
  function TestDrawer() {
    const [selection, setSelection] = React.useState("");
    return <FooterDrawer terminalRows={28}>
      <NotificationDrawer groups={[
        { id: "experience", label: { en: "Experience pending", zh: "经验待办" }, count: 2,
          onOpen: () => opened.push("experience") },
        { id: "collaboration", label: { en: "Collaboration pending", zh: "协作待办" }, count: 1,
          onOpen: () => opened.push("collaboration") },
      ]} selection={selection} onSelect={setSelection} onDismiss={() => opened.push("dismiss")}/>
    </FooterDrawer>;
  }
  const ui = fixture(true, <TestDrawer/>);
  try {
    await ui.pause();
    expect(ui.text()).toContain("Experience pending (2)");
    expect(ui.text()).toContain("Collaboration pending (1)");
    expect(ui.view().some(line => line.trim() === "Notifications")).toBe(false);
    await ui.send("\x1b[B");
    await ui.send("\r");
    await ui.click("Experience pending (2)");
    expect(opened).toEqual(["collaboration"]);
    await ui.send("\r");
    await ui.click("Collaboration pending (1)", 2);
    await ui.send("\x1b");
    expect(opened).toEqual(["collaboration", "experience", "collaboration", "dismiss"]);
  } finally {
    ui.close();
  }
});

test("a single read follows project selection, including a change of direction", async () => {
  const ui = fixture();
  try {
    await ui.pause();
    await ui.send("\x1b[B\x1b[A\x1b[B\r");
    expect(ui.calls.filter(c => c.op === "project.enter").map(c => c.args.name)).toEqual(["beta"]);
  } finally { ui.close(); }
});

test("a click and Enter in one input read enter the clicked project just once", async () => {
  const ui = fixture();
  try {
    await ui.pause();
    const {row, col} = ui.locate("beta");
    const click = "\x1b[<0;" + (col + 1) + ";" + (row + 1);
    await ui.send(click + "M" + click + "m\r");
    expect(ui.calls.filter(c => c.op === "project.enter").map(c => c.args.name)).toEqual(["beta"]);
  } finally { ui.close(); }
});

test("a separate Enter cannot overtake a long burst of navigation", async () => {
  const ui = fixture();
  try {
    await ui.pause();
    ui.write("\x1b[B\x1b[A".repeat(60) + "\x1b[B");
    await ui.pause(0);
    ui.write("\r");
    const opened = () => ui.calls.filter(c => c.op === "project.enter").map(c => c.args.name);
    for (let i = 0; i < 100 && !opened().length; i++) await ui.pause(20);
    expect(opened()).toEqual(["beta"]);
  } finally { ui.close(); }
});

test("same-read pending selection opens the right draft, and preview never sends it", async () => {
  const ui = fixture(true, undefined, true, true);
  try {
    await ui.pause();
    for (const key of ["\r", "\t", "\r", "\r"]) await ui.send(key);
    await ui.send("\x1b[B\r");
    expect(ui.calls.filter(c => c.op === EXPERIENCE_PENDING_OPEN).map(c => c.args.pending_id)).toEqual(["share-1"]);
    await ui.click("Edit draft", 2);
    await ui.send("\t");
    await ui.send("Check this note");
    await ui.send("\x1bm\r");
    expect(ui.text()).toContain("Hide send preview");
    expect(ui.calls.some(c => c.op === "runtime.btw")).toBe(false);
    expect(ui.decisions()).toHaveLength(0);
  } finally { ui.close(); }
});

for (const revoke of [false, true]) test("moving back and confirming never changes sharing, revoke=" + revoke, async () => {
  const ui = fixture(true, undefined, true, true, [], true);
  try {
    await ui.pause();
    for (const key of ["\r", "/", "runtime lesson", "\r"]) await ui.send(key);
    for (const label of ["Shared with other projects", "Shared case"]) await ui.click(label, 2);
    expect(ui.text()).not.toContain("id-beta");
    expect(ui.text()).not.toContain("shared000");
    expect(ui.text()).toContain("beta");
    expect(ui.text()).toContain("simulated-V1");
    if (revoke) await ui.click("Revoke sharing");
    else await ui.send("\x1b[B");
    await ui.send("\x1b[A".repeat(revoke ? 2 : 1) + "\r");
    expect(ui.calls.filter(c => ["experience.share.egress", "experience.share.revoke"].includes(c.op))).toHaveLength(0);
    expect(ui.text()).toContain("Shared case");
    expect(ui.text()).not.toContain("Revoke sharing");
  } finally { ui.close(); }
});
