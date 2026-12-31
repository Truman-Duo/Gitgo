import {expect, test} from "bun:test";
import {dashboardAlternateScreen} from "./terminalGraphics.js";
import {graphicsCapability} from "../../vendor/ink/src/hooks/use-terminal-graphics.js";

test("the full interactive dashboard owns mouse reports on Unix without assuming graphics", () => {
  for (const platform of ["linux", "darwin"] as const) {
    const env = {TERM: "xterm-256color"};
    expect(dashboardAlternateScreen(platform, env, true)).toBe(true);
    expect(dashboardAlternateScreen(platform, env, false)).toBe(false);
    for (const TERM of [undefined, "dumb", "linux", "unknown", "vt100"]) {
      expect(dashboardAlternateScreen(platform, {TERM}, true)).toBe(false);
    }
  }
  expect(graphicsCapability([63, 1, 2, 4, 6, 9, 15, 17, 22, 28], 9, 18).sixel).toBe(true);
  expect(graphicsCapability([63, 1, 2, 6], 9, 18).sixel).toBe(false);
  expect(graphicsCapability([63, 4]).sixel).toBe(false);
});

test("explicit screen choice takes precedence and Windows keeps its resize protection", () => {
  expect(dashboardAlternateScreen("win32", {}, true)).toBe(true);
  for (const platform of ["linux", "darwin", "win32"] as const) {
    expect(dashboardAlternateScreen(platform, {TERM: "xterm", GITGO_ALT_SCREEN: "0"}, true)).toBe(false);
    expect(dashboardAlternateScreen(platform, {GITGO_ALT_SCREEN: "1"}, true)).toBe(true);
  }
});
