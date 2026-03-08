#!/usr/bin/env node

/**
 * mac-audio-router-mcp
 *
 * An MCP server that exposes macOS audio routing, device management, volume
 * control, and process monitoring as tools for AI agents.
 *
 * Designed for multi-zone audio environments: smart speakers, HDMI displays,
 * Bluetooth devices, AirPlay endpoints, and multiple microphone stations.
 *
 * Transport: stdio (launched as a subprocess by MCP clients).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  listDevices,
  setOutputDevice,
  setInputDevice,
  getVolume,
  setVolume,
  getMuted,
  setMuted,
  getAudioStatus,
  listAudioProcesses,
  playAudioFile,
  speak,
  getZones,
  configureZones,
  initNativeDaemon,
  isNativeMode,
  type AudioZone,
} from "./audio.js";
import { nativeHogDevice, nativeSetDeviceVolume } from "./audiod-client.js";

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "mac-audio-router",
  version: "0.1.0",
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

// --- Status & Discovery ---

server.tool(
  "get_audio_status",
  "Get complete audio system status: all devices, zones, active processes, volume, and routing",
  {},
  async () => {
    const status = await getAudioStatus();
    return {
      content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
    };
  },
);

server.tool(
  "list_audio_devices",
  "List all audio input and output devices connected to this Mac, including Bluetooth, HDMI, USB, AirPlay, and built-in devices",
  {},
  async () => {
    const devices = await listDevices();
    return {
      content: [{ type: "text", text: JSON.stringify(devices, null, 2) }],
    };
  },
);

server.tool(
  "list_audio_zones",
  "List configured audio zones and their current routing assignments",
  {},
  async () => {
    const zones = getZones();
    return {
      content: [{ type: "text", text: JSON.stringify(zones, null, 2) }],
    };
  },
);

server.tool(
  "list_audio_processes",
  "List processes currently using audio hardware (players, browsers, voice apps)",
  {},
  async () => {
    const processes = await listAudioProcesses();
    return {
      content: [{ type: "text", text: JSON.stringify(processes, null, 2) }],
    };
  },
);

// --- Output Routing ---

server.tool(
  "set_output_device",
  "Route system audio output to a specific device by name. Use list_audio_devices first to see available devices.",
  {
    device_name: z.string().describe("Exact name of the output device (e.g., 'Samsung TV', 'AIWA AWWS01')"),
  },
  async ({ device_name }) => {
    const result = await setOutputDevice(device_name);
    return { content: [{ type: "text", text: result }] };
  },
);

server.tool(
  "set_input_device",
  "Set the active microphone / audio input device by name. Use list_audio_devices first to see available devices.",
  {
    device_name: z.string().describe("Exact name of the input device"),
  },
  async ({ device_name }) => {
    const result = await setInputDevice(device_name);
    return { content: [{ type: "text", text: result }] };
  },
);

// --- Volume Control ---

server.tool(
  "get_volume",
  "Get the current system output volume level (0-100)",
  {},
  async () => {
    const vol = await getVolume();
    return { content: [{ type: "text", text: `Volume: ${vol}%` }] };
  },
);

server.tool(
  "set_volume",
  "Set the system output volume level",
  {
    level: z.number().min(0).max(100).describe("Volume level from 0 (silent) to 100 (maximum)"),
  },
  async ({ level }) => {
    const result = await setVolume(level);
    return { content: [{ type: "text", text: result }] };
  },
);

server.tool(
  "mute",
  "Mute or unmute the system audio output",
  {
    muted: z.boolean().describe("true to mute, false to unmute"),
  },
  async ({ muted }) => {
    const result = await setMuted(muted);
    return { content: [{ type: "text", text: result }] };
  },
);

// --- Zone Management ---

server.tool(
  "configure_zone",
  "Create or update an audio zone with a specific output device, input device, and volume level. Zones let you manage multi-room or multi-purpose audio routing.",
  {
    zone_id: z.string().describe("Unique zone identifier (e.g., 'salon', 'bridge', 'cockpit')"),
    name: z.string().describe("Human-readable zone name"),
    description: z.string().optional().describe("What this zone is used for"),
    output_device: z.string().optional().describe("Output device name to assign to this zone"),
    input_device: z.string().optional().describe("Input device (microphone) name to assign to this zone"),
    volume: z.number().min(0).max(100).optional().describe("Zone volume level"),
  },
  async ({ zone_id, name, description, output_device, input_device, volume }) => {
    const current = getZones();
    const existing = current.findIndex((z) => z.id === zone_id);

    const zone: AudioZone = {
      id: zone_id,
      name,
      description: description ?? "",
      outputDevice: output_device ?? null,
      inputDevice: input_device ?? null,
      volume: volume ?? 50,
      muted: false,
    };

    if (existing >= 0) {
      current[existing] = zone;
    } else {
      current.push(zone);
    }

    configureZones(current);

    // Apply routing if devices are specified
    const results: string[] = [`Zone "${name}" configured`];

    if (output_device) {
      try {
        await setOutputDevice(output_device);
        results.push(`Output routed to: ${output_device}`);
      } catch (err) {
        results.push(`Warning: could not set output device: ${err}`);
      }
    }

    if (input_device) {
      try {
        await setInputDevice(input_device);
        results.push(`Input set to: ${input_device}`);
      } catch (err) {
        results.push(`Warning: could not set input device: ${err}`);
      }
    }

    if (volume !== undefined) {
      try {
        await setVolume(volume);
        results.push(`Volume set to: ${volume}%`);
      } catch (err) {
        results.push(`Warning: could not set volume: ${err}`);
      }
    }

    return { content: [{ type: "text", text: results.join("\n") }] };
  },
);

server.tool(
  "activate_zone",
  "Switch the system audio routing to match a pre-configured zone's settings",
  {
    zone_id: z.string().describe("Zone identifier to activate"),
  },
  async ({ zone_id }) => {
    const zone = getZones().find((z) => z.id === zone_id);
    if (!zone) {
      return {
        content: [{ type: "text", text: `Zone "${zone_id}" not found. Use list_audio_zones to see available zones.` }],
        isError: true,
      };
    }

    const results: string[] = [`Activating zone: ${zone.name}`];

    if (zone.outputDevice) {
      try {
        await setOutputDevice(zone.outputDevice);
        results.push(`Output: ${zone.outputDevice}`);
      } catch (err) {
        results.push(`Output failed: ${err}`);
      }
    }

    if (zone.inputDevice) {
      try {
        await setInputDevice(zone.inputDevice);
        results.push(`Input: ${zone.inputDevice}`);
      } catch (err) {
        results.push(`Input failed: ${err}`);
      }
    }

    if (!zone.muted) {
      await setVolume(zone.volume);
      results.push(`Volume: ${zone.volume}%`);
    } else {
      await setMuted(true);
      results.push("Muted");
    }

    return { content: [{ type: "text", text: results.join("\n") }] };
  },
);

// --- Playback ---

server.tool(
  "play_audio",
  "Play an audio file through the current default output device. Supports WAV, MP3, AAC, AIFF.",
  {
    file_path: z.string().describe("Absolute path to the audio file"),
    volume: z.number().min(0).max(100).optional().describe("Playback volume (0-100)"),
  },
  async ({ file_path, volume }) => {
    const result = await playAudioFile(file_path, volume);
    return { content: [{ type: "text", text: result }] };
  },
);

server.tool(
  "speak_text",
  "Speak text aloud using macOS text-to-speech on the current output device",
  {
    text: z.string().describe("Text to speak"),
    voice: z.string().optional().describe("macOS voice name (default: Daniel). Use 'say -v ?' to list available voices."),
    rate: z.number().optional().describe("Speech rate in words per minute"),
  },
  async ({ text, voice, rate }) => {
    const result = await speak(text, voice ?? "Daniel", rate);
    return { content: [{ type: "text", text: result }] };
  },
);

// --- Utility ---

server.tool(
  "route_and_play",
  "Switch output to a specific device, then play an audio file or speak text. Atomic operation for targeted audio delivery.",
  {
    device_name: z.string().describe("Output device to route to"),
    action: z.enum(["play", "speak"]).describe("Whether to play a file or speak text"),
    content: z.string().describe("File path (for play) or text (for speak)"),
    volume: z.number().min(0).max(100).optional().describe("Volume level"),
    restore_device: z.string().optional().describe("Device to switch back to after playback"),
  },
  async ({ device_name, action, content: payload, volume, restore_device }) => {
    const results: string[] = [];

    // Switch output
    await setOutputDevice(device_name);
    results.push(`Routed to: ${device_name}`);

    // Set volume if specified
    if (volume !== undefined) {
      await setVolume(volume);
    }

    // Perform action
    if (action === "play") {
      await playAudioFile(payload, volume);
      results.push(`Played: ${payload}`);
    } else {
      await speak(payload);
      results.push(`Spoke: "${payload.substring(0, 50)}..."`);
    }

    // Restore previous device
    if (restore_device) {
      await setOutputDevice(restore_device);
      results.push(`Restored output to: ${restore_device}`);
    }

    return { content: [{ type: "text", text: results.join("\n") }] };
  },
);

// --- Native daemon tools (only available when audiod is running) ---

server.tool(
  "hog_device",
  "Take exclusive access to an audio device (prevents other apps from using it). Requires the native audiod daemon.",
  {
    device_name: z.string().describe("Device name to take exclusive access to"),
    release: z.boolean().optional().describe("Set to true to release exclusive access"),
  },
  async ({ device_name, release }) => {
    if (!isNativeMode()) {
      return {
        content: [{ type: "text", text: "Hog mode requires the native audiod daemon. Build it with: cd native && make" }],
        isError: true,
      };
    }
    const result = await nativeHogDevice(device_name, release ?? false);
    return { content: [{ type: "text", text: result }] };
  },
);

server.tool(
  "set_device_volume",
  "Set volume on a specific device (not just the default). Requires the native audiod daemon.",
  {
    device_name: z.string().describe("Device name"),
    level: z.number().min(0).max(100).describe("Volume level 0-100"),
  },
  async ({ device_name, level }) => {
    if (!isNativeMode()) {
      return {
        content: [{ type: "text", text: "Per-device volume requires the native audiod daemon. Build it with: cd native && make" }],
        isError: true,
      };
    }
    const result = await nativeSetDeviceVolume(device_name, level);
    return { content: [{ type: "text", text: result }] };
  },
);

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

async function main() {
  // Try to connect to native audiod daemon
  await initNativeDaemon();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`mac-audio-router-mcp running (native: ${isNativeMode()})`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
