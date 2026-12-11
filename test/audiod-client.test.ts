import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonClient,
  DaemonConnectionError,
  DaemonError,
  ensureDaemon,
  resolveDaemonBinary,
  resolveSocketPath,
} from "../src/audiod-client.js";
import type { SpawnDetachedFn } from "../src/exec.js";
import type { Logger } from "../src/text.js";
import { VERSION } from "../src/version.js";
import { replyJson, startFakeDaemon, tempSocketDir, type FakeDaemon, type Respond } from "./helpers.js";

const PING_REPLY = { ok: true, version: VERSION, pid: 1 };

let dir: string;
let socketPath: string;
/** Every fake daemon started by a test, so afterEach can close them all. */
let daemons: Promise<FakeDaemon>[];

function serve(respond: Respond): Promise<FakeDaemon> {
  const daemon = startFakeDaemon(socketPath, respond);
  daemons.push(daemon);
  return daemon;
}

beforeEach(() => {
  dir = tempSocketDir();
  socketPath = join(dir, "d.sock");
  daemons = [];
});

afterEach(async () => {
  for (const daemon of await Promise.all(daemons)) await daemon.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("DaemonClient requests", () => {
  it("returns the parsed reply of a successful call", async () => {
    await serve(replyJson(PING_REPLY));
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).resolves.toEqual({ version: VERSION, pid: 1 });
  });

  it("sends each request as one flat JSON object on one line", async () => {
    const daemon = await serve((socket, line) => {
      const { cmd } = JSON.parse(line) as { cmd: string };
      const replies: Record<string, Record<string, unknown>> = {
        set_volume: { ok: true, device: "Office TV", volume_pct: 40 },
        hog: { ok: true, device: "Office TV", hog_pid: 4242 },
        mute: { ok: true, device: "Office TV", muted: true },
      };
      replyJson(replies[cmd] ?? { ok: false })(socket, line);
    });
    const client = new DaemonClient({ socketPath });

    await client.setVolume(40);
    await client.setVolume(40, "Office TV");
    await client.hog("Office TV", false);
    await client.mute(true);

    expect(daemon.requests).toEqual([
      '{"cmd":"set_volume","level":40}\n',
      '{"cmd":"set_volume","level":40,"device":"Office TV"}\n',
      '{"cmd":"hog","device":"Office TV","release":false}\n',
      '{"cmd":"mute","muted":true}\n',
    ]);
  });

  it("reassembles a reply that arrives in several chunks", async () => {
    await serve((socket) => {
      const reply = `${JSON.stringify(PING_REPLY)}\n`;
      socket.write(reply.slice(0, 5));
      setTimeout(() => socket.write(reply.slice(5, 12)), 5);
      setTimeout(() => socket.write(reply.slice(12)), 10);
    });
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).resolves.toEqual({ version: VERSION, pid: 1 });
  });
});

