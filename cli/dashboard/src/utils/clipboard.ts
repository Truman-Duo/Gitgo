// src/utils/clipboard.ts — 平台剪贴板读取（Ctrl+V 粘贴）。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { linuxClipboardTools } from "@anthropic/ink";
const execute = promisify(execFile);
export const WINDOWS_CLIPBOARD_COMMAND = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write([string](Get-Clipboard -Raw))";

export async function readClipboard(): Promise<string> {
  const tools = process.platform === "win32"
    ? [{read: "powershell", options: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CLIPBOARD_COMMAND]}]
    : process.platform === "darwin" ? [{read: "pbpaste", options: []}] : linuxClipboardTools();
  const deadline = Date.now() + 3000;
  for (const {read, options} of tools) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    try {
      const result = await execute(read, options,
        {encoding: "utf-8", timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true});
      return result.stdout.replace(/\r\n?/g, "\n");
    } catch (error) {
      // Never replace an empty or oversized selection with an older one.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
    }
  }
  return "";
}
