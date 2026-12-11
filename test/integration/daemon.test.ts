/**
 * Integration tests against the real `native/audiod` binary.
 *
 * Read-only by design: the suite only ever sends `ping`, `status`,
 * `list_devices`, `get_volume` and deliberately invalid requests. It never
 * sends a command that changes routing, volume, mute or hog state, so it is
 * safe to run on a machine that is in use.
 *
 * The daemon is started on a socket in a fresh temporary directory, never on
 * the default path. The suite is skipped when the binary has not been built
 * (`npm run build:native`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DaemonClient } from "../../src/audiod-client.js";
import { VERSION } from "../../src/version.js";

const bin = fileURLToPath(new URL("../../native/audiod", import.meta.url));

/** Longest request line the daemon accepts (LINEBUF_MAX in native/linebuf.h). */
const MAX_REQUEST_BYTES = 8192;

type Reply = Record<string, unknown>;

/**
 * Open one connection, write `lines` (each terminated with a newline) and
 * resolve with the same number of parsed reply lines.
 */
function exchange(socketPath: string, lines: string[], timeoutMs = 2000): Promise<Reply[]> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = "";

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no reply from audiod within ${timeoutMs} ms`));
    }, timeoutMs);
    const fail = (error: Error): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(lines.map((line) => `${line}\n`).join("")));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const replies = received.split("\n").slice(0, -1);
      if (replies.length < lines.length) return;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(replies.map((reply) => JSON.parse(reply) as Reply));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on("error", fail);
    socket.on("end", () => {
      fail(new Error("audiod closed the connection before replying"));
    });
  });
}

/** Send one request object on a fresh connection and return its reply. */
async function send(socketPath: string, request: Record<string, unknown>): Promise<Reply> {
  const [reply] = await exchange(socketPath, [JSON.stringify(request)]);
  if (!reply) throw new Error("audiod sent no reply");
  return reply;
}

/** Resolve with the exit code of `child` (null if a signal ended it). */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`audiod (pid ${child.pid ?? "?"}) did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** Stop a daemon started by this suite: SIGTERM first, SIGKILL as a last resort. */
async function stop(child: ChildProcess): Promise<void> {
  child.kill("SIGTERM");
  try {
    await waitForExit(child, 3000);
  } catch {
    child.kill("SIGKILL");
    await waitForExit(child, 3000);
  }
}

/**
 * Start another instance that is expected to refuse `socketPath`, and return
 * its exit code. The instance is stopped if it unexpectedly keeps running.
 */
async function exitCodeOf(socketPath: string): Promise<number | null> {
  const child = spawn(bin, [socketPath], { stdio: "ignore" });
  try {
    return await waitForExit(child, 3000);
  } catch (error) {
    await stop(child);
    throw error;
  }
}

function isNullOr(type: "string" | "number", value: unknown): boolean {
  return value === null || typeof value === type;
}

