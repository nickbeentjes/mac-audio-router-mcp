/**
 * macOS CoreAudio interface.
 *
 * Primary path: native audiod daemon over Unix socket (sub-millisecond).
 * Fallback path: system commands (osascript, SwitchAudioSource) if daemon unavailable.
 *
 * The audiod daemon talks directly to CoreAudio HAL in C — no intermediate
 * processes, no AppleScript overhead.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  isDaemonRunning,
  ensureDaemon,
  nativeListDevices,
  nativeSetOutput,
  nativeSetInput,
  nativeGetVolume,
  nativeSetVolume,
  nativeMute,
  nativeStatus,
  nativeHogDevice,
  nativeSetDeviceVolume,
  type NativeDevice,
} from "./audiod-client.js";

const exec = promisify(execFile);

/** Whether to prefer the native daemon. Set at startup. */
let useNative = false;

/** Try to connect to or start the native daemon. */
export async function initNativeDaemon(): Promise<boolean> {
  useNative = await ensureDaemon();
  if (useNative) {
    console.error("audiod: native daemon connected (sub-ms latency)");
  } else {
    console.error("audiod: daemon not available, using system command fallback");
  }
  return useNative;
}

export function isNativeMode(): boolean {
  return useNative;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AudioDevice {
  id: string;
  uid: string;
  name: string;
  type: "input" | "output" | "system";
  transportType: "built-in" | "bluetooth" | "hdmi" | "usb" | "airplay" | "virtual" | "unknown";
  isDefault: boolean;
  volume?: number;
}

export interface AudioZone {
  id: string;
  name: string;
  description: string;
  outputDevice: string | null;
  inputDevice: string | null;
  volume: number;
  muted: boolean;
}

export interface AudioProcess {
  pid: number;
  name: string;
  bundleId?: string;
}

export interface AudioStatus {
  devices: AudioDevice[];
  zones: AudioZone[];
  processes: AudioProcess[];
  defaultOutput: string | null;
  defaultInput: string | null;
  systemVolume: number;
  muted: boolean;
}

// ---------------------------------------------------------------------------
// Zone configuration — extensible per deployment
// ---------------------------------------------------------------------------

const DEFAULT_ZONES: AudioZone[] = [
  {
    id: "main",
    name: "Main",
    description: "Primary output zone (default system output)",
    outputDevice: null,
    inputDevice: null,
    volume: 50,
    muted: false,
  },
];

let zones: AudioZone[] = [...DEFAULT_ZONES];

const ZONES_FILE = process.env.MAC_AUDIO_ROUTER_ZONES;

/** Load zones from disk if configured. */
function loadPersistedZones() {
  if (!ZONES_FILE || !existsSync(ZONES_FILE)) return;
  try {
    const data = JSON.parse(readFileSync(ZONES_FILE, "utf-8"));
    if (Array.isArray(data)) zones = data;
  } catch {
    // Ignore parse errors, use defaults
  }
}

/** Save zones to disk if configured. */
function persistZones() {
  if (!ZONES_FILE) return;
  try {
    writeFileSync(ZONES_FILE, JSON.stringify(zones, null, 2));
  } catch {
    // Ignore write errors
  }
}

// Load persisted zones on startup
loadPersistedZones();

export function configureZones(newZones: AudioZone[]) {
  zones = newZones;
  persistZones();
}

export function getZones(): AudioZone[] {
  return zones;
}

// ---------------------------------------------------------------------------
// Device enumeration
// ---------------------------------------------------------------------------

/**
 * List all audio devices.
 * Native path: audiod daemon (CoreAudio HAL, ~0.2ms).
 * Fallback: system_profiler / SwitchAudioSource (~2-3s).
 */
export async function listDevices(): Promise<AudioDevice[]> {
  // Try native daemon first
  if (useNative) {
    try {
      const native = await nativeListDevices();
      return native.map((d: NativeDevice) => ({
        id: String(d.id),
        uid: d.uid,
        name: d.name,
        type: d.input_channels > 0 ? ("input" as const) : ("output" as const),
        transportType: mapTransport(d.transport),
        isDefault: d.is_default_output || d.is_default_input,
        volume: d.volume !== undefined && d.volume >= 0 ? Math.round(d.volume * 100) : undefined,
      }));
    } catch {
      // Daemon died, fall through to system commands
      useNative = false;
      console.error("audiod: daemon connection lost, falling back to system commands");
    }
  }

  const devices: AudioDevice[] = [];

  // Try SwitchAudioSource first (more detailed)
  try {
    const switchDevices = await listViaSwitchAudioSource();
    if (switchDevices.length > 0) return switchDevices;
  } catch {
    // SwitchAudioSource not installed, fall back
  }

  // Fall back to system_profiler
  try {
    const { stdout } = await exec("/usr/sbin/system_profiler", [
      "SPAudioDataType",
      "-json",
    ]);
    const data = JSON.parse(stdout);
    const audioData = data?.SPAudioDataType;
    if (!Array.isArray(audioData)) return devices;

    for (const section of audioData) {
      const items = section?._items;
      if (!Array.isArray(items)) continue;

      for (const item of items) {
        const name = item._name ?? "Unknown";
        const transport = inferTransportType(name, item);
        const type = inferDeviceType(item);

        devices.push({
          id: name.toLowerCase().replace(/\s+/g, "-"),
          uid: item["coreaudio_device_transport"] ?? name,
          name,
          type,
          transportType: transport,
          isDefault: item["coreaudio_default_audio_output_device"]?.toLowerCase() === "yes"
            || item["coreaudio_default_audio_input_device"]?.toLowerCase() === "yes",
        });
      }
    }
  } catch {
    // system_profiler failed, return empty
  }

  return devices;
}

async function listViaSwitchAudioSource(): Promise<AudioDevice[]> {
  const devices: AudioDevice[] = [];

  // Get output devices
  const { stdout: outList } = await exec(
    "/opt/homebrew/bin/SwitchAudioSource",
    ["-a", "-t", "output", "-f", "json"],
  );

  for (const line of outList.trim().split("\n")) {
    if (!line.trim()) continue;
    try {
      const dev = JSON.parse(line);
      devices.push({
        id: dev.id ?? dev.name?.toLowerCase().replace(/\s+/g, "-"),
        uid: dev.uid ?? dev.id ?? dev.name,
        name: dev.name,
        type: "output",
        transportType: inferTransportType(dev.name, {}),
        isDefault: false,
      });
    } catch {
      continue;
    }
  }

  // Get input devices
  try {
    const { stdout: inList } = await exec(
      "/opt/homebrew/bin/SwitchAudioSource",
      ["-a", "-t", "input", "-f", "json"],
    );

    for (const line of inList.trim().split("\n")) {
      if (!line.trim()) continue;
      try {
        const dev = JSON.parse(line);
        devices.push({
          id: dev.id ?? dev.name?.toLowerCase().replace(/\s+/g, "-"),
          uid: dev.uid ?? dev.id ?? dev.name,
          name: dev.name,
          type: "input",
          transportType: inferTransportType(dev.name, {}),
          isDefault: false,
        });
      } catch {
        continue;
      }
    }
  } catch {
    // No input devices or command failed
  }

  // Mark defaults
  try {
    const { stdout: defOut } = await exec(
      "/opt/homebrew/bin/SwitchAudioSource",
      ["-c", "-t", "output"],
    );
    const defName = defOut.trim();
    const match = devices.find((d) => d.name === defName && d.type === "output");
    if (match) match.isDefault = true;
  } catch {
    // Ignore
  }

  try {
    const { stdout: defIn } = await exec(
      "/opt/homebrew/bin/SwitchAudioSource",
      ["-c", "-t", "input"],
    );
    const defName = defIn.trim();
    const match = devices.find((d) => d.name === defName && d.type === "input");
    if (match) match.isDefault = true;
  } catch {
    // Ignore
  }

  return devices;
}

function inferTransportType(
  name: string,
  _item: Record<string, unknown>,
): AudioDevice["transportType"] {
  const lower = name.toLowerCase();
  if (lower.includes("bluetooth") || lower.includes("airpods") || lower.includes("aiwa") || lower.includes("awws")) return "bluetooth";
  if (lower.includes("hdmi") || lower.includes("samsung") || lower.includes("displayport")) return "hdmi";
  if (lower.includes("usb")) return "usb";
  if (lower.includes("airplay")) return "airplay";
  if (lower.includes("built-in") || lower.includes("macbook") || lower.includes("mac mini")) return "built-in";
  if (lower.includes("aggregate") || lower.includes("multi-output") || lower.includes("blackhole") || lower.includes("soundflower")) return "virtual";
  return "unknown";
}

function inferDeviceType(item: Record<string, unknown>): AudioDevice["type"] {
  if (item["coreaudio_default_audio_input_device"]) return "input";
  if (item["coreaudio_default_audio_output_device"]) return "output";
  if (item["coreaudio_default_audio_system_device"]) return "system";
  return "output";
}

/** Map audiod transport strings to our type. */
function mapTransport(t: string): AudioDevice["transportType"] {
  switch (t) {
    case "built-in": return "built-in";
    case "bluetooth": case "bluetooth-le": return "bluetooth";
    case "hdmi": case "displayport": return "hdmi";
    case "usb": return "usb";
    case "airplay": return "airplay";
    case "virtual": case "aggregate": return "virtual";
    default: return "unknown";
  }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/**
 * Set the default output device by name.
 * Native: audiod (CoreAudio HAL, ~0.2ms).
 * Fallback: SwitchAudioSource or osascript.
 */
export async function setOutputDevice(deviceName: string): Promise<string> {
  if (useNative) {
    try {
      return await nativeSetOutput(deviceName);
    } catch {
      useNative = false;
    }
  }
  try {
    await exec("/opt/homebrew/bin/SwitchAudioSource", ["-s", deviceName, "-t", "output"]);
    return `Output device set to: ${deviceName}`;
  } catch (err) {
    // Fallback: use osascript (limited to AirPlay / built-in)
    try {
      await exec("/usr/bin/osascript", [
        "-e",
        `set volume output device "${deviceName}"`,
      ]);
      return `Output device set to: ${deviceName}`;
    } catch {
      throw new Error(
        `Failed to set output device to "${deviceName}". ` +
        `Install SwitchAudioSource: brew install switchaudio-osx. ` +
        `Original error: ${err}`,
      );
    }
  }
}

/**
 * Set the default input device by name.
 */
export async function setInputDevice(deviceName: string): Promise<string> {
  if (useNative) {
    try {
      return await nativeSetInput(deviceName);
    } catch {
      useNative = false;
    }
  }
  try {
    await exec("/opt/homebrew/bin/SwitchAudioSource", ["-s", deviceName, "-t", "input"]);
    return `Input device set to: ${deviceName}`;
  } catch (err) {
    throw new Error(
      `Failed to set input device to "${deviceName}". ` +
      `Install SwitchAudioSource: brew install switchaudio-osx. ` +
      `Error: ${err}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Volume control
// ---------------------------------------------------------------------------

/** Get the current system volume (0-100). */
export async function getVolume(): Promise<number> {
  if (useNative) {
    try {
      const { volume } = await nativeGetVolume();
      return volume;
    } catch {
      useNative = false;
    }
  }
  const { stdout } = await exec("/usr/bin/osascript", [
    "-e",
    "output volume of (get volume settings)",
  ]);
  return parseInt(stdout.trim(), 10);
}

/** Set the system volume (0-100). */
export async function setVolume(level: number): Promise<string> {
  if (useNative) {
    try {
      return await nativeSetVolume(level);
    } catch {
      useNative = false;
    }
  }
  const clamped = Math.max(0, Math.min(100, Math.round(level)));
  await exec("/usr/bin/osascript", [
    "-e",
    `set volume output volume ${clamped}`,
  ]);
  return `Volume set to ${clamped}%`;
}

/** Get mute state. */
export async function getMuted(): Promise<boolean> {
  if (useNative) {
    try {
      const { muted } = await nativeGetVolume();
      return muted;
    } catch {
      useNative = false;
    }
  }
  const { stdout } = await exec("/usr/bin/osascript", [
    "-e",
    "output muted of (get volume settings)",
  ]);
  return stdout.trim() === "true";
}

/** Set mute state. */
export async function setMuted(muted: boolean): Promise<string> {
  if (useNative) {
    try {
      return await nativeMute(muted);
    } catch {
      useNative = false;
    }
  }
  await exec("/usr/bin/osascript", [
    "-e",
    `set volume output muted ${muted}`,
  ]);
  return muted ? "Audio muted" : "Audio unmuted";
}

// ---------------------------------------------------------------------------
// Process monitoring
// ---------------------------------------------------------------------------

/** List processes likely using audio hardware. */
export async function listAudioProcesses(): Promise<AudioProcess[]> {
  const processes: AudioProcess[] = [];

  const knownAudio = [
    "coreaudiod", "Electron", "afplay", "say", "VLC", "Music",
    "Spotify", "Google Chrome", "Safari", "Firefox", "Discord",
    "Zoom", "FaceTime", "Teams",
  ];

  try {
    const { stdout } = await exec("/bin/ps", ["-eo", "pid=,comm="]);

    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const match = trimmed.match(/^(\d+)\s+(.+)$/);
      if (!match) continue;

      const pid = parseInt(match[1], 10);
      const comm = match[2];
      const baseName = comm.split("/").pop() ?? comm;

      if (knownAudio.some((k) => baseName.toLowerCase().includes(k.toLowerCase()))) {
        processes.push({ pid, name: baseName });
      }
    }
  } catch {
    // ps failed
  }

  return processes;
}

/**
 * Play an audio file on the current default output device.
 * Uses afplay (built into macOS).
 */
export async function playAudioFile(
  filePath: string,
  volume?: number,
): Promise<string> {
  const args = [filePath];
  if (volume !== undefined) {
    args.push("-v", String(Math.max(0, Math.min(1, volume / 100))));
  }

  await exec("/usr/bin/afplay", args);
  return `Played: ${filePath}`;
}

/**
 * Speak text using macOS text-to-speech on current output.
 */
export async function speak(
  text: string,
  voice: string = "Daniel",
  rate?: number,
): Promise<string> {
  const args = ["-v", voice];
  if (rate) args.push("-r", String(rate));
  args.push(text);

  await exec("/usr/bin/say", args);
  return `Spoke: "${text.substring(0, 50)}${text.length > 50 ? "..." : ""}"`;
}

// ---------------------------------------------------------------------------
// Full status
// ---------------------------------------------------------------------------

/** Get complete audio system status. */
export async function getAudioStatus(): Promise<AudioStatus> {
  const [devices, processes, volume, muted] = await Promise.all([
    listDevices(),
    listAudioProcesses(),
    getVolume().catch(() => 50),
    getMuted().catch(() => false),
  ]);

  return {
    devices,
    zones: getZones(),
    processes,
    defaultOutput: devices.find((d) => d.isDefault && d.type === "output")?.name ?? null,
    defaultInput: devices.find((d) => d.isDefault && d.type === "input")?.name ?? null,
    systemVolume: volume,
    muted,
  };
}
