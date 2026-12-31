// src/main.tsx
import React from "react";
import {configureTerminalWidths} from "../vendor/ink/src/core/terminalWidth.js";
import {configureTerminalMarkers} from "./theme/terminalMarkers.js";
import {createInterface} from "node:readline";
import { renderSync, AlternateScreen, Box, useTerminalSize } from "@anthropic/ink";
import { NativeHostClient, type BackendClient } from "./backend/client.js";
import { MockMcpClient } from "./mock/MockMcpClient.js";
import { setBackendClient } from "./clients.js";
import { App } from "./components/App.js";
import {LoadingStatus} from "./components/LoadingStatus.js";
import { InputProvider, type VerificationInput } from "./input/runtime.js";
import { dirname, resolve } from "node:path";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolvePythonRuntime } from "./backend/pythonRuntime.js";
import { resolveProjectRoot } from "./runtime/paths.js";
import { spawn } from "node:child_process";
import { probeRuntime, assertRuntimeSecurity, startupMark } from "../scripts/runtime.mjs";
import {configureTerminalGraphics, dashboardAlternateScreen} from "./ui/terminalGraphics.js";
import {
  acceptTerminalHandoff,
  currentFrontendOrigin,
  transferTerminalOwner,
  assertInteractiveTerminal,
  globalConfigPath,
  launcherFromInventory,
  type TerminalInventory,
  ensureWindowsUtf8Console,
  relaunchInConfiguredTerminal,
  shouldRelaunchInConfiguredTerminal,
} from "./backend/terminalLauncher.js";
import { detectTerminals, startupTerminals } from "./backend/tools.js";
import { registerLaunchSession } from "./backend/launchSession.js";
import packageInfo from "../package.json";
import {managedRoot, acquireManagedAdmission} from "./backend/managedAdmission.js";
import {profilePublishStateStore} from "./state/publishLocalState.js";
import {createFrontendObserver} from "./runtime/observer.js";

if (process.argv.includes("--version")) {
  process.stdout.write(`Gitgo ${packageInfo.version}\n`);
  process.exit(0);
}
assertRuntimeSecurity();

// Before launch-session/profile/terminal reads or writes. This also covers a
// direct active binary and the Node companion, not only the public wrapper.
const managed = managedRoot(process.execPath, import.meta.url);
let releaseManagedAdmission: (() => void) | undefined;
if (managed) {
  try { releaseManagedAdmission = await acquireManagedAdmission(managed, packageInfo.version); }
  catch { process.stderr.write("Managed installation could not safely start. Use the installed public command or recover the installation.\n"); process.exit(1); }
}

const acknowledgeHandoff = acceptTerminalHandoff();
process.env.GITGO_FRONTEND_ORIGIN = currentFrontendOrigin();
const temporaryLaunch = registerLaunchSession();
if (acknowledgeHandoff) assertInteractiveTerminal(process.stdin, process.stdout);
if (acknowledgeHandoff) process.stdout.write("\x1b]0;Gitgo - selected terminal\x07");

// Per-user Unix installers expose the public command through a symlink. Resolve
// it before locating product.json and the private Native Host beside the binary.
const EXECUTABLE_PATH = (() => {
  try { return realpathSync(process.execPath); } catch { return process.execPath; }
})();
const EXECUTABLE_DIR = dirname(EXECUTABLE_PATH);
const COMPILED = Boolean(
  process.env.GITGO_INSTALL_ROOT
  || existsSync(resolve(EXECUTABLE_DIR, "product.json"))
  || process.execPath.toLowerCase().endsWith("gitgo.exe"),
);
const GITGO_DIR = process.env.GITGO_INSTALL_ROOT
  ? resolve(process.env.GITGO_INSTALL_ROOT)
  : COMPILED ? EXECUTABLE_DIR : resolveProjectRoot(import.meta.url);
const PYTHON = resolvePythonRuntime();
const INTERNAL_HOST = (() => {
  const explicit = process.env.GITGO_HOST_EXECUTABLE || "";
  if (explicit) return explicit;
  const name = process.platform === "win32" ? "gitgo-host.exe" : "gitgo-host";
  const candidates = [
    resolve(GITGO_DIR, "internal", "gitgo-host", name),
    resolve(GITGO_DIR, "internal", name),
  ];
  return candidates.find((candidate) => {
    try { return statSync(candidate).isFile(); } catch { return false; }
  }) || "";
})();

