import {expect, test} from "bun:test";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve, sep} from "node:path";

const linux = process.platform === "linux" ? test : test.skip;
const sample = "求和\n$$\\sum_{i=1}^n i$$\n";
const probe = [
  'import {clipboardTransfer} from "@anthropic/ink"',
  'import {readClipboard} from "./src/utils/clipboard.ts"',
  'const before=await readClipboard()',
  'const start=performance.now()',
  'const transfer=clipboardTransfer(process.env.SAMPLE)',
  'const ok=await transfer.native',
  'const elapsed=performance.now()-start',
  'const sequence=await transfer.sequence',
  'console.log(JSON.stringify({before,ok,elapsed,sequence,after:await readClipboard()}))',
].join(";\n");

function fixture(helpers: Record<string, string>, env: Record<string, string> = {}) {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, "gitgo-clip-"));
  try {
    for (const [name, script] of Object.entries(helpers)) {
      writeFileSync(join(dir, name), "#!/bin/sh\nset -eu\n" + script + "\n", {mode: 0o700});
    }
    const file = join(dir, "selection");
    writeFileSync(file, "old\n");
    const processResult = Bun.spawnSync([process.execPath, "-e", probe], {
      cwd: resolve(import.meta.dir, "../.."),
      env: {PATH: dir, SAMPLE: sample, SELECTION: file, HOME: dir, DISPLAY: ":123", ...env},
      stdout: "pipe", stderr: "pipe", timeout: 6000,
    });
    expect(processResult.exitCode, processResult.stderr.toString()).toBe(0);
    return JSON.parse(processResult.stdout.toString());
  } finally {
    if (!resolve(dir).startsWith(parent + sep + "gitgo-clip-")) throw new Error("Unexpected temporary path");
    rmSync(dir, {recursive: true, force: true});
  }
}

linux("X11 accepts the writer exit without awaiting EOF from the clipboard owner", () => {
  const result = fixture({
    "wl-paste": "exit 1",
    xclip: 'if [ "$1" = -o ]; then /bin/cat "$SELECTION"; else /bin/cat > "$SELECTION"; /bin/sleep 2 & fi',
  });
  expect(result.before).toBe("old\n");
  expect(result.ok).toBe(true);
  expect(result.after).toBe(sample);
  expect(result.elapsed).toBeLessThan(1500);
}, 8000);

linux("xsel alone works for both directions and preserves the last newline", () => {
  const result = fixture({
    xsel: 'test "$1" = --clipboard\ncase "$2" in --output) /bin/cat "$SELECTION";; --input) /bin/cat > "$SELECTION";; *) exit 2;; esac',
  });
  expect(result.before).toBe("old\n");
  expect(result.ok).toBe(true);
  expect(result.after).toBe(sample);
}, 8000);

linux("Wayland reads with no added newline, unavailable writers leave OSC 52 unconfirmed", () => {
  const wayland = fixture({
    "wl-paste": 'test "$1" = --no-newline\n/bin/cat "$SELECTION"',
    "wl-copy": '/bin/cat > "$SELECTION"',
  }, {WAYLAND_DISPLAY: "wayland-999"});
  expect(wayland.ok).toBe(true);
  expect(wayland.after).toBe(sample);
  const ssh = fixture({xclip: 'if [ "$1" = -o ]; then /bin/cat "$SELECTION"; else /bin/cat > "$SELECTION"; fi'},
    {SSH_CONNECTION: "test"});
  expect(ssh.after).toBe("old\n");
  for (const fallback of [fixture({}), fixture({xclip: "exit 1", xsel: "exit 1"}), ssh]) {
    expect(fallback.ok).toBe(false);
    expect(fallback.sequence).toContain(Buffer.from(sample).toString("base64"));
  }
}, 10000);