describe.skipIf(!existsSync(bin))("audiod (real binary, read-only requests)", () => {
  let dir: string;
  let sock: string;
  let daemon: ChildProcess;

  beforeAll(async () => {
    // A short path: sun_path is limited to 104 bytes on macOS.
    dir = mkdtempSync(path.join("/tmp", "mar-"));
    sock = path.join(dir, "audiod.sock");
    daemon = spawn(bin, [sock], { stdio: "ignore" });

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && daemon.exitCode === null) {
      try {
        if ((await send(sock, { cmd: "ping" })).ok === true) return;
      } catch {
        // Not listening yet.
      }
      await sleep(25);
    }
    await stop(daemon);
    throw new Error(`audiod did not answer ping within 3 s (exit code ${daemon.exitCode})`);
  });

  afterAll(async () => {
    try {
      await stop(daemon);
      expect(existsSync(sock), "audiod removes its socket on SIGTERM").toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers ping with its version and pid", async () => {
    const reply = await send(sock, { cmd: "ping" });

    expect(reply).toMatchObject({ ok: true, version: VERSION, pid: daemon.pid });
    expect(reply._us).toBeTypeOf("number");
  });

  it("reports the default devices and output volume in status", async () => {
    const reply = await send(sock, { cmd: "status" });

    expect(reply.ok).toBe(true);
    // Every value except `muted` is null on a machine without audio devices.
    expect(isNullOr("string", reply.default_output)).toBe(true);
    expect(isNullOr("number", reply.default_output_id)).toBe(true);
    expect(isNullOr("string", reply.default_input)).toBe(true);
    expect(isNullOr("number", reply.default_input_id)).toBe(true);
    expect(isNullOr("number", reply.volume)).toBe(true);
    expect(isNullOr("number", reply.volume_pct)).toBe(true);
    expect(reply.muted).toBeTypeOf("boolean");
    expect(reply._us).toBeTypeOf("number");
  });

  it("lists devices", async () => {
    const reply = await send(sock, { cmd: "list_devices" });

    expect(reply.ok).toBe(true);
    expect(Array.isArray(reply.devices)).toBe(true);

    const [first] = reply.devices as Reply[];
    if (!first) return; // No audio devices, e.g. on a CI runner.
    expect(first.id).toBeTypeOf("number");
    expect(first.uid).toBeTypeOf("string");
    expect(first.name).toBeTypeOf("string");
    expect(first.transport).toBeTypeOf("string");
    expect(first.input_channels).toBeTypeOf("number");
    expect(first.output_channels).toBeTypeOf("number");
    expect(first.sample_rate).toBeTypeOf("number");
    expect(first.is_default_output).toBeTypeOf("boolean");
    expect(first.is_default_input).toBeTypeOf("boolean");
    expect(isNullOr("number", first.volume)).toBe(true);
    expect(first.muted).toBeTypeOf("boolean");
    expect(first.hog_pid).toBeTypeOf("number");
  });

  it("answers get_volume with a volume or a descriptive error", async () => {
    const reply = await send(sock, { cmd: "get_volume" });

    if (reply.ok === true) {
      expect(reply.volume_pct).toBeTypeOf("number");
      expect(reply.volume_pct).toBeGreaterThanOrEqual(0);
      expect(reply.volume_pct).toBeLessThanOrEqual(100);
      expect(reply.muted).toBeTypeOf("boolean");
    } else {
      // No default output device, or one without a readable volume control.
      expect(reply.ok).toBe(false);
      expect(reply.error).toBeTypeOf("string");
      expect(reply.error).not.toBe("");
    }
  });

  it("rejects an unknown command", async () => {
    const reply = await send(sock, { cmd: "no_such_command" });

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("Unknown command");
    expect(reply._us).toBeTypeOf("number");
  });

  it("rejects a line that is not valid JSON", async () => {
    const [reply] = await exchange(sock, ['{"cmd":']);

    expect(reply?.ok).toBe(false);
    expect(reply?.error).toMatch(/^Invalid request/);
  });

  it("rejects an over-long line and keeps the connection usable", async () => {
    const tooLong = "x".repeat(MAX_REQUEST_BYTES + 1);

    const [first, second] = await exchange(sock, [tooLong, JSON.stringify({ cmd: "ping" })]);

    expect(first).toMatchObject({ ok: false, error: "Request too long" });
    expect(second).toMatchObject({ ok: true, version: VERSION, pid: daemon.pid });
  });

  it("agrees with DaemonClient on the wire format", async () => {
    const client = new DaemonClient({ socketPath: sock });

    expect(await client.ping()).toMatchObject({ version: VERSION, pid: daemon.pid });
    expect(Array.isArray(await client.listDevices())).toBe(true);
  });

  it("creates its socket with mode 0600", () => {
    const info = statSync(sock);

    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("refuses to start a second instance on the same socket", async () => {
    expect(await exitCodeOf(sock)).toBe(1);

    // The running daemon is unaffected.
    expect(await send(sock, { cmd: "ping" })).toMatchObject({ ok: true, pid: daemon.pid });
  });

  it("refuses a socket path that is an existing regular file", async () => {
    const file = path.join(dir, "not-a-socket");
    writeFileSync(file, "keep me\n");

    expect(await exitCodeOf(file)).toBe(1);

    expect(statSync(file).isFile()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("keep me\n");
  });
});
