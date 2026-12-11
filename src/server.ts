/**
 * MCP tool definitions.
 *
 * `createServer` only wires tools to the audio layer and the zone store, both
 * of which are passed in, so tests can drive every tool through an in-memory
 * transport without touching the real system.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  MAX_DEVICE_NAME_LENGTH,
  MAX_SPEECH_LENGTH,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  type AudioApi,
} from "./audio.js";
import { routeAndPlay } from "./route.js";
import { errorMessage, preview } from "./text.js";
import { VERSION } from "./version.js";
import type { AudioZone, ZoneStore } from "./zones.js";

export interface ServerDeps {
  audio: AudioApi;
  zones: ZoneStore;
}

const text = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }] });
const json = (value: unknown): CallToolResult => text(JSON.stringify(value, null, 2));
const failure = (message: string): CallToolResult => ({
  content: [{ type: "text", text: `Error: ${message}` }],
  isError: true,
});

/** Run a tool handler; a thrown error becomes an `isError` result with its message only. */
async function guarded(handler: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try {
    return await handler();
  } catch (err) {
    return failure(errorMessage(err));
  }
}

const deviceName = z.string().min(1).max(MAX_DEVICE_NAME_LENGTH);
const level = z.number().min(0).max(100);
const voice = z
  .string()
  .max(64)
  .optional()
  .describe("macOS voice name; run `say -v '?'` to list them. Default: the system voice.");
