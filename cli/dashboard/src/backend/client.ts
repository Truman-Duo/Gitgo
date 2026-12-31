// Native Gitgo Host client. This is the Dashboard's production transport.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { startupMark, startupTiming } from "../../scripts/runtime.mjs";
import type { StreamEvent } from "../daemon/streamEvents.js";
import type { PendingDecision } from "../types.js";

export const NATIVE_PROTOCOL_VERSION = 1;

// A transport deadline says nothing about whether a requested change took effect.
export class NativeRequestTimeout extends Error {}

export class NativeOperationError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "NativeOperationError";
  }
}

export interface BackendClient {
  readonly ready: boolean;
  supportsOperation?(operation: string): boolean;
  callTool(
    operation: string,
    args?: Record<string, any>,
    timeoutSec?: number,
    onEvent?: (event: Record<string, any>) => void,
  ): Promise<any>;
  close(): Promise<void> | void;
  subscribeEvents?(listener: (event: Record<string, any>) => void): () => void;
}

type PendingRequest = {
  operation: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  expire: () => void;
  timeoutSeconds: number;
  onEvent?: (event: Record<string, any>) => void;
};

export type NativeTaskRequest = {
  project: string;
  message: string;
  expected_project_id?: string;
  expected_workspace?: string;
  max_steps?: number;
  task_kind?: string;
  manual_delegation?: boolean;
  /** Explicit decision identity; ordinary chat can never be silently reclassified. */
  decision?: Pick<PendingDecision, "task_id" | "process_id" | "decision_id">;
};

export function assertWellFormedPrompt(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error(`INPUT_ENCODING_CORRUPTED: unpaired high surrogate at offset ${index}`);
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error(`INPUT_ENCODING_CORRUPTED: unpaired low surrogate at offset ${index}`);
    }
  }
}

/**
 * Serialize the Dashboard/Host JSON-lines protocol as ASCII-only bytes.
 *
 * Bun's compiled Windows child-process stream has corrupted non-ASCII string
 * writes on some machines even when the terminal input itself was decoded
 * correctly.  Escaping every non-ASCII UTF-16 code unit keeps the pipe byte
 * stream locale- and runtime-independent; Python's JSON decoder reconstructs
 * BMP characters and surrogate pairs as the original Unicode scalar values.
 */
