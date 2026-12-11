import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudioController,
  inferTransportType,
  mapNativeDevices,
  MAX_DEVICE_NAME_LENGTH,
  MAX_SPEECH_LENGTH,
} from "../src/audio.js";
import { DaemonConnectionError, DaemonError } from "../src/audiod-client.js";
import type { RunFn } from "../src/exec.js";
import type { Logger } from "../src/text.js";
import { fakeDaemonApi, nativeDevice } from "./helpers.js";

const OSASCRIPT = "/usr/bin/osascript";
const SAY = "/usr/bin/say";
const AFPLAY = "/usr/bin/afplay";

type RunMock = ReturnType<typeof vi.fn<RunFn>>;

/** A `run` that starts nothing and answers according to `stdoutFor` (default: empty output). */
function fakeRun(stdoutFor: (file: string, args: readonly string[]) => string = () => ""): RunMock {
  return vi.fn<RunFn>((file, args) => Promise.resolve({ stdout: stdoutFor(file, args), stderr: "" }));
}

/** The error execFile produces when the executable does not exist. */
function commandNotFound(file: string): Error {
  return Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
}

/** The commands `run` was asked to start, as [executable, arguments] pairs. */
function commands(run: RunMock): [string, readonly string[]][] {
  return run.mock.calls.map(([file, args]) => [file, args]);
}

let log: ReturnType<typeof vi.fn<Logger>>;

beforeEach(() => {
  log = vi.fn<Logger>();
});

/** A controller without a daemon: every operation takes the system-command path. */
function fallbackController(run: RunMock, env: NodeJS.ProcessEnv = {}): AudioController {
  return new AudioController({ daemon: null, run, env, log });
}

describe("switching devices with SwitchAudioSource", () => {
  const hostileNames = ["-s", '"; do shell script "id"; "', 'It\'s a "quoted"\nname'];

  it.each(hostileNames)("passes the output device name %j as one untouched argument", async (name) => {
    const run = fakeRun();

    await expect(fallbackController(run).setOutputDevice(name)).resolves.toBe(name);

    expect(commands(run)).toEqual([["SwitchAudioSource", ["-t", "output", "-s", name]]]);
  });

  it("switches the input device with -t input", async () => {
    const run = fakeRun();

    await fallbackController(run).setInputDevice("Office TV");

    expect(commands(run)).toEqual([["SwitchAudioSource", ["-t", "input", "-s", "Office TV"]]]);
  });

  it("uses SWITCHAUDIOSOURCE_PATH as the executable when it is set", async () => {
    const run = fakeRun();
    const audio = fallbackController(run, { SWITCHAUDIOSOURCE_PATH: "/opt/tools/SwitchAudioSource" });

    await audio.setOutputDevice("Office TV");

    expect(commands(run)).toEqual([
      ["/opt/tools/SwitchAudioSource", ["-t", "output", "-s", "Office TV"]],
    ]);
  });

  it("explains what is missing when SwitchAudioSource is not installed, without trying osascript", async () => {
    const run = vi.fn<RunFn>((file) => Promise.reject(commandNotFound(file)));

    const result = fallbackController(run).setOutputDevice("Office TV");

    await expect(result).rejects.toThrow(/audiod daemon/);
    await expect(result).rejects.toThrow(/SwitchAudioSource/);
    expect(commands(run).map(([file]) => file)).not.toContain(OSASCRIPT);
  });

  it.each([
    ["empty", ""],
    ["containing NUL", "Office\0TV"],
    ["too long", "x".repeat(MAX_DEVICE_NAME_LENGTH + 1)],
  ])("rejects a device name that is %s before doing anything", async (_case, name) => {
    const run = fakeRun();
    const daemon = fakeDaemonApi();
    const audio = new AudioController({ daemon, run, env: {}, log });

    await expect(audio.setOutputDevice(name)).rejects.toThrow(/Device name must be/);
    await expect(audio.setInputDevice(name)).rejects.toThrow(/Device name must be/);
    expect(run).not.toHaveBeenCalled();
    expect(daemon.setOutput).not.toHaveBeenCalled();
    expect(daemon.setInput).not.toHaveBeenCalled();
  });
});

