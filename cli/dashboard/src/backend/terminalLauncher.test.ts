import { describe, expect, test } from "bun:test";
import {
  globalConfigPath,
  isShellLauncherProcess,
  shouldRelaunchInConfiguredTerminal,
  terminalChildCommand,
  relaunchInConfiguredTerminal,
  acceptTerminalHandoff,
  assertInteractiveTerminal,
  ensureWindowsUtf8Console,
  transferTerminalOwner,
  currentFrontendOrigin,
} from "./terminalLauncher.js";
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import {DASHBOARD_TERMINAL_PROFILE} from './windowsTerminalProfile.js';

describe("installed terminal launcher", () => {
  test("skip the console command only after checking both active Windows code pages", async () => {
    for (const [input, output, expected] of [[65001, 65001, 0], [936, 65001, 1], [65001, 936, 1], [0, 0, 1]] as const) {
      let calls = 0;
      await ensureWindowsUtf8Console("win32", true, async () => [input, output], () => {calls++;});
      expect(calls).toBe(expected);
    }
    let fallback = 0;
    await ensureWindowsUtf8Console("win32", true, async () => {throw new Error("no native probe");},
      () => {fallback++;});
    expect(fallback).toBe(1);
  });

  test("redirected Windows and Unix launches leave the terminal alone", async () => {
    const calls: string[] = [];
    for (const [platform, interactive] of [["win32", false], ["darwin", true], ["linux", true]] as const) {
      await ensureWindowsUtf8Console(platform, interactive, async () => {
        calls.push("probe");
        return [936, 936];
      }, () => {calls.push("apply");});
    }
    expect(calls).toEqual([]);
  });

  test("relaunch decisions need no parent-process probe", () => {
    expect(shouldRelaunchInConfiguredTerminal({compiled: true, platform: "win32", argv: ["gitgo.exe", "--attached"],
      config: {terminal: "git_bash", command: "verified", args: []}})).toBeFalse();
    expect(shouldRelaunchInConfiguredTerminal({compiled: true, platform: "win32", argv: ["gitgo.exe"],
      config: {terminal: "current", command: "", args: []}})).toBeFalse();
    expect(shouldRelaunchInConfiguredTerminal({compiled: true, platform: "win32", argv: ["gitgo.exe"],
      config: {terminal: "git_bash", command: "verified", args: []}})).toBeTrue();
  });
  test("noninteractive child cannot acknowledge formal terminal readiness", () => {
    expect(() => assertInteractiveTerminal({isTTY: false}, {isTTY: true})).toThrow("TERMINAL_NOT_INTERACTIVE");
    expect(() => assertInteractiveTerminal({isTTY: true}, {isTTY: false})).toThrow("TERMINAL_NOT_INTERACTIVE");
    expect(() => assertInteractiveTerminal({isTTY: true}, {isTTY: true})).not.toThrow();
  });
  test("a new packaged invocation from a shell uses the saved preference", () => {
    expect(shouldRelaunchInConfiguredTerminal({
      compiled: true, platform: "win32", argv: ["gitgo.exe"],
      config: {terminal: "auto", command: "", args: []},
    })).toBeTrue();
  });

  test("handoff releases the original backend first and restores it on failure", async () => {
    const events: string[] = [];
    const client = {close: async () => {events.push("close");}, start: async () => {events.push("restart");}};
    const result = await transferTerminalOwner(client, async () => {
      events.push("launch"); return {launched: false, message: "failed"};
    });
    expect(events).toEqual(["close", "launch", "restart"]);
    expect(result.launched).toBeFalse();
    events.length = 0;
    await transferTerminalOwner(client, async () => {events.push("launch"); return {launched: true, message: "ready"};});
    expect(events).toEqual(["close", "launch"]);
  });

  test("actual origin follows the current host environment, not next-launch preference", () => {
    expect(JSON.parse(currentFrontendOrigin({WT_SESSION: "session"}, "win32")).terminal).toBe("windows_terminal");
    const origin = JSON.stringify({version: 1, terminal: "git_bash", platform: "win32", source: "terminal_handoff"});
    expect(currentFrontendOrigin({GITGO_FRONTEND_ORIGIN: origin, WT_SESSION: "stale"}, "win32")).toBe(origin);
    expect(shouldRelaunchInConfiguredTerminal({compiled: true, platform: "win32", argv: ["gitgo.exe", "--attached"],
      config: {terminal: "git_bash", command: "any", args: []}})).toBeFalse();
  });

  test("relaunches an Explorer invocation exactly once", () => {
    const config = {terminal: "auto" as const, command: "", args: []};
    expect(isShellLauncherProcess("explorer.exe")).toBeTrue();
    expect(shouldRelaunchInConfiguredTerminal({
      compiled: true, platform: "win32", argv: ["gitgo.exe"],
      config,
    })).toBeTrue();
    expect(shouldRelaunchInConfiguredTerminal({
      compiled: true, platform: "win32", argv: ["gitgo.exe", "--attached"],
      config,
    })).toBeFalse();
  });

  test("reuses an interactive Windows terminal and keeps deliberate profile switches", () => {
    const config = {terminal: "windows_terminal" as const, command: "wt.exe", args: []};
    const options = {compiled: true, platform: "win32" as const, argv: [], interactive: true, config};
    const origin = currentFrontendOrigin({WT_SESSION: "session"}, "win32");
    expect(shouldRelaunchInConfiguredTerminal({...options, origin})).toBeFalse();
    expect(shouldRelaunchInConfiguredTerminal({...options, selected: "auto"})).toBeFalse();
    expect(shouldRelaunchInConfiguredTerminal({...options, origin, interactive: false})).toBeTrue();
    expect(shouldRelaunchInConfiguredTerminal({...options, origin, argv: ["--windows-terminal-profile"]})).toBeTrue();
  });

  test("managed switches launch the stable bootstrap and forward Dashboard flags", () => {
    const config = {terminal: "windows_terminal" as const, command: "wt.exe", args: []};
    const bootstrap = "C:/Gitgo/bootstrap/gitgo-host/gitgo-host.exe";
    const result = terminalChildCommand(config, bootstrap, ["--runtime", "bun"], undefined,
      ["--gitgo-internal-role", "managed-launch"]);
    expect(result?.args.slice(-6)).toEqual([bootstrap, "--gitgo-internal-role", "managed-launch", "--attached", "--runtime", "bun"]);
  });

  test("builds Windows Terminal and configurable terminal child commands", () => {
    expect(terminalChildCommand(
      {terminal: "windows_terminal", command: "", args: []},
      "C:\\Gitgo\\gitgo.exe", ["5"], "C:\\WindowsApps\\wt.exe",
    )).toEqual({
      command: "C:\\WindowsApps\\wt.exe",
      args: ["new-tab", "--profile",DASHBOARD_TERMINAL_PROFILE,"--", "C:\\Gitgo\\gitgo.exe", "--attached", "5"],
    });
    expect(terminalChildCommand(
      {terminal: "custom", command: "wezterm.exe", args: ["start", "--"]},
      "C:\\Gitgo\\gitgo.exe", [],
    )).toEqual({
      command: "wezterm.exe",
      args: ["start", "--", "C:\\Gitgo\\gitgo.exe", "--attached"],
    });
  });

  test("uses the global config location or the explicit isolation path", () => {
    expect(globalConfigPath({}, "C:\\Users\\Ada", "win32"))
      .toBe("C:\\Users\\Ada\\.gitgo\\config.json");
    expect(globalConfigPath(
      {GITGO_CONFIG_PATH: "C:\\Temp\\isolated.json"}, "ignored", "win32",
    ))
      .toBe("C:\\Temp\\isolated.json");
    expect(globalConfigPath({}, "/Users/ada", "darwin"))
      .toBe("/Users/ada/.gitgo/config.json");
  });

  test("source entry precedes flags and key automation is not repeated in the child", () => {
    const child = terminalChildCommand({terminal: "git_bash", command: "git-bash.exe", args: ["bash-args"]},
      "bun.exe", ["C:\\source folder\\main.tsx", "--attached", "--smoke-input-b64", "keys", "--smoke-project", "existing project"]);
    expect(child?.args).toEqual(["--dir", process.cwd(), "bash-args", "bun.exe", "C:\\source folder\\main.tsx", "--attached", "--smoke-project", "existing project"]);
  });

  test("a new unverified DLL blocks launch even when checked images have not changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gitgo-dependency-test-"));
    const path = join(dir, "never-run.exe");
    const dll = join(dir, "injected.dll");
    writeFileSync(path, "unchanged image");
    writeFileSync(dll, "unknown library");
    try {
      const result = await relaunchInConfiguredTerminal({terminal: "git_bash", command: path, args: [],
        identity: {verified: true, files: [{path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex")}],
          directories: [{path: dir, files: []}]}});
      expect(result.launched).toBeFalse();
      expect(result.message).toContain("TERMINAL_IDENTITY_CHANGED");
    } finally {unlinkSync(dll); unlinkSync(path); rmdirSync(dir);}
  });

  test("changed verified binary is rejected before any child is launched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gitgo-identity-test-"));
    const path = join(dir, "never-run.exe");
    writeFileSync(path, "changed bytes");
    try {
      const result = await relaunchInConfiguredTerminal({terminal: "git_bash", command: path, args: [],
        identity: {verified: true, files: [{path, sha256: "old-fingerprint"}]} });
      expect(result.launched).toBeFalse();
      expect(result.message).toContain("TERMINAL_IDENTITY_CHANGED");
    } finally { unlinkSync(path); rmdirSync(dir); }
  });

  test("expired handoff is rejected and ready acknowledgement is explicit", () => {
    const directory = mkdtempSync(join(tmpdir(), "gitgo-terminal-"));
    const path = join(directory, "handoff.json");
    const token = randomUUID();
    const argv = ["--launcher-handoff", path, "--launcher-handoff-token", token];
    const previous = {...process.env};
    try {
      writeFileSync(path, JSON.stringify({token, status: "pending", expiresAt: Date.now() - 1, environment: {}}));
      expect(() => acceptTerminalHandoff(argv)).toThrow("expired");
      writeFileSync(path, JSON.stringify({token, status: "pending", expiresAt: Date.now() + 5000, environment: {
        GITGO_CONFIG_PATH: "isolated.json", GITGO_LAUNCH_SESSION: "session.json", GITGO_ALT_SCREEN: "0",
        GITGO_OBSERVER_DIR: "private-capture", GITGO_OBSERVER_TRIAL_PLAN: "private-plan.json",
        GITGO_LAUNCH_SESSION_TOKEN: token, ATTACKER_SETTING: "ignored"}}));
      const acknowledge = acceptTerminalHandoff(argv);
      expect(process.env.GITGO_CONFIG_PATH).toBe("isolated.json");
      expect(process.env.GITGO_ALT_SCREEN).toBe("0");
      expect(process.env.GITGO_LAUNCH_SESSION).toBe("session.json");
      expect(process.env.GITGO_OBSERVER_DIR).toBe("private-capture");
      expect(process.env.GITGO_OBSERVER_TRIAL_PLAN).toBe("private-plan.json");
      expect(process.env.GITGO_LAUNCH_SESSION_TOKEN).toBe(token);
      expect(process.env.ATTACKER_SETTING).toBeUndefined();
      expect(JSON.parse(readFileSync(path, "utf8")).status).toBe("pending");
      acknowledge!();
      expect(JSON.parse(readFileSync(path, "utf8")).status).toBe("ready");
      writeFileSync(path, JSON.stringify({token, status: "pending", expiresAt: Date.now() + 5000, environment: {}}));
      acceptTerminalHandoff(argv);
      expect(process.env.GITGO_LAUNCH_SESSION).toBeUndefined();
      expect(process.env.GITGO_ALT_SCREEN).toBeUndefined();
      expect(process.env.GITGO_LAUNCH_SESSION_TOKEN).toBeUndefined();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      unlinkSync(path); rmdirSync(directory);
    }
  });

  // Windows process creation can block before JS receives spawn/exit (measured
  // ~9s on the real host). Test-runner timeout is not the handoff deadline.
  test("a launcher exiting successfully without a ready child retains the original terminal", async () => {
    const result = await relaunchInConfiguredTerminal({terminal: "custom", command: process.execPath,
      args: ["-e", "process.exit(0)", "--"]}, process.execPath, [], {timeoutMs: 200});
    expect(result.launched).toBeFalse();
    expect(result.message).toContain("did not become ready");
  }, 30000);

  test("a failing launcher retains the original terminal with an error", async () => {
    const result = await relaunchInConfiguredTerminal({terminal: "custom", command: process.execPath,
      args: ["-e", "process.exit(7)", "--"]}, process.execPath, [], {timeoutMs: 500});
    expect(result.launched).toBeFalse();
    expect(result.message).toContain("exited (7)");
  }, 30000);

  test("child acknowledgement rather than spawn alone completes the handoff", async () => {
    const program = `const fs = require('node:fs'); const i = process.argv.indexOf('--launcher-handoff');
      const path = process.argv[i+1]; const ticket = JSON.parse(fs.readFileSync(path,'utf8'));
      fs.writeFileSync(path, JSON.stringify({...ticket,status:'ready'}));`;
    const result = await relaunchInConfiguredTerminal({terminal: "custom", command: process.execPath,
      args: ["-e", program, "--"]}, process.execPath, [], {timeoutMs: process.platform === "win32" ? 20000 : 2000});
    expect(result.launched).toBeTrue();
  }, 30000);

  test("readiness written after the ticket deadline is rejected", async () => {
    const program = `const fs = require('node:fs'); const i = process.argv.indexOf('--launcher-handoff');
      const path = process.argv[i+1]; const ticket = JSON.parse(fs.readFileSync(path,'utf8'));
      setTimeout(() => fs.writeFileSync(path, JSON.stringify({...ticket,status:'ready'})), 50);`;
    const result = await relaunchInConfiguredTerminal({terminal: "custom", command: process.execPath,
      args: ["-e", program, "--"]}, process.execPath, [], {timeoutMs: 1});
    expect(result.launched).toBeFalse();
    expect(result.message).toContain("did not become ready");
  }, 30000);
});
