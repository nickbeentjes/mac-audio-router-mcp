/**
 * macOS audio control.
 *
 * Preferred path: the native `audiod` daemon, which talks to CoreAudio.
 * Fallback path, used when the daemon cannot be reached: system commands
 * (`osascript` for volume and mute, `SwitchAudioSource` for devices,
 * `system_profiler` for a basic device list).
 *
 * All commands are run through the injected `run` function with argument
 * arrays. User-supplied values are never placed inside script text and can
 * never be parsed as command-line options; see the notes on each command.
 */

import { statSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  DaemonConnectionError,
  type DaemonApi,
  type NativeDevice,
} from "./audiod-client.js";
import { isCommandNotFound, run as defaultRun, type RunFn } from "./exec.js";
import { errorMessage, logToStderr, preview, type Logger } from "./text.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TransportType =
  | "built-in"
  | "bluetooth"
  | "hdmi"
  | "usb"
  | "airplay"
  | "virtual"
  | "unknown";

/** One direction of a device. A device with inputs and outputs appears twice. */
export interface AudioDevice {
  id: string;
  uid: string;
  name: string;
  type: "input" | "output";
  transportType: TransportType;
  /** Whether this is the default device for its direction. */
  isDefault: boolean;
  /** Output volume 0-100, when known. */
  volume?: number;
}

export interface AudioProcess {
  pid: number;
  name: string;
}

export interface AudioStatus {
  devices: AudioDevice[];
  /** Running processes whose names match a list of common audio apps (heuristic). */
  knownAudioApps: AudioProcess[];
  defaultOutput: string | null;
  defaultInput: string | null;
  /** 0-100, or null when it cannot be read (e.g. the device has no volume control). */
  systemVolume: number | null;
  muted: boolean | null;
  /** Whether the native daemon is in use. */
  native: boolean;
}

export interface SpeakOptions {
  /** Voice name as listed by `say -v '?'`. Omit for the system default voice. */
  voice?: string | undefined;
  /** Words per minute. */
  rate?: number | undefined;
}

/** The operations the MCP tools need. Tests substitute a fake. */
export interface AudioApi {
  isNative(): boolean;
  listDevices(): Promise<AudioDevice[]>;
  getDefaultOutput(): Promise<string | null>;
  /** Resolves to the name of the device that was selected. */
  setOutputDevice(name: string): Promise<string>;
  setInputDevice(name: string): Promise<string>;
  getVolume(): Promise<number>;
  /** Resolves to the level that was applied (0-100). */
  setVolume(level: number): Promise<number>;
  setDeviceVolume(device: string, level: number): Promise<{ device: string; level: number }>;
  getMuted(): Promise<boolean>;
  setMuted(muted: boolean): Promise<void>;
  hogDevice(device: string, release: boolean): Promise<{ device: string; hogPid: number }>;
  listKnownAudioApps(): Promise<AudioProcess[]>;
  playAudioFile(filePath: string, gainPercent?: number): Promise<string>;
  speak(text: string, options?: SpeakOptions): Promise<void>;
  getStatus(): Promise<AudioStatus>;
}

// ---------------------------------------------------------------------------
// Constants and input validation
// ---------------------------------------------------------------------------

const OSASCRIPT = "/usr/bin/osascript";
const SAY = "/usr/bin/say";
const AFPLAY = "/usr/bin/afplay";
const PS = "/bin/ps";
const SYSTEM_PROFILER = "/usr/sbin/system_profiler";

/** Limit for quick queries, so a stuck helper cannot block the server for ever. */
const QUERY_TIMEOUT_MS = 15_000;

export const MAX_DEVICE_NAME_LENGTH = 256;
export const MAX_SPEECH_LENGTH = 10_000;
export const MIN_SPEECH_RATE = 50;
export const MAX_SPEECH_RATE = 600;
export const VOICE_PATTERN = /^[A-Za-z][A-Za-z0-9 ()._-]{0,63}$/;
export const AUDIO_EXTENSIONS: readonly string[] = [
  ".wav",
  ".mp3",
  ".aac",
  ".m4a",
  ".aiff",
  ".aif",
  ".caf",
  ".flac",
];

/**
 * Names of common apps that play or record audio. Used only for the
 * "known audio apps" heuristic; matching is on the exact executable name.
 */