describe("volume and mute with osascript", () => {
  const setVolumeCommand = (level: string): [string, string[]] => [
    OSASCRIPT,
    ["-e", "on run argv", "-e", "set volume output volume ((item 1 of argv) as integer)", "-e", "end run", "--", level],
  ];

  it("passes the level as an argument to a fixed script", async () => {
    const run = fakeRun();

    await expect(fallbackController(run).setVolume(40)).resolves.toBe(40);

    expect(commands(run)).toEqual([setVolumeCommand("40")]);
  });

  it.each([
    [40.6, "41"],
    [250, "100"],
    [-5, "0"],
  ])("rounds and clamps %d to %s", async (level, expected) => {
    const run = fakeRun();

    await fallbackController(run).setVolume(level);

    expect(commands(run)).toEqual([setVolumeCommand(expected)]);
  });

  it.each([NaN, Infinity, -Infinity])("rejects %d without running anything", async (level) => {
    const run = fakeRun();

    await expect(fallbackController(run).setVolume(level)).rejects.toThrow(/finite number/);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    [true, "set volume output muted true"],
    [false, "set volume output muted false"],
  ])("setMuted(%s) runs one fixed script", async (muted, script) => {
    const run = fakeRun();

    await fallbackController(run).setMuted(muted);

    expect(commands(run)).toEqual([[OSASCRIPT, ["-e", script]]]);
  });

  it("parses the volume printed by osascript", async () => {
    const run = fakeRun(() => "42\n");

    await expect(fallbackController(run).getVolume()).resolves.toBe(42);
  });

  it("rejects when the device has no volume ('missing value')", async () => {
    const run = fakeRun(() => "missing value\n");

    await expect(fallbackController(run).getVolume()).rejects.toThrow(/no readable volume/);
  });
});

