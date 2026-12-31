import {useTerminalGraphics} from "@anthropic/ink";
export type {GraphicsCapability} from "@anthropic/ink";

// Ink owns mouse reporting and raster erasure only while it owns the whole
// screen. A TTY is not evidence of Sixel support. Probe that separately.
export function dashboardAlternateScreen(platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
    interactive: boolean): boolean {
  if (env.GITGO_ALT_SCREEN === "1" || env.GITGO_ALT_SCREEN === "0") return env.GITGO_ALT_SCREEN === "1";
  if (platform === "win32") return true;
  const term = env.TERM?.trim().toLowerCase();
  return (platform === "linux" || platform === "darwin") && interactive && !!term
    && !["dumb", "unknown", "linux", "vt100"].includes(term);
}

let enabled = false;
export function configureTerminalGraphics(altScreen: boolean) {enabled = altScreen && process.env.GITGO_NO_COLOR !== "1";}
export function useGraphicsCapability() {return useTerminalGraphics(enabled);}