// ── Alt-Screen vs Main-Screen ──────────────────────────────────────────
//
// Windows (ConPTY) 默认使用 alt-screen，因为主屏幕有 resize 重复渲染问题。
//
// 根因：Ink 主屏幕渲染用 \n 换行，每帧在 scrollback 中产生大量行。
//       ConPTY 的 ResizePseudoConsole 在 resize 时会 reflow scrollback
//       历史，将旧视口内容重新注入可视区域——在应用输出之后，不受 ANSI
//       控制。详见 cli/dashboard/docs/resize-duplicate-analysis.md
//
// 三种已知解法（均无法在应用层完美解决）：
//   A. 延迟重绘 debounce — resize 后等待 ConPTY reflow 完成再重绘，时机不可靠
//   B. PSEUDOCONSOLE_RESIZE_QUIRK (0x2) — 需由 PTY host（终端模拟器）设置，
//      应用层无法控制，且非所有终端支持
//   C. Alt-Screen — alt-screen 无 scrollback，ConPTY 无历史可 reflow（Claude Code 同方案）
//
// Windows 用 C 解决 ConPTY 重排。Ink 的鼠标跟踪与图形擦除也依赖备用屏，
// 因此 Linux、macOS 的交互终端走同一路径。图形仍要确认终端能力。
//
// 开关（显式，不隐藏）：
//   GITGO_ALT_SCREEN=1  → 强制 alt-screen（所有平台）
//   GITGO_ALT_SCREEN=0  → 强制主屏幕（包括 Windows，可复现 resize 重复渲染）
//   （未设置）           → 非交互 Unix 输出和受限终端保留主屏幕
// ────────────────────────────────────────────────────────────────────────
const USE_ALT_SCREEN = dashboardAlternateScreen(process.platform, process.env,
  process.platform === "win32" || Boolean(process.stdin.isTTY && process.stdout.isTTY));

function ScreenWrapper({ children }: { children: React.ReactNode }) {
  const size = useTerminalSize();
  const rows = size.rows || process.stdout.rows || 24;
  if (USE_ALT_SCREEN) {
    return <AlternateScreen mouseTracking>{children}</AlternateScreen>;
  }
  return (
    <Box flexDirection="column" height={rows} width="100%" flexShrink={0}>
      {children}
    </Box>
  );
}

const REFRESH_SEC = (() => {
  const numArg = process.argv.find((a) => /^\d+$/.test(a));
  return parseInt(numArg || "5", 10);
})();

function argumentValue(name: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || "") : "";
}

function startupSmokeTask(): {
  project: string;
  message: string;
  manualDelegation: boolean;
  autoAllowOnce: boolean;
} | undefined {
  const encoded = argumentValue("--smoke-task-b64");
  if (!encoded) return undefined;
  const message = Buffer.from(encoded, "base64").toString("utf8").trim();
  if (!message) throw new Error("--smoke-task-b64 decoded to an empty task");
  return {
    project: argumentValue("--smoke-project") || "gitgo",
    message,
    manualDelegation: process.argv.includes("--smoke-manual-delegation"),
    autoAllowOnce: process.argv.includes("--smoke-auto-allow-once"),
  };
}

function verificationInput(): VerificationInput[] | undefined {
  const encoded = argumentValue("--smoke-input-b64");
  if (!encoded) return;
  const events = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  const keys = new Set(["upArrow", "downArrow", "leftArrow", "rightArrow", "return", "escape", "ctrl", "tab"]);
  if (!Array.isArray(events) || events.length > 60 || events.some(event =>
    !Number.isInteger(event.afterMs) || event.afterMs < 0 || event.afterMs > 60000 ||
    typeof event.input !== "string" || event.input.length > 100 ||
    !event.key || Object.keys(event.key).some(key => !keys.has(key) || event.key[key] !== true))) {
    throw new Error("Invalid bounded verification input sequence");
  }
  return events;
}

