// src/theme/diffLayout.ts — Diff geometry, shared by every diff renderer.
// Pure functions: terminal width → column math. No React, no per-call-site coupling.

export const DIFF_PADDING_X = 1;

/** Available content width after the background panel's horizontal padding. */
export function diffAvail(panelWidth: number): number {
  return Math.max(1, panelWidth - 2 * DIFF_PADDING_X);
}

/** Right-aligned line number (no trailing space). */
export function diffLineNo(lineNo: number | null, digits: number): string {
  return lineNo == null ? " ".repeat(digits) : String(lineNo).padStart(digits);
}

/** Single-column (unified) content width: [line number][gap][cell]. */
export function unifiedColWidth(avail: number, digits: number): number {
  return Math.max(0, avail - digits - 1);
}

/** Per-side content width for side-by-side: [num][gap][cell][gap][│][gap][num][gap][cell]. */
export function splitColWidth(avail: number, digits: number): number {
  return Math.max(0, Math.floor((avail - 2 * digits - 5) / 2));
}

/** A split row is useful only while both code cells retain readable width. */
export function canUseSplitDiff(avail: number, digits: number): boolean {
  return splitColWidth(avail, digits) >= 18;
}
