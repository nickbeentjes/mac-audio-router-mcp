import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { VERSION } from "../src/version.js";
import { ZoneStore } from "../src/zones.js";
import { fakeAudio } from "./helpers.js";

let audio: ReturnType<typeof fakeAudio>;
let client: Client;

// A real MCP client talks to the real server over an in-memory transport;
// only the audio layer behind the tools is a fake.
beforeEach(async () => {
  audio = fakeAudio();
  const server = createServer({ audio, zones: new ZoneStore() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
});

/** Call a tool and return its text output and error flag. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  return { text, isError: result.isError === true };
}

describe("server metadata", () => {
  it("offers exactly the documented tools", async () => {
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "get_audio_status",
        "list_audio_devices",
        "list_audio_zones",
        "list_known_audio_apps",
        "set_output_device",
        "set_input_device",
        "get_volume",
        "set_volume",
        "mute",
        "configure_zone",
        "activate_zone",
        "play_audio",
        "speak_text",
        "route_and_play",
        "hog_device",
        "set_device_volume",
      ].sort(),
    );
  });

  it("reports the package version", () => {
    expect(client.getServerVersion()).toMatchObject({ name: "mac-audio-router", version: VERSION });
  });

  it("describes its tools in generic terms, without unmeasured performance claims", async () => {
    // Words tied to one particular installation. Assembled from fragments so
    // that this file itself stays free of them.
    const fragments = [
      ["sal", "on"],
      ["bri", "dge"],
      ["cock", "pit"],
      ["anc", "hor"],
      ["ya", "cht"],
      ["ves", "sel"],
      ["ai", "wa"],
      ["sam", "sung"],
      ["j", "bl"],
      ["home", "brew"],
      ["sub-", "millisecond"],
    ];
    const banned = new RegExp(fragments.map((parts) => parts.join("")).join("|"), "i");
    const { tools } = await client.listTools();

    for (const tool of tools) {
      // Covers the tool description and every input-schema description.
      expect(JSON.stringify(tool), tool.name).not.toMatch(banned);
    }
  });
});

describe("tool calls", () => {
  it("returns the result of a successful call", async () => {
    const result = await call("set_output_device", { device_name: "Office TV" });

    expect(result).toEqual({ text: "Output device set to: Office TV", isError: false });
    expect(audio.setOutputDevice).toHaveBeenCalledExactlyOnceWith("Office TV");
  });

  it("reports a failure as an error result with the message only, no stack trace", async () => {
    audio.setOutputDevice.mockRejectedValue(new Error("Device not found: Office TV"));

    const result = await call("set_output_device", { device_name: "Office TV" });

    expect(result).toEqual({ text: "Error: Device not found: Office TV", isError: true });
    expect(result.text).not.toContain("    at ");
  });

  it("rejects input outside the schema without calling the audio layer", async () => {
    const result = await call("set_volume", { level: 101 });

    expect(result.isError).toBe(true);
    expect(audio.setVolume).not.toHaveBeenCalled();
  });

  it("shows short spoken text in full, without an ellipsis", async () => {
    const result = await call("speak_text", { text: "Hello" });

    expect(result).toEqual({ text: 'Spoke: "Hello"', isError: false });
    expect(audio.speak).toHaveBeenCalledExactlyOnceWith("Hello", { voice: undefined, rate: undefined });
  });
});

describe("zones", () => {
  const office = { zone_id: "office", name: "Office", output_device: "Office TV", volume: 30 };

  it("configures a zone, lists it, and activates it", async () => {
    const configured = await call("configure_zone", office);
    expect(configured).toEqual({
      text: 'Zone "Office" configured\nOutput: Office TV\nVolume: 30%',
      isError: false,
    });

    const listed = await call("list_audio_zones");
    expect(JSON.parse(listed.text)).toContainEqual({
      id: "office",
      name: "Office",
      description: "",
      outputDevice: "Office TV",
      inputDevice: null,
      volume: 30,
      muted: false,
    });

    audio.setOutputDevice.mockClear();
    audio.setVolume.mockClear();
    const activated = await call("activate_zone", { zone_id: "office" });
    expect(activated).toEqual({
      text: "Activating zone: Office\nOutput: Office TV\nVolume: 30%",
      isError: false,
    });
    expect(audio.setOutputDevice).toHaveBeenCalledExactlyOnceWith("Office TV");
    expect(audio.setVolume).toHaveBeenCalledExactlyOnceWith(30);
  });

  it("reports an unknown zone as an error", async () => {
    const result = await call("activate_zone", { zone_id: "garage" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Zone "garage" not found');
    expect(audio.setOutputDevice).not.toHaveBeenCalled();
  });
});

describe("route_and_play", () => {
  const request = { device_name: "Office TV", action: "speak", content: "Dinner is ready" };

  it("lists the steps taken on success", async () => {
    const result = await call("route_and_play", request);

    expect(result).toEqual({
      text: 'Routed to: Office TV\nSpoke: "Dinner is ready"\nRestored output to: Living Room Speaker',
      isError: false,
    });
  });

  it("reports a failure as an error that still includes the steps taken", async () => {
    audio.speak.mockRejectedValue(new Error("speech failed"));

    const result = await call("route_and_play", request);

    expect(result).toEqual({
      text: "Error: speech failed\nRouted to: Office TV\nRestored output to: Living Room Speaker",
      isError: true,
    });
  });
});