async function main() {
  configureTerminalGraphics(USE_ALT_SCREEN);
  const requestedRuntime = argumentValue("--runtime") || process.env.GITGO_DASHBOARD_RUNTIME || "auto";
  if (!["auto", "bun", "node"].includes(requestedRuntime)) throw new Error("Runtime must be auto, bun, or node");
  // Native releases keep the embedded Bun fast path. Their companion bundle
  // uses the same UI and Native Host when Node is explicitly requested.
  if (COMPILED && process.versions.bun && requestedRuntime === "node") {
    const launcher = resolve(GITGO_DIR, "dashboard/scripts/launch.mjs");
    if (!existsSync(launcher)) throw new Error("Node companion bundle missing; rebuild the native release");
    const child = spawn(process.env.GITGO_NODE || "node", [launcher, "--runtime", "node", ...process.argv.slice(2)], {
      stdio: "inherit", env: {...process.env, GITGO_INSTALL_ROOT: GITGO_DIR},
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => child.kill(signal));
    child.once("error", error => { console.error(error.message); process.exit(1); });
    child.once("exit", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129)));
    return;
  }
  if (process.argv.includes("--runtime-diagnostics")) {
    console.log(JSON.stringify({runtime: process.versions.bun ? "bun" : "node",
      version: process.versions.bun || process.versions.node, compiled: COMPILED,
      stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY,
      node: probeRuntime("node", process.env.GITGO_NODE || "node")}, null, 2));
    releaseManagedAdmission?.();
    return;
  }
  startupMark("dashboard.console.begin");
  await ensureWindowsUtf8Console();
  startupMark("dashboard.console.end");
  const useMock = process.argv.includes("--mock");
  const client: BackendClient = useMock
    ? (new MockMcpClient() as unknown as BackendClient)
    : new NativeHostClient(PYTHON, GITGO_DIR, INTERNAL_HOST);
  let terminals: TerminalInventory | undefined;
  let startupNotice = "";
  const requestWindowsProfile=process.platform==='win32'&&process.argv.includes('--windows-terminal-profile')&&!process.argv.includes('--attached');
  const terminalContext = {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    origin: process.env.GITGO_FRONTEND_ORIGIN,
  };
  let renderer: ReturnType<typeof renderSync> | undefined;
  if (client instanceof NativeHostClient) {
    if (terminalContext.interactive && !process.env.GITGO_OBSERVER_DIR &&
      (process.argv.includes("--attached") || (!COMPILED && !requestWindowsProfile))) {
      let label = "Starting Gitgo…";
      try {
        const settings = JSON.parse(readFileSync(globalConfigPath(), "utf8").replace(/^\uFEFF/, ""));
        if (settings.language === "zh") label = "正在启动 Gitgo…";
      } catch {}
      renderer = renderSync(<AlternateScreen mouseTracking={false}><LoadingStatus label={label}/></AlternateScreen>,
        {exitOnCtrlC:false});
    }
    try {await client.start();}
    catch (error) {
      renderer?.unmount();
      renderer?.cleanup();
      throw error;
    }
  }
  setBackendClient(client);

  const launchInTerminal = (config: ReturnType<typeof launcherFromInventory>) =>
    managed && process.platform === "win32"
      ? relaunchInConfiguredTerminal(config, resolve(managed, "bootstrap/gitgo-host/gitgo-host.exe"),
          process.argv.slice(2), {launcherArgs: ["--gitgo-internal-role", "managed-launch"]})
      : relaunchInConfiguredTerminal(config);
  if (!useMock) {
    try {
      terminals = await (requestWindowsProfile?detectTerminals(client):startupTerminals(client, process.argv.includes("--attached"))) as TerminalInventory;
      if(requestWindowsProfile){
        const selected=terminals.options.find(option=>option.id==='windows_terminal'&&option.available);
        if(!selected)throw new Error('Windows Terminal is unavailable');
        terminals={...terminals,configured:true,effective:selected};
      }
      startupNotice = (terminals.warnings || []).join(" ");
    } catch {
      startupNotice = "Terminal detection unavailable; continuing here. Retry in /prefs work.";
    }
  }
  startupMark(terminals ? "dashboard.terminals.ready" : "dashboard.terminals.unavailable");
  if (terminals?.configured && shouldRelaunchInConfiguredTerminal({
    compiled: COMPILED||requestWindowsProfile, platform: process.platform, argv: process.argv,
    ...terminalContext, selected: terminals.selected, config: launcherFromInventory(terminals),
  })) {
    process.stderr.write("[gitgo-dashboard] Opening configured terminal…\n");
    const handoff = client instanceof NativeHostClient
      ? await transferTerminalOwner(client, () => launchInTerminal(launcherFromInventory(terminals!)))
      : await launchInTerminal(launcherFromInventory(terminals));
    if (handoff.launched) {renderer?.unmount(); renderer?.cleanup(); await client.close(); process.exit(0);}
    startupNotice = handoff.message;
  }
  if (temporaryLaunch) startupNotice = ["Temporary terminal test · isolated chat history; settings and conversations are removed when this test closes.", startupNotice].filter(Boolean).join(" ");
  if(!useMock && process.env.GITGO_OBSERVER_DIR)await client.callTool("observer.start",{},15);
  const observer=createFrontendObserver(client,{enabled:!useMock&&Boolean(process.env.GITGO_OBSERVER_DIR),
    viewport:()=>({columns:process.stdout.columns||0,rows:process.stdout.rows||0})});

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (exitCode: number): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    renderer?.unmount();
    renderer?.cleanup();
    const requireCleanExit = exitCode === 75 || (exitCode === 0 && Boolean(managed) && process.platform === "darwin");
    shutdownPromise = Promise.resolve(observer?.close()).then(()=>client instanceof NativeHostClient ? client.close(requireCleanExit) : client.close())
      .catch(() => { if (requireCleanExit) process.exit(1); })
      .then(() => { process.exit(exitCode); });
    return shutdownPromise;
  };
  // Keep the handlers installed until asynchronous Host shutdown completes.
  // Removing a once-handler during delivery can let signal-exit re-raise it.
  process.on("SIGINT", () => { void shutdown(130); });
  process.on("SIGTERM", () => { void shutdown(143); });
  process.on("SIGHUP", () => { void shutdown(129); });
  process.stdin.once("end", () => { void shutdown(0); });

  const completeTerminalSetup = async () => {
    const selected = await detectTerminals(client) as TerminalInventory;
    const config = launcherFromInventory(selected);
    if (config.terminal === "current" || (process.platform === "win32" && !shouldRelaunchInConfiguredTerminal({
      compiled: true, platform: process.platform, argv: [], ...terminalContext, selected: selected.selected, config,
    }))) return {completed: true, message: "Saved · continuing in the current terminal"};
    const handoff = client instanceof NativeHostClient
      ? await transferTerminalOwner(client, () => launchInTerminal(config))
      : await launchInTerminal(config);
    if (handoff.launched) {
      await shutdown(0);
    }
    return {completed: handoff.launched, message: handoff.message};
  };
  const consoleMetrics = terminals?.display_metrics?.kind === "windows_console" ? terminals.display_metrics : undefined;
  configureTerminalWidths(consoleMetrics?.codepoint_widths);
  configureTerminalMarkers(consoleMetrics?.missing_marker_glyphs);
  const dashboard = (
    <ScreenWrapper>
      <InputProvider verificationInput={verificationInput()} observeInput={observer?.onInput}><App
        client={client}
        publishState={profilePublishStateStore()}
        refreshSec={REFRESH_SEC}
        startupSmokeTask={startupSmokeTask()}
        startupTerminalSetup={!useMock && (!terminals || !terminals.configured)}
        startupNotice={startupNotice}
        onTerminalSetupComplete={completeTerminalSetup}
        onUpdateExit={managed && !useMock ? () => shutdown(75) : undefined}
      /></InputProvider>
    </ScreenWrapper>
  );
  if (renderer) renderer.rerender(dashboard);
  else renderer = renderSync(dashboard, {exitOnCtrlC:false, ...(observer?{onFrame:observer.onFrame}:{})});
  // Child readiness is acknowledged only after the real Host and complete
  // renderer have started, never by a hidden smoke renderer or process spawn.
  acknowledgeHandoff?.();

  await renderer.waitUntilExit();
  if (shutdownPromise) {
    await shutdownPromise;
    return;
  }
  await observer?.close();
  await client.close();
  // Ink and terminal observers may retain timers after the renderer exits.
  // The backend is already closed, so make the CLI lifecycle deterministic.
  process.exit(0);
}

main().catch(async (err) => {
  console.error("Dashboard error:", err);
  // An Explorer-created console otherwise disappears before a startup failure
  // (including duplicate profile ownership) can be read. Never hold a pipe/CI.
  if (COMPILED && process.stdin.isTTY && process.stdout.isTTY) {
    process.stdin.setRawMode?.(false);
    const input = createInterface({input: process.stdin, output: process.stderr});
    process.stderr.write("\nPress Enter to close this window.\n");
    await new Promise<void>(resolve => {
      input.once("line", () => { input.close(); resolve(); });
      input.once("close", resolve);
    });
  }
  process.exit(1);
});