const rate = z
  .number()
  .int()
  .min(MIN_SPEECH_RATE)
  .max(MAX_SPEECH_RATE)
  .optional()
  .describe(`Speech rate in words per minute (${MIN_SPEECH_RATE}-${MAX_SPEECH_RATE})`);

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const CHANGES_STATE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export function createServer({ audio, zones }: ServerDeps): McpServer {
  const server = new McpServer({ name: "mac-audio-router", version: VERSION });

  // --- Status and discovery --------------------------------------------------

  server.registerTool(
    "get_audio_status",
    {
      description:
        "Get an overview of the audio system: devices, default output and input, volume, mute state, configured zones, and known audio apps that are running",
      annotations: READ_ONLY,
    },
    () => guarded(async () => json({ ...(await audio.getStatus()), zones: zones.list() })),
  );

  server.registerTool(
    "list_audio_devices",
    {
      description:
        "List audio devices on this Mac. A device with both inputs and outputs is listed once per direction.",
      annotations: READ_ONLY,
    },
    () => guarded(async () => json(await audio.listDevices())),
  );

  server.registerTool(
    "list_audio_zones",
    { description: "List configured audio zones and their device and volume settings", annotations: READ_ONLY },
    () => guarded(() => json(zones.list())),
  );

  server.registerTool(
    "list_known_audio_apps",
    {
      description:
        "Heuristic: list running processes whose names match a built-in list of common audio apps (players, browsers, call apps). It does not query CoreAudio, so it cannot tell which processes are actually playing or recording.",
      annotations: READ_ONLY,
    },
    () => guarded(async () => json(await audio.listKnownAudioApps())),
  );

  // --- Routing ---------------------------------------------------------------

  server.registerTool(
    "set_output_device",
    {
      description:
        "Make a device the default audio output. Use list_audio_devices to see the available names.",
      inputSchema: {
        device_name: deviceName.describe("Name of the output device, e.g. 'Living Room Speaker'"),
      },
      annotations: CHANGES_STATE,
    },
    ({ device_name }) =>
      guarded(async () => text(`Output device set to: ${await audio.setOutputDevice(device_name)}`)),
  );

  server.registerTool(
    "set_input_device",
    {
      description:
        "Make a device the default audio input (microphone). Use list_audio_devices to see the available names.",
      inputSchema: { device_name: deviceName.describe("Name of the input device") },
      annotations: CHANGES_STATE,
    },
    ({ device_name }) =>
      guarded(async () => text(`Input device set to: ${await audio.setInputDevice(device_name)}`)),
  );

  // --- Volume ----------------------------------------------------------------

  server.registerTool(
    "get_volume",
    { description: "Get the volume of the default output device (0-100)", annotations: READ_ONLY },
    () => guarded(async () => text(`Volume: ${await audio.getVolume()}%`)),
  );

  server.registerTool(
    "set_volume",
    {
      description: "Set the volume of the default output device",
      inputSchema: { level: level.describe("Volume from 0 (silent) to 100 (maximum)") },
      annotations: CHANGES_STATE,
    },
    ({ level: requested }) =>
      guarded(async () => text(`Volume set to ${await audio.setVolume(requested)}%`)),
  );

  server.registerTool(
    "mute",
    {
      description: "Mute or unmute the default output device",
      inputSchema: { muted: z.boolean().describe("true to mute, false to unmute") },
      annotations: CHANGES_STATE,
    },
    ({ muted }) =>
      guarded(async () => {
        await audio.setMuted(muted);
        return text(muted ? "Audio muted" : "Audio unmuted");
      }),
  );

  // --- Zones -----------------------------------------------------------------

  /** Run one routing step and describe the outcome instead of throwing. */
  const step = async (label: string, action: () => Promise<string | number>, unit = ""): Promise<string> => {
    try {
      return `${label}: ${await action()}${unit}`;
    } catch (err) {
      return `Warning: ${label.toLowerCase()} not applied: ${errorMessage(err)}`;
    }
  };

  server.registerTool(
    "configure_zone",
    {
      description:
        "Create or replace an audio zone (a named preset of output device, input device and volume) and apply its settings now.",
      inputSchema: {
        zone_id: z.string().min(1).max(64).describe("Unique zone identifier, e.g. 'living-room' or 'office'"),
        name: z.string().min(1).max(128).describe("Human-readable zone name"),
        description: z.string().max(512).optional().describe("What this zone is used for"),
        output_device: deviceName.optional().describe("Output device name for this zone"),
        input_device: deviceName.optional().describe("Input device (microphone) name for this zone"),
        volume: level.optional().describe("Zone volume, 0-100 (default 50)"),
      },
      annotations: CHANGES_STATE,
    },
    ({ zone_id, name, description, output_device, input_device, volume }) =>
      guarded(async () => {
        const zone: AudioZone = {
          id: zone_id,
          name,
          description: description ?? "",
          outputDevice: output_device ?? null,
          inputDevice: input_device ?? null,
          volume: volume ?? 50,
          muted: false,
        };
        const saved = zones.upsert(zone);
        const lines = [`Zone "${name}" configured`];
        if (saved.error !== undefined) lines.push(`Warning: ${saved.error}`);

        if (output_device !== undefined) {
          lines.push(await step("Output", () => audio.setOutputDevice(output_device)));
        }
        if (input_device !== undefined) {
          lines.push(await step("Input", () => audio.setInputDevice(input_device)));
        }
        if (volume !== undefined) {
          lines.push(await step("Volume", () => audio.setVolume(volume), "%"));
        }
        return text(lines.join("\n"));
      }),
  );

  server.registerTool(
    "activate_zone",
    {
      description: "Apply a configured zone: switch to its devices and set its volume (or mute it)",
      inputSchema: { zone_id: z.string().min(1).max(64).describe("Identifier of the zone to activate") },
      annotations: CHANGES_STATE,
    },
    ({ zone_id }) =>
      guarded(async () => {
        const zone = zones.get(zone_id);
        if (zone === undefined) {
          return failure(`Zone "${preview(zone_id)}" not found. Use list_audio_zones to see the zones.`);
        }
        const lines = [`Activating zone: ${zone.name}`];
        const { outputDevice, inputDevice } = zone;
        if (outputDevice !== null) {
          lines.push(await step("Output", () => audio.setOutputDevice(outputDevice)));
        }
        if (inputDevice !== null) {
          lines.push(await step("Input", () => audio.setInputDevice(inputDevice)));
        }
        if (zone.muted) {
          lines.push(
            await step("Mute", async () => {
              await audio.setMuted(true);
              return "on";
            }),
          );
        } else {
          lines.push(await step("Volume", () => audio.setVolume(zone.volume), "%"));
        }
        return text(lines.join("\n"));
      }),
  );

  // --- Playback --------------------------------------------------------------

  server.registerTool(
    "play_audio",
    {
      description:
        "Play an audio file on the default output device and wait for it to finish. Supported: WAV, MP3, AAC, M4A, AIFF, CAF, FLAC.",
      inputSchema: {
        file_path: z.string().min(1).max(4096).describe("Path to the audio file"),
        volume: level
          .optional()
          .describe("Gain for this playback only, 0-100 (default 100); the device volume is not changed"),
      },
      annotations: CHANGES_STATE,
    },
    ({ file_path, volume }) =>
      guarded(async () => text(`Played: ${await audio.playAudioFile(file_path, volume)}`)),
  );

  server.registerTool(
    "speak_text",
    {
      description: "Speak text with macOS text-to-speech on the default output device",
      inputSchema: {
        text: z.string().min(1).max(MAX_SPEECH_LENGTH).describe("Text to speak"),
        voice,
        rate,
      },
      annotations: CHANGES_STATE,
    },
    ({ text: words, voice: voiceName, rate: wordsPerMinute }) =>
      guarded(async () => {
        await audio.speak(words, { voice: voiceName, rate: wordsPerMinute });
        return text(`Spoke: "${preview(words)}"`);
      }),
  );

  server.registerTool(
    "route_and_play",
    {
      description:
        "Switch the output to a device, play a file or speak text, then switch back. The previous output is restored even if playback fails, unless restore is false.",
      inputSchema: {
        device_name: deviceName.describe("Output device to play on, e.g. 'Office TV'"),
        action: z.enum(["play", "speak"]).describe("'play' an audio file or 'speak' text"),
        content: z.string().min(1).max(MAX_SPEECH_LENGTH).describe("File path (play) or text (speak)"),
        volume: level.optional().describe("Device volume to set after switching, 0-100"),
        voice,
        rate,
        restore: z
          .boolean()
          .optional()
          .describe("Switch the output back afterwards (default true). false leaves it on device_name."),
        restore_device: deviceName
          .optional()
          .describe("Device to switch back to. Default: the device that was active before."),
      },
      annotations: CHANGES_STATE,
    },
    (args) =>
      guarded(async () => {
        const result = await routeAndPlay(audio, {
          deviceName: args.device_name,
          action: args.action,
          content: args.content,
          volume: args.volume,
          voice: args.voice,
          rate: args.rate,
          restore: args.restore,
          restoreDevice: args.restore_device,
        });
        if (result.error === undefined) return text(result.steps.join("\n"));
        return failure([result.error, ...result.steps].join("\n"));
      }),
  );

  // --- Daemon-only tools -----------------------------------------------------

  server.registerTool(
    "hog_device",
    {
      description:
        "Take or release exclusive access to an audio device, which stops other apps from using it. Requires the native audiod daemon.",
      inputSchema: {
        device_name: deviceName.describe("Device name"),
        release: z.boolean().optional().describe("true to release exclusive access (default false)"),
      },
      annotations: CHANGES_STATE,
    },
    ({ device_name, release }) =>
      guarded(async () => {
        const result = await audio.hogDevice(device_name, release ?? false);
        return text(
          result.hogPid === -1
            ? `Exclusive access released on ${result.device}`
            : `Exclusive access to ${result.device} held by pid ${result.hogPid}`,
        );
      }),
  );

  server.registerTool(
    "set_device_volume",
    {
      description:
        "Set the volume of a specific output device, not only the default one. Requires the native audiod daemon.",
      inputSchema: {
        device_name: deviceName.describe("Output device name"),
        level: level.describe("Volume from 0 to 100"),
      },
      annotations: CHANGES_STATE,
    },
    ({ device_name, level: requested }) =>
      guarded(async () => {
        const result = await audio.setDeviceVolume(device_name, requested);
        return text(`Volume on ${result.device} set to ${result.level}%`);
      }),
  );

  return server;
}