export function stringifyProtocolJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Protocol value is not JSON serializable");
  return encoded.replace(/[^\x00-\x7f]/g, (unit) =>
    `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function buildNativeTaskCall(args: NativeTaskRequest): {
  operation: "runtime.chat" | "runtime.decision";
  arguments: Record<string, unknown>;
} {
  assertWellFormedPrompt(args.message);
  const { decision, ...taskArgs } = args;
  const integrity = {
    ...taskArgs,
    message_utf8_sha256: createHash("sha256").update(args.message, "utf8").digest("hex"),
  };
  return decision
    ? { operation: "runtime.decision", arguments: { ...integrity,
        task_id:decision.task_id,process_id:decision.process_id,decision_id:decision.decision_id } }
    : { operation: "runtime.chat", arguments: integrity };
}

export function nativeHostCommand(
  pythonPath: string, hostExecutable = "", sourceRoot = process.cwd(),
): {command: string; args: string[]} {
  const installed = hostExecutable.trim();
  // Embedded Python can ignore cwd/PYTHONPATH and keep another checkout in
  // its ._pth. Bind the same trusted source root as the frontend via argv,
  // without changing the shared interpreter or the installed Host path.
  const bootstrap = "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); "
    + "runpy.run_module('backend.core.native_host',run_name='__main__')";
  return installed
    ? {command: installed, args: []}
    : {command: pythonPath, args: ["-u", "-c", bootstrap, sourceRoot]};
}

export class NativeHostClient implements BackendClient {
  private proc: ChildProcess | null = null;
  private requestCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private buffer = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private _ready = false;
  private startResolve?: () => void;
  private startReject?: (error: Error) => void;
  private startTimer?: ReturnType<typeof setTimeout>;
  private eventListeners = new Set<(event: Record<string, any>) => void>();
  private operations = new Set<string>();
  private readonly startupRequests = startupTiming ? new Set(["project.overview", "runtime.status"]) : undefined;
  constructor(
    private pythonPath: string,
    private gitgoDir: string,
    private hostExecutable = process.env.GITGO_HOST_EXECUTABLE || "",
  ) {}

  get ready(): boolean {
    return this._ready && Boolean(this.proc && this.proc.exitCode === null);
  }

  supportsOperation(operation: string): boolean {
    return this.ready && this.operations.has(operation);
  }

  subscribeEvents(listener: (event: Record<string, any>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const installedHost = this.hostExecutable.trim();
    const {command, args} = nativeHostCommand(this.pythonPath, installedHost, this.gitgoDir);
    startupMark("host.spawn.begin");
    const spawning = performance.now();
    this.proc = spawn(command, args, {
      stdio: ["pipe", "pipe", startupTiming ? "inherit" : "pipe"],
      cwd: installedHost ? dirname(installedHost) : this.gitgoDir,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
        // Terminal handoff must finish before creating the observer's run directory.
        ...(process.env.GITGO_OBSERVER_DIR?{GITGO_OBSERVER_DEFER_START:"1"}:{}),
      },
      windowsHide: true,
    });
    const spawned = performance.now();
    startupMark("host.spawn.return");
    this.proc.stdout!.on("data", (chunk: Buffer) => this.onData(this.stdoutDecoder.write(chunk)));
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write("[native-host] " + chunk.toString());
    });
    this.proc.on("error", (error) => this.failAll(error));
    this.proc.on("exit", (code, signal) => {
      this._ready = false;
      this.failAll(new Error(`Native host exited (code=${code}, signal=${signal})`));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        this.startResolve = resolve;
        this.startReject = reject;
        this.startTimer = setTimeout(() => {
          startupMark("host.handshake.timeout");
          reject(new Error("Native host did not complete its protocol handshake within 30s"
            + ` (spawn ${Math.round(spawned - spawning)}ms, wait ${Math.round(performance.now() - spawned)}ms)`));
        }, 30000);
      });

      startupMark("host.handshake.received");
      const capabilities = await this.callTool("host.capabilities", {}, 10);
      if (capabilities?.protocol_version !== NATIVE_PROTOCOL_VERSION) {
        throw new Error(`Native host capability mismatch: ${JSON.stringify(capabilities)}`);
      }
      this.operations = new Set(Array.isArray(capabilities.operations) ? capabilities.operations : []);
      startupMark("host.capabilities.verified");
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  callTool(
    operation: string,
    args: Record<string, any> = {},
    timeoutSec = 30,
    onEvent?: (event: Record<string, any>) => void,
  ): Promise<any> {
    if (this.startupRequests?.delete(operation)) {
      startupMark(`dashboard.first.${operation}.begin`);
      return this.request(operation, args, timeoutSec, onEvent)
        .finally(() => startupMark(`dashboard.first.${operation}.end`));
    }
    return this.request(operation, args, timeoutSec, onEvent);
  }

  private request(
    operation: string,
    args: Record<string, any>,
    timeoutSec: number,
    onEvent?: (event: Record<string, any>) => void,
  ): Promise<any> {
    if (!this.ready || !this.proc?.stdin) {
      return Promise.reject(new Error("Native host is not ready"));
    }
    const requestId = `dashboard_${Date.now()}_${++this.requestCounter}`;
    return new Promise((resolve, reject) => {
      const expire = () => {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        this.pending.delete(requestId);
        if (operation !== "host.cancel") {
          void this.request("host.cancel", { request_id: requestId }, 10).catch(() => undefined);
        }
        reject(new NativeRequestTimeout(`Native operation '${operation}' timed out after ${pending.timeoutSeconds}s`));
      };
      const timer = setTimeout(expire, timeoutSec * 1000);
      this.pending.set(requestId, { operation, resolve, reject, timer, expire, timeoutSeconds: timeoutSec, onEvent });
      this.proc!.stdin!.write(stringifyProtocolJson({
        protocol_version: NATIVE_PROTOCOL_VERSION,
        type: "request",
        request_id: requestId,
        operation,
        arguments: args,
      }) + "\n");
    });
  }

  async sendTaskStreaming(
    args: NativeTaskRequest,
    callbacks: {
      onChunk: (event: StreamEvent) => void;
      onAcknowledged?: (ack: any) => void;
      onComplete: (result: any) => void;
      onError: (error: Error) => void;
    },
    timeoutSec = 330,
  ): Promise<void> {
    try {
      const call = buildNativeTaskCall(args);
      const result = await this.request(call.operation, call.arguments, timeoutSec, (event) => {
        if (event.event === "runtime_ack") callbacks.onAcknowledged?.(event);
        else callbacks.onChunk(event as StreamEvent);
      });
      callbacks.onComplete({ outcome: result.outcome, ...result });
    } catch (error) {
      callbacks.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private onData(data: string): void {
    this.buffer += data;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch (error) {
        process.stderr.write(`[native-host] malformed protocol line: ${String(error)}\n`);
        continue;
      }
      if (message.protocol_version !== NATIVE_PROTOCOL_VERSION) {
        this.failAll(new Error(`Native protocol version mismatch: ${message.protocol_version}`));
        continue;
      }
      if (message.type === "host_started") {
        if (this.startTimer) clearTimeout(this.startTimer);
        this._ready = true;
        this.startResolve?.();
        this.startResolve = undefined;
        this.startReject = undefined;
        continue;
      }
      if (message.type === "host_rejected") {
        this.failAll(new Error(String(message.message || "Native host rejected this launch")));
        continue;
      }
      if (message.type === "protocol_error") {
        process.stderr.write(`[native-host] protocol error: ${JSON.stringify(message.error)}\n`);
        continue;
      }
      const requestId = String(message.request_id || "");
      const pending = this.pending.get(requestId);
      const eventPayload = message.type === "event" ? {
        ...(message.payload || {}),
        ...(message.project ? { project: message.project } : {}),
        ...(requestId ? { request_id: requestId } : {}),
      } : null;
      if (!pending) {
        if (eventPayload) for (const listener of this.eventListeners) listener(eventPayload);
        continue;
      }
      if (message.type === "event") {
        // Only the correlated Host acknowledgement may set the transport wait
        // budget. Ordinary token/heartbeat traffic cannot renew it forever.
        const wait = Number(message.payload?.wait_timeout_seconds);
        if (message.payload?.event === "runtime_ack" && Number.isFinite(wait) && wait > 0 && wait <= 86430) {
          clearTimeout(pending.timer);
          pending.timeoutSeconds = wait;
          pending.timer = setTimeout(pending.expire, wait * 1000);
        }
        pending.onEvent?.(eventPayload || {});
        // A daemon event is one canonical fact with two audiences: the
        // request-local stream and application read-model subscribers.
        for (const listener of this.eventListeners) listener(eventPayload || {});
        continue;
      }
      if (message.type === "response") {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        if (message.ok) pending.resolve(message.result);
        else {
          const error = message.error || {};
          pending.reject(new NativeOperationError(
            typeof error.code === "string" && error.code ? error.code : "NATIVE_ERROR",
            typeof error.message === "string" && error.message ? error.message : "Unknown error",
            error.details && typeof error.details === "object" && !Array.isArray(error.details) ? error.details : {},
          ));
        }
      }
    }
  }

  private failAll(error: Error): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startReject?.(error);
    this.startResolve = undefined;
    this.startReject = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async close(requireCleanExit = false): Promise<void> {
    const proc = this.proc;
    if (!proc) {
      if (requireCleanExit) throw new Error("Update shutdown has no live Host to confirm");
      return;
    }
    // Cancel every paid/runtime request while the native protocol is still
    // writable. Native Host maps each request to its root task or BTW sidecar;
    // daemon shutdown remains the recursive fallback if an acknowledgement is
    // lost during terminal teardown.
    const activeRequestIds = [...this.pending.entries()]
      .filter(([, pending]) => [
        "runtime.chat", "runtime.decision", "runtime.recovery.resume", "runtime.btw",
      ].includes(pending.operation))
      .map(([requestId]) => requestId);
    if (this.ready && activeRequestIds.length > 0) {
      await Promise.race([
        Promise.all(activeRequestIds.map((requestId) =>
          this.request("host.cancel", { request_id: requestId }, 5).catch(() => undefined),
        )),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    this.proc = null;
    this._ready = false;
    proc.stdin?.end();
    await new Promise<void>((resolve, reject) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        if (requireCleanExit && (proc.exitCode !== 0 || proc.signalCode)) {
          return reject(new Error("Host did not exit cleanly; update cancelled"));
        }
        return resolve();
      }
      let forced = false;
      let killedTimer: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        forced = true;
        proc.kill();
        killedTimer = setTimeout(() => reject(new Error("Native host did not exit; terminal handoff was stopped to protect shared state")), 2500);
      }, 5000);
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (killedTimer) clearTimeout(killedTimer);
        if (requireCleanExit && (forced || code !== 0 || signal)) {
          reject(new Error("Host did not exit cleanly; update cancelled"));
        } else resolve();
      });
    });
  }
}
