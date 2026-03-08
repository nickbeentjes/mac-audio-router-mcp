/**
 * Client for the native audiod daemon.
 *
 * Communicates over a Unix domain socket with newline-delimited JSON.
 * Falls back to the system-command approach if the daemon is not running.
 */

import { createConnection, Socket } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

const exec = promisify(execFile);

const DEFAULT_SOCK = process.env.AUDIOD_SOCK ?? "/tmp/audiod.sock";

// ---------------------------------------------------------------------------
// Types (matching audiod JSON responses)
// ---------------------------------------------------------------------------

export interface NativeDevice {
  id: number;
  uid: string;
  name: string;
  transport: string;
  input_channels: number;
  output_channels: number;
  sample_rate: number;
  is_default_output: boolean;
  is_default_input: boolean;
  volume?: number;
  muted: boolean;
  hog_pid: number;
}

export interface NativeStatus {
  default_output: string;
  default_output_id: number;
  default_input: string;
  default_input_id: number;
  volume: number;
  volume_pct: number;
  muted: boolean;
}

interface DaemonResponse {
  ok: boolean;
  error?: string;
  devices?: NativeDevice[];
  device?: string;
  volume?: number;
  volume_pct?: number;
  muted?: boolean;
  hog_pid?: number;
  default_output?: string;
  default_input?: string;
  _us?: number;
}

// ---------------------------------------------------------------------------
// Daemon communication
// ---------------------------------------------------------------------------

/**
 * Send a command to audiod and get the response.
 * Timeout after 5 seconds.
 */
export async function daemonRequest(cmd: Record<string, unknown>): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(DEFAULT_SOCK, () => {
      sock.write(JSON.stringify(cmd) + "\n");
    });

    let data = "";
    const timeout = setTimeout(() => {
      sock.destroy();
      reject(new Error("audiod timeout"));
    }, 5000);

    sock.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      const newline = data.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timeout);
        sock.destroy();
        try {
          resolve(JSON.parse(data.substring(0, newline)));
        } catch {
          reject(new Error(`Invalid JSON from audiod: ${data.substring(0, 200)}`));
        }
      }
    });

    sock.on("error", (err: Error) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Check if the audiod daemon is running.
 */
export function isDaemonRunning(): boolean {
  return existsSync(DEFAULT_SOCK);
}

/**
 * Start the audiod daemon if not already running.
 * Looks for the binary in known locations.
 */
export async function ensureDaemon(): Promise<boolean> {
  if (isDaemonRunning()) {
    // Verify it responds
    try {
      await daemonRequest({ cmd: "status" });
      return true;
    } catch {
      // Socket exists but daemon is dead
    }
  }

  const binaryPaths = [
    `${process.cwd()}/native/audiod`,
    new URL("../../native/audiod", import.meta.url).pathname,
    "/usr/local/bin/audiod",
    "/opt/homebrew/bin/audiod",
  ];

  for (const bin of binaryPaths) {
    if (existsSync(bin)) {
      try {
        await exec(bin, [DEFAULT_SOCK], {
          timeout: 1000,
          env: {},
        }).catch(() => {}); // It forks to background via select loop

        // Give it a moment to start
        await new Promise((r) => setTimeout(r, 200));

        if (isDaemonRunning()) {
          console.error(`Started audiod from ${bin}`);
          return true;
        }
      } catch {
        continue;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// High-level API (mirrors audio.ts interface)
// ---------------------------------------------------------------------------

export async function nativeListDevices(): Promise<NativeDevice[]> {
  const resp = await daemonRequest({ cmd: "list_devices" });
  if (!resp.ok) throw new Error(resp.error ?? "list_devices failed");
  return resp.devices ?? [];
}

export async function nativeSetOutput(name: string): Promise<string> {
  const resp = await daemonRequest({ cmd: "set_output", name });
  if (!resp.ok) throw new Error(resp.error ?? "set_output failed");
  return `Output set to: ${resp.device ?? name}`;
}

export async function nativeSetInput(name: string): Promise<string> {
  const resp = await daemonRequest({ cmd: "set_input", name });
  if (!resp.ok) throw new Error(resp.error ?? "set_input failed");
  return `Input set to: ${resp.device ?? name}`;
}

export async function nativeGetVolume(): Promise<{ volume: number; muted: boolean }> {
  const resp = await daemonRequest({ cmd: "get_volume" });
  if (!resp.ok) throw new Error(resp.error ?? "get_volume failed");
  return { volume: resp.volume_pct ?? 0, muted: resp.muted ?? false };
}

export async function nativeSetVolume(level: number): Promise<string> {
  const resp = await daemonRequest({ cmd: "set_volume", level });
  if (!resp.ok) throw new Error(resp.error ?? "set_volume failed");
  return `Volume set to ${resp.volume_pct ?? level}%`;
}

export async function nativeSetDeviceVolume(device: string, level: number): Promise<string> {
  const resp = await daemonRequest({ cmd: "set_volume", device, level });
  if (!resp.ok) throw new Error(resp.error ?? "set_volume failed");
  return `Volume on ${device} set to ${resp.volume_pct ?? level}%`;
}

export async function nativeMute(muted: boolean): Promise<string> {
  const resp = await daemonRequest({ cmd: "mute", muted });
  if (!resp.ok) throw new Error(resp.error ?? "mute failed");
  return muted ? "Muted" : "Unmuted";
}

export async function nativeHogDevice(device: string, release: boolean = false): Promise<string> {
  const resp = await daemonRequest({ cmd: "hog", device, release });
  if (!resp.ok) throw new Error(resp.error ?? "hog failed");
  return release ? `Released hog on ${device}` : `Hogged ${device} (pid ${resp.hog_pid})`;
}

export async function nativeStatus(): Promise<NativeStatus> {
  const resp = await daemonRequest({ cmd: "status" });
  if (!resp.ok) throw new Error(resp.error ?? "status failed");
  return {
    default_output: resp.default_output ?? "unknown",
    default_output_id: 0,
    default_input: resp.default_input ?? "unknown",
    default_input_id: 0,
    volume: resp.volume_pct ?? 0,
    volume_pct: resp.volume_pct ?? 0,
    muted: resp.muted ?? false,
  };
}
