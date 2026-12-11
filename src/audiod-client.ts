/**
 * Client for the native `audiod` daemon (see native/).
 *
 * Protocol: one flat JSON object per line in each direction over a Unix
 * domain socket. Every reply carries a boolean `ok`; failures look like
 * `{"ok":false,"error":"...","code"?:number}`.
 *
 * Two kinds of failure are kept apart because callers treat them differently:
 *  - DaemonError: the daemon answered and refused the request (for example
 *    "Device not found"). The answer is authoritative and goes to the caller.
 *  - DaemonConnectionError: the daemon could not be reached or did not send a
 *    usable reply. Callers may fall back to another mechanism.
 */

import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { spawnDetached, type SpawnDetachedFn } from "./exec.js";
import { errorMessage, logToStderr, type Logger } from "./text.js";
import { VERSION } from "./version.js";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The daemon replied with `ok: false`. */
export class DaemonError extends Error {
  /** Platform status code reported by the daemon, when there is one. */
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "DaemonError";
    this.code = code;
  }
}

/** The daemon could not be reached, or its reply was unusable. */
export class DaemonConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DaemonConnectionError";
  }
}

// ---------------------------------------------------------------------------
// Reply shapes
// ---------------------------------------------------------------------------

const replySchema = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
  code: z.number().optional(),
});

const pingSchema = z.object({ version: z.string(), pid: z.number() });

const deviceSchema = z.object({
  id: z.number(),
  uid: z.string(),
  name: z.string(),
  transport: z.string(),
  input_channels: z.number(),
  output_channels: z.number(),
  sample_rate: z.number(),
  is_default_output: z.boolean(),
  is_default_input: z.boolean(),
  /** 0.0 - 1.0, or null when the device has no readable volume control. */
  volume: z.number().nullable(),
  muted: z.boolean(),
  /** -1 when no process holds exclusive access. */
  hog_pid: z.number(),
});

const listDevicesSchema = z.object({ devices: z.array(deviceSchema) });

const statusSchema = z.object({
  default_output: z.string().nullable(),
  default_output_id: z.number().nullable(),
  default_input: z.string().nullable(),
  default_input_id: z.number().nullable(),
  volume: z.number().nullable(),
  volume_pct: z.number().nullable(),
  muted: z.boolean(),
});

const volumeSchema = z.object({
  device: z.string(),
  volume: z.number(),
  volume_pct: z.number(),
  muted: z.boolean(),
});

const setDefaultSchema = z.object({ device: z.string(), id: z.number() });
const setVolumeSchema = z.object({ device: z.string(), volume_pct: z.number() });
const muteSchema = z.object({ device: z.string(), muted: z.boolean() });
const hogSchema = z.object({ device: z.string(), hog_pid: z.number() });

export type NativeDevice = z.infer<typeof deviceSchema>;
export type NativeStatus = z.infer<typeof statusSchema>;
export type NativeVolume = z.infer<typeof volumeSchema>;
export type NativePing = z.infer<typeof pingSchema>;
export type NativeSetDefault = z.infer<typeof setDefaultSchema>;
export type NativeSetVolume = z.infer<typeof setVolumeSchema>;
export type NativeMute = z.infer<typeof muteSchema>;
export type NativeHog = z.infer<typeof hogSchema>;

/** Requests are flat objects: the daemon accepts strings, numbers and booleans only. */
export type DaemonRequest = { cmd: string } & Record<string, string | number | boolean>;

/** The daemon operations used by the audio layer. Tests substitute a fake. */
export interface DaemonApi {
  ping(): Promise<NativePing>;
  listDevices(): Promise<NativeDevice[]>;
  status(): Promise<NativeStatus>;
  getVolume(): Promise<NativeVolume>;
  setOutput(name: string): Promise<NativeSetDefault>;
  setInput(name: string): Promise<NativeSetDefault>;
  setVolume(level: number, device?: string): Promise<NativeSetVolume>;
  mute(muted: boolean): Promise<NativeMute>;
  hog(device: string, release: boolean): Promise<NativeHog>;
}

// ---------------------------------------------------------------------------
// Socket path
// ---------------------------------------------------------------------------

