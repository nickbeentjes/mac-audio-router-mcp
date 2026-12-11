/**
 * route_and_play: switch the output device, play or speak, then put the
 * output back.
 */

import type { AudioApi, SpeakOptions } from "./audio.js";
import { errorMessage, preview } from "./text.js";

export interface RouteAndPlayRequest extends SpeakOptions {
  deviceName: string;
  action: "play" | "speak";
  /** File path for "play", text for "speak". */
  content: string;
  /** Device volume (0-100) to set after switching. */
  volume?: number | undefined;
  /** Switch back afterwards (default true). */
  restore?: boolean | undefined;
  /** Device to switch back to. Defaults to the device that was active before. */
  restoreDevice?: string | undefined;
}

export interface RouteAndPlayResult {
  /** What happened, in order, including any restore outcome. */
  steps: string[];
  /** Set when switching, setting the volume or playback failed. */
  error?: string;
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The previous default output is recorded before switching. Once the switch
 * has happened the restore runs in a `finally` block, so it also happens when
 * playback fails. A failed restore is reported as a step; it never replaces
 * the original error.
 */
export async function routeAndPlay(
  audio: AudioApi,
  request: RouteAndPlayRequest,
): Promise<RouteAndPlayResult> {
  const steps: string[] = [];
  const shouldRestore = request.restore ?? true;

  let previous: string | null = null;
  if (shouldRestore && request.restoreDevice === undefined) {
    previous = await audio.getDefaultOutput().catch(() => null);
  }

  let routedTo: string | undefined;
  let error: string | undefined;
  try {
    routedTo = await audio.setOutputDevice(request.deviceName);
    steps.push(`Routed to: ${routedTo}`);

    if (request.volume !== undefined) {
      // Device volume only. No per-playback gain is added on top of it.
      steps.push(`Volume set to: ${await audio.setVolume(request.volume)}%`);
    }

    if (request.action === "play") {
      steps.push(`Played: ${await audio.playAudioFile(request.content)}`);
    } else {
      await audio.speak(request.content, { voice: request.voice, rate: request.rate });
      steps.push(`Spoke: "${preview(request.content)}"`);
    }
  } catch (err) {
    error = errorMessage(err);
  } finally {
    if (routedTo !== undefined) {
      steps.push(await restoreOutput(audio, request, routedTo, previous));
    }
  }

  return error === undefined ? { steps } : { steps, error };
}

/** Never throws: the outcome is described in the returned step. */
async function restoreOutput(
  audio: AudioApi,
  request: RouteAndPlayRequest,
  routedTo: string,
  previous: string | null,
): Promise<string> {
  if (request.restore === false) return `Output left on: ${routedTo}`;

  const target = request.restoreDevice ?? previous;
  if (target === null) {
    return `Output left on: ${routedTo} (the previous device could not be determined)`;
  }
  if (sameName(target, routedTo)) return `Output was already on: ${routedTo}`;

  try {
    return `Restored output to: ${await audio.setOutputDevice(target)}`;
  } catch (err) {
    return `Warning: could not restore output to "${target}": ${errorMessage(err)}`;
  }
}
