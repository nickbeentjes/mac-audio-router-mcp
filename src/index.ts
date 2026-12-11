#!/usr/bin/env node

/**
 * mac-audio-router-mcp
 *
 * An MCP server that exposes macOS audio routing, device management, volume
 * control and playback as tools. This file is the executable entry point: it
 * connects to (or starts) the native daemon and serves the tools over stdio.
 * The tools themselves are defined in server.ts.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AudioController } from "./audio.js";
import { DaemonClient, ensureDaemon } from "./audiod-client.js";
import { createServer } from "./server.js";
import { errorMessage, logToStderr } from "./text.js";
import { ZoneStore } from "./zones.js";

async function main(): Promise<void> {
  const client = new DaemonClient();
  const native = await ensureDaemon(client);
  logToStderr(
    native
      ? `audiod: using native daemon at ${client.socketPath}`
      : "audiod: daemon not available, using system commands",
  );

  const zones = new ZoneStore({ file: process.env.MAC_AUDIO_ROUTER_ZONES });
  zones.load();

  const server = createServer({
    audio: new AudioController({ daemon: native ? client : null }),
    zones,
  });
  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  logToStderr(`Fatal error: ${errorMessage(err)}`);
  process.exit(1);
});