describe("DaemonClient failures", () => {
  it("turns an ok:false reply into a DaemonError with message and code", async () => {
    await serve(replyJson({ ok: false, error: "Device not found: Office TV", code: -50 }));
    const client = new DaemonClient({ socketPath });

    const result = client.setOutput("Office TV");

    await expect(result).rejects.toBeInstanceOf(DaemonError);
    await expect(result).rejects.toMatchObject({ message: "Device not found: Office TV", code: -50 });
  });

  it("rejects a reply that is not JSON", async () => {
    await serve((socket) => socket.write("not json\n"));
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("rejects JSON without a boolean 'ok'", async () => {
    await serve(replyJson({ ok: "yes", version: VERSION, pid: 1 }));
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("rejects an ok:true reply with the wrong shape for the call", async () => {
    await serve(replyJson({ ok: true, version: 2, pid: "one" }));
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("rejects when the connection closes before a full line arrives", async () => {
    await serve((socket) => socket.end('{"ok":tr'));
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("rejects a reply larger than maxReplyBytes", async () => {
    await serve((socket) => socket.write("x".repeat(200)));
    const client = new DaemonClient({ socketPath, maxReplyBytes: 64 });

    await expect(client.ping()).rejects.toThrow(/exceeds 64 bytes/);
    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("times out when the daemon never replies", async () => {
    await serve(() => undefined);
    const client = new DaemonClient({ socketPath, timeoutMs: 100 });

    await expect(client.ping()).rejects.toThrow(/did not reply within 100 ms/);
  });

  it("rejects when the socket path does not exist", async () => {
    const client = new DaemonClient({ socketPath });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  it("refuses a path that is a regular file, without connecting anywhere", async () => {
    const daemon = await serve(replyJson(PING_REPLY));
    const file = join(dir, "not-a-socket");
    writeFileSync(file, "");
    const client = new DaemonClient({ socketPath: file });

    await expect(client.ping()).rejects.toBeInstanceOf(DaemonConnectionError);
    await expect(client.ping()).rejects.toThrow(/is not a socket/);
    expect(daemon.requests).toEqual([]);
  });
});

describe("resolveSocketPath", () => {
  const defaultSuffix = join("Library", "Application Support", "mac-audio-router-mcp", "audiod.sock");

  it("uses AUDIOD_SOCK when it is set", () => {
    expect(resolveSocketPath({ AUDIOD_SOCK: "/tmp/custom.sock" })).toBe("/tmp/custom.sock");
  });

  it.each([
    ["empty", { AUDIOD_SOCK: "" }],
    ["unset", {}],
  ])("falls back to the per-user default when AUDIOD_SOCK is %s", (_case, env) => {
    expect(resolveSocketPath(env)).toBe(join(homedir(), defaultSuffix));
  });
});

describe("resolveDaemonBinary", () => {
  it("uses AUDIOD_BIN when it is set", () => {
    expect(resolveDaemonBinary({ AUDIOD_BIN: "/opt/custom/audiod" })).toBe("/opt/custom/audiod");
  });

  it("defaults to native/audiod inside the package", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));

    expect(resolveDaemonBinary({})).toBe(join(repoRoot, "native", "audiod"));
  });
});

describe("ensureDaemon", () => {
  // The binary only has to exist: the injected spawn never executes it.
  const env = { AUDIOD_BIN: process.execPath };
  const fast = { pollIntervalMs: 10, startTimeoutMs: 100 };

  let log: ReturnType<typeof vi.fn<Logger>>;
  let spawn: ReturnType<typeof vi.fn<SpawnDetachedFn>>;
  let client: DaemonClient;

  beforeEach(() => {
    log = vi.fn<Logger>();
    spawn = vi.fn<SpawnDetachedFn>();
    client = new DaemonClient({ socketPath, timeoutMs: 100 });
  });

  it("returns true without spawning when a daemon already answers", async () => {
    await serve(replyJson(PING_REPLY));

    await expect(ensureDaemon(client, { env, log, spawn, ...fast })).resolves.toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn when AUDIOD_AUTOSTART is 0", async () => {
    const noAutostart = { ...env, AUDIOD_AUTOSTART: "0" };

    await expect(ensureDaemon(client, { env: noAutostart, log, spawn, ...fast })).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn, and says why, when the binary does not exist", async () => {
    const missing = { AUDIOD_BIN: join(dir, "no-such-binary") };

    await expect(ensureDaemon(client, { env: missing, log, spawn, ...fast })).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no daemon binary"));
  });

  it("spawns the binary with the socket path and waits for it to answer", async () => {
    spawn.mockImplementation(() => {
      void serve(replyJson(PING_REPLY));
    });

    await expect(ensureDaemon(client, { env, log, spawn, ...fast })).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [socketPath], expect.any(Function));
  });

  it("returns false and logs when the spawn reports an error", async () => {
    spawn.mockImplementation((_file, _args, onError) => {
      onError(new Error("boom"));
    });

    await expect(ensureDaemon(client, { env, log, spawn, ...fast })).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("boom"));
  });

  it("gives up after startTimeoutMs when nothing answers", async () => {
    await expect(ensureDaemon(client, { env, log, spawn, ...fast })).resolves.toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("did not answer within 100 ms"));
  });
});
