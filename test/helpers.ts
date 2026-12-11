/** Shared fakes for the unit tests. Nothing here touches the real audio system. */

import { mkdtempSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { vi } from "vitest";
import type { AudioApi } from "../src/audio.js";
import type { DaemonApi, NativeDevice } from "../src/audiod-client.js";
import { VERSION } from "../src/version.js";

// ---------------------------------------------------------------------------
// AudioApi fake
// ---------------------------------------------------------------------------

/** An AudioApi made of mocks that succeed. Setters echo their argument back. */
export function fakeAudio() {
  return {
    isNative: vi.fn<AudioApi["isNative"]>(() => true),
    listDevices: vi.fn<AudioApi["listDevices"]>(() => Promise.resolve([])),
    getDefaultOutput: vi.fn<AudioApi["getDefaultOutput"]>(() => Promise.resolve("Living Room Speaker")),
    setOutputDevice: vi.fn<AudioApi["setOutputDevice"]>((name) => Promise.resolve(name)),
    setInputDevice: vi.fn<AudioApi["setInputDevice"]>((name) => Promise.resolve(name)),
    getVolume: vi.fn<AudioApi["getVolume"]>(() => Promise.resolve(50)),
    setVolume: vi.fn<AudioApi["setVolume"]>((level) => Promise.resolve(level)),
    setDeviceVolume: vi.fn<AudioApi["setDeviceVolume"]>((device, level) => Promise.resolve({ device, level })),
    getMuted: vi.fn<AudioApi["getMuted"]>(() => Promise.resolve(false)),
    setMuted: vi.fn<AudioApi["setMuted"]>(() => Promise.resolve()),
    hogDevice: vi.fn<AudioApi["hogDevice"]>((device, release) =>
      Promise.resolve({ device, hogPid: release ? -1 : 4242 }),
    ),
    listKnownAudioApps: vi.fn<AudioApi["listKnownAudioApps"]>(() => Promise.resolve([])),
    playAudioFile: vi.fn<AudioApi["playAudioFile"]>((filePath) => Promise.resolve(filePath)),
    speak: vi.fn<AudioApi["speak"]>(() => Promise.resolve()),
    getStatus: vi.fn<AudioApi["getStatus"]>(() =>
      Promise.resolve({
        devices: [],
        knownAudioApps: [],
        defaultOutput: "Living Room Speaker",
        defaultInput: null,
        systemVolume: 50,
        muted: false,
        native: true,
      }),
    ),
  } satisfies AudioApi;
}

// ---------------------------------------------------------------------------
// DaemonApi fake
// ---------------------------------------------------------------------------

/** A DaemonApi made of mocks that succeed, for testing AudioController in native mode. */
export function fakeDaemonApi() {
  const device = "Living Room Speaker";
  return {
    ping: vi.fn<DaemonApi["ping"]>(() => Promise.resolve({ version: VERSION, pid: 1 })),
    listDevices: vi.fn<DaemonApi["listDevices"]>(() => Promise.resolve([])),
    status: vi.fn<DaemonApi["status"]>(() =>
      Promise.resolve({
        default_output: device,
        default_output_id: 1,
        default_input: null,
        default_input_id: null,
        volume: 0.5,
        volume_pct: 50,
        muted: false,
      }),
    ),
    getVolume: vi.fn<DaemonApi["getVolume"]>(() =>
      Promise.resolve({ device, volume: 0.5, volume_pct: 50, muted: false }),
    ),
    setOutput: vi.fn<DaemonApi["setOutput"]>((name) => Promise.resolve({ device: name, id: 1 })),
    setInput: vi.fn<DaemonApi["setInput"]>((name) => Promise.resolve({ device: name, id: 2 })),
    setVolume: vi.fn<DaemonApi["setVolume"]>((level, target) =>
      Promise.resolve({ device: target ?? device, volume_pct: level }),
    ),
    mute: vi.fn<DaemonApi["mute"]>((muted) => Promise.resolve({ device, muted })),
    hog: vi.fn<DaemonApi["hog"]>((target, release) =>
      Promise.resolve({ device: target, hog_pid: release ? -1 : 4242 }),
    ),
  } satisfies DaemonApi;
}

/** A daemon device record: an output-only device unless overridden. */
export function nativeDevice(overrides: Partial<NativeDevice> = {}): NativeDevice {
  return {
    id: 1,
    uid: "uid-1",
    name: "Living Room Speaker",
    transport: "usb",
    input_channels: 0,
    output_channels: 2,
    sample_rate: 48000,
    is_default_output: false,
    is_default_input: false,
    volume: null,
    muted: false,
    hog_pid: -1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fake daemon: a Unix socket server speaking whatever the test tells it to
// ---------------------------------------------------------------------------

/** A fresh directory for a socket. Kept short: macOS limits socket paths to 104 bytes. */
export function tempSocketDir(): string {
  return mkdtempSync(join("/tmp", "mar-"));
}

/** Called once per request line (newline included); writes the reply, or does not. */
export type Respond = (socket: Socket, requestLine: string) => void;

export interface FakeDaemon {
  /** Every request line received so far, exactly as sent. */
  readonly requests: readonly string[];
  close(): Promise<void>;
}

/** Reply to every request with `reply` as one JSON line. */
export const replyJson =
  (reply: Record<string, unknown>): Respond =>
  (socket) => {
    socket.write(`${JSON.stringify(reply)}\n`);
  };

/** Listen on `socketPath` and hand each request line to `respond`. */
export function startFakeDaemon(socketPath: string, respond: Respond): Promise<FakeDaemon> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined); // the client may hang up first; that is expected
    let buffered = "";
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (!buffered.endsWith("\n")) return;
      requests.push(buffered);
      respond(socket, buffered);
      buffered = "";
    });
  });

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => {
        resolve();
      });
    });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve({ requests, close });
    });
  });
}
