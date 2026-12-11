import { beforeEach, describe, expect, it } from "vitest";
import { routeAndPlay } from "../src/route.js";
import { fakeAudio } from "./helpers.js";

const PREVIOUS = "Living Room Speaker"; // what fakeAudio reports as the current output
const TARGET = "Office TV";

let audio: ReturnType<typeof fakeAudio>;

beforeEach(() => {
  audio = fakeAudio();
});

/** Make only the switch back to `device` fail; other switches still succeed. */
function failRestoreTo(device: string): void {
  audio.setOutputDevice.mockImplementation((name) =>
    name === device ? Promise.reject(new Error("device went away")) : Promise.resolve(name),
  );
}

describe("routeAndPlay", () => {
  it("switches, sets the volume, speaks, then restores the previous device, in that order", async () => {
    const result = await routeAndPlay(audio, {
      deviceName: TARGET,
      action: "speak",
      content: "Dinner is ready",
      volume: 30,
    });

    expect(result).toEqual({
      steps: [
        `Routed to: ${TARGET}`,
        "Volume set to: 30%",
        'Spoke: "Dinner is ready"',
        `Restored output to: ${PREVIOUS}`,
      ],
    });
    expect(audio.setOutputDevice.mock.calls).toEqual([[TARGET], [PREVIOUS]]);
    const [switchTo, restore] = audio.setOutputDevice.mock.invocationCallOrder;
    const order = [
      audio.getDefaultOutput.mock.invocationCallOrder[0],
      switchTo,
      audio.setVolume.mock.invocationCallOrder[0],
      audio.speak.mock.invocationCallOrder[0],
      restore,
    ];
    expect(order.every((n) => n !== undefined)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => (a ?? 0) - (b ?? 0)));
  });

  it("passes voice and rate on to speak", async () => {
    await routeAndPlay(audio, {
      deviceName: TARGET,
      action: "speak",
      content: "Hello",
      voice: "Samantha",
      rate: 180,
    });

    expect(audio.speak).toHaveBeenCalledExactlyOnceWith("Hello", { voice: "Samantha", rate: 180 });
  });

  it("plays a file with the device volume only, adding no per-playback gain", async () => {
    await routeAndPlay(audio, { deviceName: TARGET, action: "play", content: "/tmp/chime.wav", volume: 30 });

    expect(audio.setVolume).toHaveBeenCalledExactlyOnceWith(30);
    expect(audio.playAudioFile.mock.calls).toEqual([["/tmp/chime.wav"]]);
    expect(audio.speak).not.toHaveBeenCalled();
  });

  it("still restores when playback fails, and reports the playback error", async () => {
    audio.playAudioFile.mockRejectedValue(new Error("File not found: /tmp/chime.wav"));

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "play", content: "/tmp/chime.wav" });

    expect(result.error).toBe("File not found: /tmp/chime.wav");
    expect(result.steps).toEqual([`Routed to: ${TARGET}`, `Restored output to: ${PREVIOUS}`]);
    expect(audio.setOutputDevice).toHaveBeenLastCalledWith(PREVIOUS);
  });

  it("keeps the playback error when the restore fails too, and adds a warning step", async () => {
    audio.speak.mockRejectedValue(new Error("speech failed"));
    failRestoreTo(PREVIOUS);

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "speak", content: "Hello" });

    expect(result.error).toBe("speech failed");
    expect(result.steps.at(-1)).toBe(
      `Warning: could not restore output to "${PREVIOUS}": device went away`,
    );
  });

  it("reports a failed restore as a warning step, not an error, when playback succeeded", async () => {
    failRestoreTo(PREVIOUS);

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "speak", content: "Hello" });

    expect(result.error).toBeUndefined();
    expect(result.steps.at(-1)).toMatch(/^Warning: could not restore output/);
  });

  it("does not restore when restore is false", async () => {
    const result = await routeAndPlay(audio, {
      deviceName: TARGET,
      action: "speak",
      content: "Hello",
      restore: false,
    });

    expect(audio.getDefaultOutput).not.toHaveBeenCalled();
    expect(audio.setOutputDevice.mock.calls).toEqual([[TARGET]]);
    expect(result.steps.at(-1)).toBe(`Output left on: ${TARGET}`);
  });

  it("restores to restoreDevice instead of the previous device", async () => {
    await routeAndPlay(audio, {
      deviceName: TARGET,
      action: "speak",
      content: "Hello",
      restoreDevice: "Kitchen Speaker",
    });

    expect(audio.getDefaultOutput).not.toHaveBeenCalled();
    expect(audio.setOutputDevice.mock.calls).toEqual([[TARGET], ["Kitchen Speaker"]]);
  });

  it("leaves the output where it is, and says so, when the previous device is unknown", async () => {
    audio.getDefaultOutput.mockResolvedValue(null);

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "speak", content: "Hello" });

    expect(audio.setOutputDevice.mock.calls).toEqual([[TARGET]]);
    expect(result.steps.at(-1)).toBe(
      `Output left on: ${TARGET} (the previous device could not be determined)`,
    );
    expect(result.error).toBeUndefined();
  });

  it("does not switch a second time when the previous device is the target (ignoring case)", async () => {
    audio.getDefaultOutput.mockResolvedValue("OFFICE tv");

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "speak", content: "Hello" });

    expect(audio.setOutputDevice.mock.calls).toEqual([[TARGET]]);
    expect(result.steps.at(-1)).toBe(`Output was already on: ${TARGET}`);
  });

  it("reports a failed switch and neither plays nor restores", async () => {
    audio.setOutputDevice.mockRejectedValue(new Error(`Device not found: ${TARGET}`));

    const result = await routeAndPlay(audio, { deviceName: TARGET, action: "speak", content: "Hello" });

    expect(result).toEqual({ steps: [], error: `Device not found: ${TARGET}` });
    expect(audio.setOutputDevice).toHaveBeenCalledOnce();
    expect(audio.speak).not.toHaveBeenCalled();
  });
});