describe("speak", () => {
  it("puts the text after '--' and adds no voice option by default", async () => {
    const run = fakeRun();

    await fallbackController(run).speak("Dinner is ready");

    expect(commands(run)).toEqual([[SAY, ["--", "Dinner is ready"]]]);
  });

  it("adds the voice and rate before '--'", async () => {
    const run = fakeRun();

    await fallbackController(run).speak("Dinner is ready", { voice: "Samantha", rate: 180 });

    expect(commands(run)).toEqual([[SAY, ["-v", "Samantha", "-r", "180", "--", "Dinner is ready"]]]);
  });

  it("keeps text that looks like an option after '--'", async () => {
    const run = fakeRun();

    await fallbackController(run).speak("-v Bad");

    expect(commands(run)).toEqual([[SAY, ["--", "-v Bad"]]]);
  });

  it.each(["-o/tmp/x", "a;b", "x\ny", "", "a".repeat(65)])("rejects the voice %j", async (voice) => {
    const run = fakeRun();

    await expect(fallbackController(run).speak("Hello", { voice })).rejects.toThrow(/Invalid voice name/);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([49, 601, 180.5, NaN])("rejects the rate %d", async (rate) => {
    const run = fakeRun();

    await expect(fallbackController(run).speak("Hello", { rate })).rejects.toThrow(/Speech rate must be/);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["only whitespace", " \n\t"],
    ["containing NUL", "Hello\0there"],
    ["too long", "a".repeat(MAX_SPEECH_LENGTH + 1)],
  ])("rejects text that is %s", async (_case, text) => {
    const run = fakeRun();

    await expect(fallbackController(run).speak(text)).rejects.toThrow(/Text must be/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("playAudioFile", () => {
  // Real files, but `run` is a fake, so nothing is ever played.
  let dir: string;
  let chime: string;

  /** Create an empty file in the temp directory and return its absolute path. */
  function touch(name: string): string {
    const file = join(dir, name);
    writeFileSync(file, "");
    return file;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "audio-test-"));
    chime = touch("chime.wav");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs afplay with the absolute path and resolves to it", async () => {
    const run = fakeRun();

    await expect(fallbackController(run).playAudioFile(chime)).resolves.toBe(chime);

    expect(commands(run)).toEqual([[AFPLAY, [chime]]]);
  });

  it("puts the gain option before the path", async () => {
    const run = fakeRun();

    await fallbackController(run).playAudioFile(chime, 40);

    expect(commands(run)).toEqual([[AFPLAY, ["-v", "0.4", chime]]]);
  });

  it("makes a relative path absolute", async () => {
    const run = fakeRun();

    await fallbackController(run).playAudioFile(relative(process.cwd(), chime));

    expect(commands(run)).toEqual([[AFPLAY, [chime]]]);
  });

  it("never passes a file named like an option as a bare argument", async () => {
    const run = fakeRun();
    const dashed = touch("-v.wav");
    vi.spyOn(process, "cwd").mockReturnValue(dir);

    await fallbackController(run).playAudioFile("-v.wav");

    expect(commands(run)).toEqual([[AFPLAY, [dashed]]]);
    expect(dashed.startsWith("/")).toBe(true);
  });

  it("never uses '--', which afplay does not accept", async () => {
    const run = fakeRun();

    await fallbackController(run).playAudioFile(chime, 100);

    expect(commands(run).flatMap(([, args]) => args)).not.toContain("--");
  });

  it.each(["notes.txt", "script.sh", "no-extension"])("rejects %s as not an audio file", async (name) => {
    const run = fakeRun();

    await expect(fallbackController(run).playAudioFile(touch(name))).rejects.toThrow(/Unsupported file type/);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a file that does not exist", async () => {
    const run = fakeRun();

    await expect(fallbackController(run).playAudioFile(join(dir, "missing.wav"))).rejects.toThrow(
      /File not found/,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a directory even when it has an audio extension", async () => {
    const run = fakeRun();
    const directory = join(dir, "x.wav");
    mkdirSync(directory);

    await expect(fallbackController(run).playAudioFile(directory)).rejects.toThrow(/Not a regular file/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("native mode", () => {
  it("uses the daemon and starts no commands", async () => {
    const run = fakeRun();
    const daemon = fakeDaemonApi();
    const audio = new AudioController({ daemon, run, env: {}, log });

    await expect(audio.setOutputDevice("Office TV")).resolves.toBe("Office TV");
    await expect(audio.setVolume(40.6)).resolves.toBe(41);

    expect(daemon.setOutput).toHaveBeenCalledExactlyOnceWith("Office TV");
    expect(daemon.setVolume).toHaveBeenCalledExactlyOnceWith(41);
    expect(run).not.toHaveBeenCalled();
  });

  it("passes on a DaemonError: the daemon's answer is final, with no fallback", async () => {
    const run = fakeRun();
    const daemon = fakeDaemonApi();
    daemon.setOutput.mockRejectedValue(new DaemonError("Device not found: X"));
    const audio = new AudioController({ daemon, run, env: {}, log });

    await expect(audio.setOutputDevice("X")).rejects.toThrow("Device not found: X");

    expect(run).not.toHaveBeenCalled();
    expect(audio.isNative()).toBe(true);
  });

  it("falls back to system commands for the rest of the session when the daemon is unreachable", async () => {
    const run = fakeRun();
    const daemon = fakeDaemonApi();
    daemon.setOutput.mockRejectedValue(new DaemonConnectionError("connection refused"));
    const audio = new AudioController({ daemon, run, env: {}, log });

    await expect(audio.setOutputDevice("Office TV")).resolves.toBe("Office TV");

    expect(commands(run)).toEqual([["SwitchAudioSource", ["-t", "output", "-s", "Office TV"]]]);
    expect(log).toHaveBeenCalledOnce();
    expect(audio.isNative()).toBe(false);

    await audio.setMuted(true);

    expect(daemon.mute).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("logs the switch to fallback once when several parallel requests fail", async () => {
    const daemon = fakeDaemonApi();
    const unreachable = new DaemonConnectionError("connection refused");
    daemon.listDevices.mockRejectedValue(unreachable);
    daemon.getVolume.mockRejectedValue(unreachable);
    daemon.status.mockRejectedValue(unreachable);
    const audio = new AudioController({ daemon, run: fakeRun(), env: {}, log });

    const status = await audio.getStatus();

    expect(status.native).toBe(false);
    expect(log).toHaveBeenCalledOnce();
  });

  it("passes on an unexpected error without falling back", async () => {
    const run = fakeRun();
    const daemon = fakeDaemonApi();
    daemon.setOutput.mockRejectedValue(new Error("unexpected"));
    const audio = new AudioController({ daemon, run, env: {}, log });

    await expect(audio.setOutputDevice("Office TV")).rejects.toThrow("unexpected");

    expect(run).not.toHaveBeenCalled();
    expect(audio.isNative()).toBe(true);
  });

  it("offers per-device volume and exclusive access through the daemon", async () => {
    const audio = new AudioController({ daemon: fakeDaemonApi(), run: fakeRun(), env: {}, log });

    await expect(audio.setDeviceVolume("Office TV", 30)).resolves.toEqual({ device: "Office TV", level: 30 });
    await expect(audio.hogDevice("Office TV", false)).resolves.toEqual({ device: "Office TV", hogPid: 4242 });
  });

  it("refuses per-device volume and exclusive access without the daemon", async () => {
    const run = fakeRun();
    const audio = fallbackController(run);

    await expect(audio.setDeviceVolume("Office TV", 30)).rejects.toThrow(/requires the native audiod daemon/);
    await expect(audio.hogDevice("Office TV", false)).rejects.toThrow(/requires the native audiod daemon/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("devices reported by the daemon", () => {
  const headset = nativeDevice({
    id: 7,
    uid: "uid-7",
    name: "USB Headset",
    input_channels: 1,
    output_channels: 2,
    is_default_input: true,
    volume: 0.5,
  });
  const speaker = nativeDevice({ id: 3, uid: "uid-3", name: "Living Room Speaker", is_default_output: true });

  it("lists a device with inputs and outputs once per direction, each with its own default flag", () => {
    expect(mapNativeDevices([headset])).toEqual([
      { id: "7", uid: "uid-7", name: "USB Headset", type: "output", transportType: "usb", isDefault: false, volume: 50 },
      { id: "7", uid: "uid-7", name: "USB Headset", type: "input", transportType: "usb", isDefault: true },
    ]);
  });

  it("leaves out the volume when the device has none", () => {
    const [entry] = mapNativeDevices([speaker]);

    expect(entry).toMatchObject({ name: "Living Room Speaker", type: "output", isDefault: true });
    expect(entry).not.toHaveProperty("volume");
  });

  it("listDevices maps the daemon's devices", async () => {
    const daemon = fakeDaemonApi();
    daemon.listDevices.mockResolvedValue([headset, speaker]);
    const audio = new AudioController({ daemon, run: fakeRun(), env: {}, log });

    await expect(audio.listDevices()).resolves.toEqual(mapNativeDevices([headset, speaker]));
  });

  it("getStatus reports the default of each direction, even when they are different devices", async () => {
    const daemon = fakeDaemonApi();
    daemon.listDevices.mockResolvedValue([headset, speaker]);
    const audio = new AudioController({ daemon, run: fakeRun(), env: {}, log });

    await expect(audio.getStatus()).resolves.toMatchObject({
      defaultOutput: "Living Room Speaker",
      defaultInput: "USB Headset",
      systemVolume: 50,
      muted: false,
      native: true,
    });
  });
});

describe("listing devices without the daemon", () => {
  it("parses SwitchAudioSource JSON lines and marks the current devices as default", async () => {
    const outputs = [
      '{"name": "Living Room Speaker", "type": "output", "id": "51", "uid": "uid-51"}',
      '{"name": "Office TV", "type": "output", "id": "62", "uid": "uid-62"}',
    ].join("\n");
    const inputs = '{"name": "USB Microphone", "type": "input", "id": "70", "uid": "uid-70"}\n';
    const run = fakeRun((_file, args) => {
      const type = args[args.indexOf("-t") + 1];
      if (args.includes("-a")) return type === "output" ? outputs : inputs;
      return type === "output" ? "Office TV\n" : "USB Microphone\n";
    });

    const devices = await fallbackController(run).listDevices();

    expect(devices).toEqual([
      { id: "51", uid: "uid-51", name: "Living Room Speaker", type: "output", transportType: "unknown", isDefault: false },
      { id: "62", uid: "uid-62", name: "Office TV", type: "output", transportType: "unknown", isDefault: true },
      { id: "70", uid: "uid-70", name: "USB Microphone", type: "input", transportType: "usb", isDefault: true },
    ]);
    expect(commands(run)[0]).toEqual(["SwitchAudioSource", ["-a", "-t", "output", "-f", "json"]]);
  });

  it("falls back to system_profiler when SwitchAudioSource is not installed", async () => {
    const profile = {
      SPAudioDataType: [
        {
          _items: [
            { _name: "Office TV", coreaudio_device_output: 2, coreaudio_default_audio_output_device: "yes" },
            { _name: "USB Microphone", coreaudio_device_input: 1, coreaudio_default_audio_input_device: "yes" },
          ],
        },
      ],
    };
    const run = vi.fn<RunFn>((file) =>
      file === "SwitchAudioSource"
        ? Promise.reject(commandNotFound(file))
        : Promise.resolve({ stdout: JSON.stringify(profile), stderr: "" }),
    );

    const devices = await fallbackController(run).listDevices();

    expect(devices).toEqual([
      { id: "office-tv", uid: "Office TV", name: "Office TV", type: "output", transportType: "unknown", isDefault: true },
      { id: "usb-microphone", uid: "USB Microphone", name: "USB Microphone", type: "input", transportType: "usb", isDefault: true },
    ]);
    expect(commands(run).at(-1)).toEqual(["/usr/sbin/system_profiler", ["SPAudioDataType", "-json"]]);
  });
});

describe("inferTransportType", () => {
  it.each([
    ["Bluetooth Headphones", "bluetooth"],
    ["HDMI Display", "hdmi"],
    ["USB Audio Interface", "usb"],
    ["AirPlay Receiver", "airplay"],
    ["Built-in Output", "built-in"],
    ["Multi-Output Device", "virtual"],
  ] as const)("recognises %s as %s", (name, expected) => {
    expect(inferTransportType(name)).toBe(expected);
  });

  it("does not guess from a name without a generic keyword", () => {
    expect(inferTransportType("Acme Soundbar 300")).toBe("unknown");
  });
});

describe("listKnownAudioApps", () => {
  it("matches exact executable names only", async () => {
    const ps = [
      "  101 /Applications/Spotify.app/Contents/MacOS/Spotify",
      "  102 /usr/bin/essay",
      "  103 /Applications/Spotify Helper.app/Contents/MacOS/Spotify Helper",
      "  104 /usr/bin/afplay",
    ].join("\n");
    const run = fakeRun(() => ps);

    const apps = await fallbackController(run).listKnownAudioApps();

    expect(apps).toEqual([
      { pid: 101, name: "Spotify" },
      { pid: 104, name: "afplay" },
    ]);
    expect(commands(run)).toEqual([["/bin/ps", ["-eo", "pid=,comm="]]]);
  });
});