const KNOWN_AUDIO_APPS: ReadonlySet<string> = new Set(
  [
    "afplay",
    "say",
    "Music",
    "Podcasts",
    "TV",
    "QuickTime Player",
    "Spotify",
    "VLC",
    "Safari",
    "Google Chrome",
    "firefox",
    "Discord",
    "zoom.us",
    "FaceTime",
    "Microsoft Teams",
    "Slack",
  ].map((name) => name.toLowerCase()),
);

function assertDeviceName(name: string): void {
  if (name.length === 0 || name.length > MAX_DEVICE_NAME_LENGTH || name.includes("\0")) {
    throw new Error(
      `Device name must be 1-${MAX_DEVICE_NAME_LENGTH} characters and must not contain NUL`,
    );
  }
}

/** Validate a 0-100 level and return it as an integer. */
export function toPercent(level: number): number {
  if (!Number.isFinite(level)) throw new Error("Volume level must be a finite number");
  return Math.max(0, Math.min(100, Math.round(level)));
}

// ---------------------------------------------------------------------------
// Device mapping helpers
// ---------------------------------------------------------------------------

/** Map a daemon transport string to a TransportType. */
function mapTransport(transport: string): TransportType {
  switch (transport) {
    case "built-in":
      return "built-in";
    case "bluetooth":
    case "bluetooth-le":
      return "bluetooth";
    case "hdmi":
    case "displayport":
      return "hdmi";
    case "usb":
      return "usb";
    case "airplay":
      return "airplay";
    case "virtual":
    case "aggregate":
      return "virtual";
    default:
      return "unknown";
  }
}

/** Best-effort guess from a device name, for sources that do not report a transport. */
export function inferTransportType(name: string): TransportType {
  const lower = name.toLowerCase();
  const has = (...keywords: string[]): boolean => keywords.some((k) => lower.includes(k));
  if (has("bluetooth", "airpods")) return "bluetooth";
  if (has("hdmi", "displayport")) return "hdmi";
  if (has("usb")) return "usb";
  if (has("airplay")) return "airplay";
  if (has("built-in", "macbook", "mac mini", "mac studio", "imac")) return "built-in";
  if (has("aggregate", "multi-output", "blackhole", "soundflower", "loopback")) return "virtual";
  return "unknown";
}

/**
 * Convert daemon devices to AudioDevice entries: one entry per direction the
 * device supports, each with its own default flag.
 */
