import {terminalCodepointWidth} from "../../vendor/ink/src/core/terminalWidth.js";

const defaultMarker = "❯";
let userMarker = defaultMarker;

/** Keep markers to one cell in the fixed gutter, using the visible console's font report when available. */
export function configureTerminalMarkers(missingGlyphs?: readonly string[]) {
  const missing = new Set(missingGlyphs);
  const fits = (glyph: string) => !missing.has(glyph) && terminalCodepointWidth(glyph.charCodeAt(0)) === 1;
  userMarker = fits(defaultMarker) ? defaultMarker : fits("›") ? "›" : ">";
}

export function userMessageMarker(): string {
  return userMarker;
}