/** Where the daemon listens when AUDIOD_SOCK is not set. Matches native/audiod.c. */
export function defaultSocketPath(): string {
  return join(homedir(), "Library", "Application Support", "mac-audio-router-mcp", "audiod.sock");
}

/** `$AUDIOD_SOCK` if set and non-empty, otherwise the per-user default. */
export function resolveSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AUDIOD_SOCK;
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : defaultSocketPath();
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface DaemonClientOptions {
  socketPath?: string;
  /** Give up on a request after this long. */
  timeoutMs?: number;
  /** Refuse replies larger than this. */
  maxReplyBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_REPLY_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

export class DaemonClient implements DaemonApi {
  readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly maxReplyBytes: number;

  constructor(options: DaemonClientOptions = {}) {
    this.socketPath = options.socketPath ?? resolveSocketPath();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxReplyBytes = options.maxReplyBytes ?? DEFAULT_MAX_REPLY_BYTES;
  }

  /**
   * Send one request and return the reply object of a successful (`ok: true`)
   * answer. Throws DaemonError for an `ok: false` answer and
   * DaemonConnectionError for everything else.
   */
  async request(request: DaemonRequest): Promise<Record<string, unknown>> {
    this.assertOwnSocket();
    const line = await this.exchange(`${JSON.stringify(request)}\n`);

    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      throw new DaemonConnectionError("audiod sent a reply that is not valid JSON");
    }
    const reply = replySchema.safeParse(json);
    if (!reply.success) {
      throw new DaemonConnectionError("audiod sent a reply without a boolean 'ok' field");
    }
    if (!reply.data.ok) {
      throw new DaemonError(reply.data.error ?? `audiod rejected '${request.cmd}'`, reply.data.code);
    }
    return reply.data;
  }

  async ping(): Promise<NativePing> {
    return this.call({ cmd: "ping" }, pingSchema);
  }

  async listDevices(): Promise<NativeDevice[]> {
    return (await this.call({ cmd: "list_devices" }, listDevicesSchema)).devices;
  }

  async status(): Promise<NativeStatus> {
    return this.call({ cmd: "status" }, statusSchema);
  }

  async getVolume(): Promise<NativeVolume> {
    return this.call({ cmd: "get_volume" }, volumeSchema);
  }

  async setOutput(name: string): Promise<NativeSetDefault> {
    return this.call({ cmd: "set_output", name }, setDefaultSchema);
  }

  async setInput(name: string): Promise<NativeSetDefault> {
    return this.call({ cmd: "set_input", name }, setDefaultSchema);
  }

  async setVolume(level: number, device?: string): Promise<NativeSetVolume> {
    const request: DaemonRequest =
      device === undefined ? { cmd: "set_volume", level } : { cmd: "set_volume", level, device };
    return this.call(request, setVolumeSchema);
  }

  async mute(muted: boolean): Promise<NativeMute> {
    return this.call({ cmd: "mute", muted }, muteSchema);
  }

  async hog(device: string, release: boolean): Promise<NativeHog> {
    return this.call({ cmd: "hog", device, release }, hogSchema);
  }

  private async call<T>(request: DaemonRequest, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await this.request(request));
    if (!parsed.success) {
      throw new DaemonConnectionError(`audiod sent an unexpected reply to '${request.cmd}'`);
    }
    return parsed.data;
  }

  /**
   * Refuse to talk to anything that is not a socket owned by the current user.
   * The daemon protects its side (mode 0600, peer uid check); this protects the
   * client from sending requests to a socket planted by another user when
   * AUDIOD_SOCK points at a shared directory.
   */
  private assertOwnSocket(): void {
    let info;
    try {
      info = lstatSync(this.socketPath);
    } catch (err) {
      throw new DaemonConnectionError(`audiod socket not available at ${this.socketPath}`, {
        cause: err,
      });
    }
    if (!info.isSocket()) {
      throw new DaemonConnectionError(`${this.socketPath} is not a socket`);
    }
    if (info.uid !== process.getuid?.()) {
      throw new DaemonConnectionError(`${this.socketPath} is not owned by the current user`);
    }
  }

  /** Write one line, read one line. The promise settles exactly once. */
  private exchange(requestLine: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let received = 0;
      let settled = false;

      const socket = createConnection(this.socketPath);

      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        outcome();
      };
      const fail = (message: string, cause?: unknown): void => {
        settle(() => {
          reject(new DaemonConnectionError(message, { cause }));
        });
      };

      const timer = setTimeout(() => {
        fail(`audiod did not reply within ${this.timeoutMs} ms`);
      }, this.timeoutMs);

      socket.on("connect", () => {
        socket.write(requestLine);
      });
      socket.on("data", (chunk: Buffer) => {
        const newline = chunk.indexOf(NEWLINE);
        const usable = newline >= 0 ? chunk.subarray(0, newline) : chunk;
        received += usable.length;
        if (received > this.maxReplyBytes) {
          fail(`audiod reply exceeds ${this.maxReplyBytes} bytes`);
          return;
        }
        chunks.push(usable);
        if (newline >= 0) {
          settle(() => {
            resolve(Buffer.concat(chunks).toString("utf8"));
          });
        }
      });
      socket.on("error", (err) => {
        fail(`cannot talk to audiod: ${err.message}`, err);
      });
      socket.on("close", () => {
        fail("audiod closed the connection before sending a complete reply");
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Starting the daemon
// ---------------------------------------------------------------------------

export interface EnsureDaemonOptions {
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  spawn?: SpawnDetachedFn;
  /** How often to check whether a freshly started daemon is answering. */
  pollIntervalMs?: number;
  /** How long to wait for a freshly started daemon. */
  startTimeoutMs?: number;
}

/** The daemon binary that ships with this package: <package>/native/audiod. */
export function packagedDaemonPath(): string {
  // This module is build/audiod-client.js (or src/audiod-client.ts under test),
  // so the package root is one level up in both cases.
  return fileURLToPath(new URL("../native/audiod", import.meta.url));
}

/** `$AUDIOD_BIN` if set (and then only that), otherwise the packaged binary. */
export function resolveDaemonBinary(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AUDIOD_BIN;
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : packagedDaemonPath();
}

async function isAlive(client: DaemonClient, log: Logger): Promise<boolean> {
  try {
    const { version } = await client.ping();
    if (version !== VERSION) {
      log(`audiod: daemon is version ${version} but this server is ${VERSION}; consider rebuilding it`);
    }
    return true;
  } catch {
    // An ok:false answer to ping is as unusable as no answer at all.
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Make sure a daemon is answering on the client's socket, starting one if
 * needed. "Answering" means a successful `ping` round-trip; the mere presence
 * of a socket file proves nothing.
 *
 * Set AUDIOD_AUTOSTART=0 to only connect to a daemon that is already running.
 * Returns false (never throws) when no daemon is available.
 */
export async function ensureDaemon(
  client: DaemonClient,
  options: EnsureDaemonOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const log = options.log ?? logToStderr;
  const spawn = options.spawn ?? spawnDetached;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const startTimeoutMs = options.startTimeoutMs ?? 2000;

  if (await isAlive(client, log)) return true;
  if (env.AUDIOD_AUTOSTART === "0") return false;

  const binary = resolveDaemonBinary(env);
  if (!existsSync(binary)) {
    log(`audiod: no daemon binary at ${binary} (build it with: npm run build:native)`);
    return false;
  }

  const spawned: { error?: Error } = {};
  try {
    // The daemon creates the default directory only when it picks the default
    // path itself; here the path is always passed explicitly.
    if (client.socketPath === defaultSocketPath()) {
      mkdirSync(dirname(client.socketPath), { recursive: true, mode: 0o700 });
    }
    // The daemon stays in the foreground and exits on its own if another
    // instance already serves this socket, so it is started detached and
    // never killed on a timer.
    spawn(binary, [client.socketPath], (err) => {
      spawned.error = err;
    });
  } catch (err) {
    log(`audiod: could not start ${binary}: ${errorMessage(err)}`);
    return false;
  }

  const deadline = Date.now() + startTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    if (spawned.error !== undefined) {
      log(`audiod: could not start ${binary}: ${spawned.error.message}`);
      return false;
    }
    if (await isAlive(client, log)) return true;
  }
  log(`audiod: started ${binary} but it did not answer within ${startTimeoutMs} ms`);
  return false;
}