export function mapNativeDevices(devices: readonly NativeDevice[]): AudioDevice[] {
  const result: AudioDevice[] = [];
  for (const device of devices) {
    const base = {
      id: String(device.id),
      uid: device.uid,
      name: device.name,
      transportType: mapTransport(device.transport),
    };
    if (device.output_channels > 0) {
      result.push({
        ...base,
        type: "output",
        isDefault: device.is_default_output,
        ...(device.volume === null ? {} : { volume: Math.round(device.volume * 100) }),
      });
    }
    if (device.input_channels > 0) {
      result.push({ ...base, type: "input", isDefault: device.is_default_input });
    }
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const slug = (name: string): string => name.toLowerCase().replace(/\s+/g, "-");

/** Parse `SwitchAudioSource -a -f json` output: one JSON object per line. */
function parseSwitchAudioSourceList(stdout: string, type: AudioDevice["type"]): AudioDevice[] {
  const devices: AudioDevice[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // not a device line
    }
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const id = typeof entry.id === "string" ? entry.id : slug(entry.name);
    devices.push({
      id,
      uid: typeof entry.uid === "string" ? entry.uid : id,
      name: entry.name,
      type,
      transportType: inferTransportType(entry.name),
      isDefault: false,
    });
  }
  return devices;
}

/** Parse `system_profiler SPAudioDataType -json` output. */
function parseSystemProfiler(stdout: string): AudioDevice[] {
  const data: unknown = JSON.parse(stdout);
  const sections = isRecord(data) ? data.SPAudioDataType : undefined;
  if (!Array.isArray(sections)) return [];

  const devices: AudioDevice[] = [];
  for (const section of sections as unknown[]) {
    const items = isRecord(section) ? section._items : undefined;
    if (!Array.isArray(items)) continue;
    for (const item of items as unknown[]) {
      if (!isRecord(item) || typeof item._name !== "string") continue;
      const name = item._name;
      const base = { id: slug(name), uid: name, name, transportType: inferTransportType(name) };
      const isOutput = "coreaudio_device_output" in item;
      const isInput = "coreaudio_device_input" in item;
      if (isOutput || !isInput) {
        devices.push({
          ...base,
          type: "output",
          isDefault: "coreaudio_default_audio_output_device" in item,
        });
      }
      if (isInput) {
        devices.push({
          ...base,
          type: "input",
          isDefault: "coreaudio_default_audio_input_device" in item,
        });
      }
    }
  }
  return devices;
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export interface AudioControllerOptions {
  /** Daemon client, or null/omitted to use system commands only. */
  daemon?: DaemonApi | null;
  run?: RunFn;
  env?: NodeJS.ProcessEnv;
  log?: Logger;
}

/** Marker for "the daemon is not in use; take the fallback path". */
const NOT_NATIVE = Symbol("not-native");

export class AudioController implements AudioApi {
  private daemon: DaemonApi | null;
  private readonly run: RunFn;
  private readonly log: Logger;
  private readonly switchAudioSource: string;

  constructor(options: AudioControllerOptions = {}) {
    const env = options.env ?? process.env;
    this.daemon = options.daemon ?? null;
    this.run = options.run ?? defaultRun;
    this.log = options.log ?? logToStderr;
    // A bare command name is looked up on PATH by execFile.
    const override = env.SWITCHAUDIOSOURCE_PATH;
    this.switchAudioSource = override !== undefined && override !== "" ? override : "SwitchAudioSource";
  }

  isNative(): boolean {
    return this.daemon !== null;
  }

  /**
   * Run `operation` against the daemon if it is in use.
   *
   * A DaemonError (the daemon answered and said no) is the real result and is
   * rethrown. Only a DaemonConnectionError means the daemon is gone: that is
   * logged once, native mode is switched off for the rest of the session, and
   * NOT_NATIVE tells the caller to use its fallback.
   */
  private async viaDaemon<T>(
    operation: (daemon: DaemonApi) => Promise<T>,
  ): Promise<T | typeof NOT_NATIVE> {
    const daemon = this.daemon;
    if (daemon === null) return NOT_NATIVE;
    try {
      return await operation(daemon);
    } catch (err) {
      if (!(err instanceof DaemonConnectionError)) throw err;
      // Several requests can fail at once (get_audio_status runs them in
      // parallel); only the first one switches modes and logs.
      if (this.daemon === daemon) {
        this.daemon = null;
        this.log(`audiod: ${err.message}; using system commands for the rest of this session`);
      }
      return NOT_NATIVE;
    }
  }

  // --- Devices -------------------------------------------------------------

  async listDevices(): Promise<AudioDevice[]> {
    const native = await this.viaDaemon((daemon) => daemon.listDevices());
    if (native !== NOT_NATIVE) return mapNativeDevices(native);

    try {
      return await this.listViaSwitchAudioSource();
    } catch (err) {
      if (!isCommandNotFound(err)) {
        this.log(`SwitchAudioSource failed, trying system_profiler: ${errorMessage(err)}`);
      }
    }
    const { stdout } = await this.run(SYSTEM_PROFILER, ["SPAudioDataType", "-json"], {
      timeoutMs: QUERY_TIMEOUT_MS,
    });
    return parseSystemProfiler(stdout);
  }

  private async listViaSwitchAudioSource(): Promise<AudioDevice[]> {
    const devices: AudioDevice[] = [];
    for (const type of ["output", "input"] as const) {
      const list = await this.runSwitchAudioSource(["-a", "-t", type, "-f", "json"]);
      const ofType = parseSwitchAudioSourceList(list, type);
      const current = (await this.runSwitchAudioSource(["-c", "-t", type])).trim();
      for (const device of ofType) device.isDefault = device.name === current;
      devices.push(...ofType);
    }
    return devices;
  }

  private async runSwitchAudioSource(args: readonly string[]): Promise<string> {
    const { stdout } = await this.run(this.switchAudioSource, args, { timeoutMs: QUERY_TIMEOUT_MS });
    return stdout;
  }

  async getDefaultOutput(): Promise<string | null> {
    const native = await this.viaDaemon((daemon) => daemon.status());
    if (native !== NOT_NATIVE) return native.default_output;
    try {
      const name = (await this.runSwitchAudioSource(["-c", "-t", "output"])).trim();
      return name === "" ? null : name;
    } catch {
      return null; // unknown without the daemon or SwitchAudioSource
    }
  }

  async setOutputDevice(name: string): Promise<string> {
    return this.setDefaultDevice("output", name);
  }

  async setInputDevice(name: string): Promise<string> {
    return this.setDefaultDevice("input", name);
  }

  private async setDefaultDevice(type: AudioDevice["type"], name: string): Promise<string> {
    assertDeviceName(name);
    const native = await this.viaDaemon((daemon) =>
      type === "output" ? daemon.setOutput(name) : daemon.setInput(name),
    );
    if (native !== NOT_NATIVE) return native.device;

    try {
      // `name` is the value of the -s option, so it is taken literally even if
      // it begins with a dash.
      await this.runSwitchAudioSource(["-t", type, "-s", name]);
      return name;
    } catch (err) {
      if (isCommandNotFound(err)) {
        throw new Error(
          `Cannot switch the ${type} device: neither the audiod daemon nor SwitchAudioSource ` +
            "is available. Build the daemon (npm run build:native) or install " +
            "SwitchAudioSource (brew install switchaudio-osx).",
          { cause: err },
        );
      }
      throw new Error(
        `SwitchAudioSource could not select ${type} device "${name}": ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  // --- Volume and mute -----------------------------------------------------

  async getVolume(): Promise<number> {
    const native = await this.viaDaemon((daemon) => daemon.getVolume());
    if (native !== NOT_NATIVE) return native.volume_pct;

    const { stdout } = await this.run(OSASCRIPT, ["-e", "output volume of (get volume settings)"], {
      timeoutMs: QUERY_TIMEOUT_MS,
    });
    // Prints "missing value" when the output device has no volume control.
    const value = Number(stdout.trim());
    if (stdout.trim() === "" || !Number.isFinite(value)) {
      throw new Error("The current output device has no readable volume");
    }
    return value;
  }

  async setVolume(level: number): Promise<number> {
    const percent = toPercent(level);
    const native = await this.viaDaemon((daemon) => daemon.setVolume(percent));
    if (native !== NOT_NATIVE) return native.volume_pct;

    // The level is passed as an argument to a fixed script (`on run argv`),
    // never written into the script text. `--` ends osascript's own options.
    await this.run(
      OSASCRIPT,
      [
        "-e",
        "on run argv",
        "-e",
        "set volume output volume ((item 1 of argv) as integer)",
        "-e",
        "end run",
        "--",
        String(percent),
      ],
      { timeoutMs: QUERY_TIMEOUT_MS },
    );
    return percent;
  }

  async setDeviceVolume(device: string, level: number): Promise<{ device: string; level: number }> {
    assertDeviceName(device);
    const percent = toPercent(level);
    const native = await this.viaDaemon((daemon) => daemon.setVolume(percent, device));
    if (native === NOT_NATIVE) throw new Error(requiresDaemon("Per-device volume"));
    return { device: native.device, level: native.volume_pct };
  }

  async getMuted(): Promise<boolean> {
    const native = await this.viaDaemon((daemon) => daemon.status());
    if (native !== NOT_NATIVE) return native.muted;

    const { stdout } = await this.run(OSASCRIPT, ["-e", "output muted of (get volume settings)"], {
      timeoutMs: QUERY_TIMEOUT_MS,
    });
    return stdout.trim() === "true";
  }

  async setMuted(muted: boolean): Promise<void> {
    const native = await this.viaDaemon((daemon) => daemon.mute(muted));
    if (native !== NOT_NATIVE) return;

    // Two fixed scripts; nothing is interpolated.
    const script = muted ? "set volume output muted true" : "set volume output muted false";
    await this.run(OSASCRIPT, ["-e", script], { timeoutMs: QUERY_TIMEOUT_MS });
  }

  async hogDevice(device: string, release: boolean): Promise<{ device: string; hogPid: number }> {
    assertDeviceName(device);
    const native = await this.viaDaemon((daemon) => daemon.hog(device, release));
    if (native === NOT_NATIVE) throw new Error(requiresDaemon("Exclusive (hog) access"));
    return { device: native.device, hogPid: native.hog_pid };
  }

  // --- Processes -----------------------------------------------------------

  /**
   * Heuristic: running processes whose executable name is in KNOWN_AUDIO_APPS.
   * This does not ask CoreAudio which processes are actually using audio.
   */
  async listKnownAudioApps(): Promise<AudioProcess[]> {
    const { stdout } = await this.run(PS, ["-eo", "pid=,comm="], { timeoutMs: QUERY_TIMEOUT_MS });
    const processes: AudioProcess[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      const pid = match?.[1];
      const command = match?.[2];
      if (pid === undefined || command === undefined) continue;
      const name = command.slice(command.lastIndexOf("/") + 1);
      if (KNOWN_AUDIO_APPS.has(name.toLowerCase())) {
        processes.push({ pid: Number(pid), name });
      }
    }
    return processes;
  }

  // --- Playback ------------------------------------------------------------

  /**
   * Play an audio file on the current default output with `afplay`.
   *
   * `afplay` rejects a `--` end-of-options marker ("unknown argument: --"), so
   * the file argument is protected differently: it is resolved to an absolute
   * path, which always starts with "/" and therefore can never be read as an
   * option, and options are placed before it. The path must also be an
   * existing regular file with a known audio extension.
   *
   * `gainPercent` (0-100) scales this playback only; it does not change the
   * device volume. Resolves to the absolute path that was played.
   */
  async playAudioFile(filePath: string, gainPercent?: number): Promise<string> {
    if (filePath.length === 0 || filePath.includes("\0")) {
      throw new Error("File path must be non-empty and must not contain NUL");
    }
    const absolute = resolve(filePath);
    const extension = extname(absolute).toLowerCase();
    if (!AUDIO_EXTENSIONS.includes(extension)) {
      throw new Error(
        `Unsupported file type "${extension}". Supported: ${AUDIO_EXTENSIONS.join(", ")}`,
      );
    }
    const info = statSync(absolute, { throwIfNoEntry: false });
    if (info === undefined) throw new Error(`File not found: ${absolute}`);
    if (!info.isFile()) throw new Error(`Not a regular file: ${absolute}`);

    const options = gainPercent === undefined ? [] : ["-v", String(toPercent(gainPercent) / 100)];
    await this.run(AFPLAY, [...options, absolute]);
    return absolute;
  }

  /**
   * Speak text on the current default output with `say`.
   *
   * The text follows a `--` marker so that text beginning with a dash is
   * spoken rather than parsed as an option. The voice is checked against a
   * conservative pattern and the rate is a bounded integer.
   */
  async speak(text: string, options: SpeakOptions = {}): Promise<void> {
    if (text.trim() === "" || text.includes("\0") || text.length > MAX_SPEECH_LENGTH) {
      throw new Error(
        `Text must be non-empty, at most ${MAX_SPEECH_LENGTH} characters, and must not contain NUL`,
      );
    }
    const args: string[] = [];
    if (options.voice !== undefined) {
      if (!VOICE_PATTERN.test(options.voice)) {
        throw new Error(`Invalid voice name: "${preview(options.voice)}"`);
      }
      args.push("-v", options.voice);
    }
    if (options.rate !== undefined) {
      const { rate } = options;
      if (!Number.isInteger(rate) || rate < MIN_SPEECH_RATE || rate > MAX_SPEECH_RATE) {
        throw new Error(
          `Speech rate must be a whole number from ${MIN_SPEECH_RATE} to ${MAX_SPEECH_RATE}`,
        );
      }
      args.push("-r", String(rate));
    }
    await this.run(SAY, [...args, "--", text]);
  }

  // --- Status --------------------------------------------------------------

  async getStatus(): Promise<AudioStatus> {
    const [devices, knownAudioApps, systemVolume, muted] = await Promise.all([
      this.listDevices(),
      this.listKnownAudioApps().catch(() => []),
      this.getVolume().catch(() => null),
      this.getMuted().catch(() => null),
    ]);
    const defaultOf = (type: AudioDevice["type"]): string | null =>
      devices.find((device) => device.isDefault && device.type === type)?.name ?? null;

    return {
      devices,
      knownAudioApps,
      defaultOutput: defaultOf("output"),
      defaultInput: defaultOf("input"),
      systemVolume,
      muted,
      native: this.isNative(),
    };
  }
}

function requiresDaemon(feature: string): string {
  return `${feature} requires the native audiod daemon. Build it with: npm run build:native`;
}
