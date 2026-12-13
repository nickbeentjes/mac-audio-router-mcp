# mac-audio-router-mcp

[![CI](https://github.com/nickbeentjes/mac-audio-router-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/nickbeentjes/mac-audio-router-mcp/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent inspect and control audio on a Mac: list devices, switch the default output or input, set volume and mute, define named "zones" (device + volume presets), and play a file or speak text on a chosen output.

It has two parts:

- a TypeScript MCP server (stdio transport), and
- `audiod`, an optional small C daemon that talks to the CoreAudio HAL directly over a Unix socket. Without it the server falls back to `osascript` and, if installed, [SwitchAudioSource](https://github.com/deweller/switchaudio-osx).

## Why

I wanted my AI agents on a Mac mini to choose which speaker they talk through, set volume and use the microphone, without me touching the machine. The first commit was made by Kees, my own agent running on that Mac mini, from my brief. For 0.2.0 I had the whole thing reviewed and rewritten: JSON handling in the C daemon made safe, every request validated, the socket made private to the user, and tests added on both sides. The Status section below says plainly what is and isn't verified.

## Status

Version 0.2.0. Experimental; not published to npm. Read this section before relying on it.

**Covered by automated tests** (run in CI on `macos-latest`; see [Development](#development)):

- TypeScript unit tests (156) with every system command and the daemon mocked, including hostile device names, text, voices and file paths.
- C unit tests (363 checks, also run under AddressSanitizer/UBSan) for JSON escaping, the request parser, line framing, device-name matching and the request dispatcher against a mock backend, including malformed and randomised input.
- Integration tests that start the real `audiod` on a temporary socket and send **read-only** requests (`ping`, `status`, `list_devices`, `get_volume`, malformed and over-long input), and check the socket permissions and start-up refusals.

**Not covered by automated tests, and not verified on real hardware since the 0.2.0 rewrite:**

- Everything that changes audio state: switching devices, setting volume, mute, exclusive ("hog") access, and playback through `say`/`afplay`. These paths are tested only against mocks. Treat them as experimental.
- The SwitchAudioSource fallback. It is exercised only through mocks; the tool was not installed on the development machine.
- Bluetooth, HDMI, AirPlay, USB and aggregate devices. The development machine (a Mac mini on macOS 26, Apple Silicon) has only its built-in speakers. Transport types are reported as CoreAudio gives them; nothing device-specific has been tried.
- Intel Macs and macOS versions older than 26.

## Requirements

- macOS (the daemon needs the macOS 12 SDK or newer; only macOS 26 has been tested)
- Node.js 22.12 or newer
- Xcode command line tools (`xcode-select --install`) to build `audiod`
- Optional: `brew install switchaudio-osx` for device switching without the daemon

## Install

The package is not on npm. Clone and build it:

```shell
git clone https://github.com/nickbeentjes/mac-audio-router-mcp.git
cd mac-audio-router-mcp
npm install            # installs dependencies and compiles TypeScript to build/
npm run build:native   # optional: compiles native/audiod
```

Then point your MCP client at the built entry file. For Claude Desktop, add this to `~/Library/Application Support/Claude/claude_desktop_config.json`, using the path of your clone:

```json
{
  "mcpServers": {
    "audio": {
      "command": "node",
      "args": ["/absolute/path/to/mac-audio-router-mcp/build/index.js"]
    }
  }
}
```

MCP clients started from the Dock usually have a minimal `PATH`. If `node` or `SwitchAudioSource` is not found, use absolute paths (`command`, and `SWITCHAUDIOSOURCE_PATH` in `env`).

## Tools

| Tool | Parameters | What it does |
|------|-----------|--------------|
| `get_audio_status` | none | Devices, default output/input, volume, mute, zones, known audio apps, and whether the daemon is in use |
| `list_audio_devices` | none | Input and output devices, one entry per direction a device supports |
| `list_audio_zones` | none | Configured zones |
| `list_known_audio_apps` | none | Running processes whose executable name is on a fixed list of common audio apps. A heuristic: it does not ask CoreAudio which processes are actually using audio |
| `set_output_device` | `device_name` | Set the default output device |
| `set_input_device` | `device_name` | Set the default input device |
| `get_volume` | none | Volume of the default output, 0-100 |
| `set_volume` | `level` | Set the volume of the default output, 0-100 |
| `mute` | `muted` | Mute or unmute the default output |
| `configure_zone` | `zone_id`, `name`, `description?`, `output_device?`, `input_device?`, `volume?` | Create or replace a zone and apply it |
| `activate_zone` | `zone_id` | Apply a zone's devices and volume |
| `play_audio` | `file_path`, `volume?` | Play an audio file with `afplay` and wait for it to finish |
| `speak_text` | `text`, `voice?`, `rate?` | Speak text with `say` |
| `route_and_play` | `device_name`, `action` (`play` or `speak`), `content`, `volume?`, `voice?`, `rate?`, `restore?`, `restore_device?` | Switch output, play or speak, then switch back (see below) |
| `hog_device` | `device_name`, `release?` | Take or release exclusive access to a device. Daemon only |
| `set_device_volume` | `device_name`, `level` | Set the volume of a specific device. Daemon only |

Notes on behaviour:

- **Switching devices** needs either the daemon or SwitchAudioSource. With neither, `set_output_device` and `set_input_device` return an error; there is no AppleScript fallback because AppleScript cannot select an audio device.
- **`route_and_play`** records the current default output first and restores it in a `finally` block, so the output is switched back even if playback fails. `restore_device` names a different device to switch to afterwards; `restore: false` leaves the output where it is. Volume is not restored. The sequence is not atomic: another program can change the output while it runs.
- **`play_audio`** accepts only an existing regular file with one of these extensions: `.wav .mp3 .aac .m4a .aiff .aif .caf .flac`. Within that limit an agent can play any audio file your user account can read.
- **`hog_device`** makes the *daemon* the exclusive owner of the device. Nothing else, including this server's own `say` and `afplay`, can use the device until it is released or the daemon exits. It is of limited practical use and is the least tested feature.
- **Device names** given to the daemon match an exact name first (case-insensitive), otherwise a substring that identifies exactly one device. Ambiguous or empty names are errors. Two devices with identical names cannot be told apart.

## Zones

A zone is a named preset: an output device, an input device and a volume.

```text
configure_zone({ zone_id: "living-room", name: "Living Room", output_device: "Living Room Speaker", volume: 60 })
configure_zone({ zone_id: "office", name: "Office", output_device: "Office TV", volume: 40 })

activate_zone({ zone_id: "office" })

route_and_play({
  device_name: "Living Room Speaker",
  action: "speak",
  content: "Dinner is ready."
})
```

Zones live in memory unless `MAC_AUDIO_ROUTER_ZONES` names a JSON file. A zones file that fails validation is reported on stderr and is not overwritten.

## Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `AUDIOD_SOCK` | `~/Library/Application Support/mac-audio-router-mcp/audiod.sock` | Socket path, read by both the server and `audiod` |
| `AUDIOD_BIN` | `native/audiod` inside this package | Daemon binary the server may start |
| `AUDIOD_AUTOSTART` | on | Set to `0` to connect to an already-running daemon only |
| `SWITCHAUDIOSOURCE_PATH` | `SwitchAudioSource` found on `PATH` | SwitchAudioSource binary for the fallback path |
| `MAC_AUDIO_ROUTER_ZONES` | unset | JSON file in which zones are saved |

## The native daemon

```shell
npm run build:native
./native/audiod            # or: ./native/audiod -v /path/to/audiod.sock
```

At start-up the server pings the socket. If nothing answers and `native/audiod` has been built, it starts the daemon as a detached process and waits up to two seconds for it to respond. **The daemon keeps running after the MCP server exits.** Stop it with `pkill -x audiod`. If the daemon cannot be reached, the server logs that once to stderr and uses system commands for the rest of the session.

### Protocol

One flat JSON object per line in each direction. Nested values are rejected.

```shell
SOCK="$HOME/Library/Application Support/mac-audio-router-mcp/audiod.sock"
echo '{"cmd":"list_devices"}' | nc -U "$SOCK"
echo '{"cmd":"status"}' | nc -U "$SOCK"
echo '{"cmd":"set_output","name":"Living Room Speaker"}' | nc -U "$SOCK"
echo '{"cmd":"set_volume","level":40,"device":"Office TV"}' | nc -U "$SOCK"
echo '{"cmd":"mute","muted":true}' | nc -U "$SOCK"
echo '{"cmd":"hog","device":"Office TV","release":true}' | nc -U "$SOCK"
```

Commands: `ping`, `status`, `list_devices`, `get_volume`, `set_output`, `set_input`, `set_volume`, `mute`, `hog`. Replies carry `"ok": true` or `"ok": false` with an `"error"` string, plus `_us`, the microseconds the daemon spent on the request. Request lines are limited to 8192 bytes; a longer line gets an error reply and the connection stays usable. Idle connections are closed after 60 seconds.

### Security model

`audiod` can change system audio settings, so access is limited to the user who started it:

- The socket is created with mode 0600. The default location is a directory the daemon creates with mode 0700 and refuses to use if it is owned by someone else or writable by others.
- Each connection's peer uid is checked with `getpeereid()`; other users are disconnected.
- A lock file next to the socket stops two daemons serving the same path. At start-up the daemon removes only a stale socket that it owns, and refuses to start if the path is anything other than a socket.
- If you pass your own socket path, put it in a directory only you can write to. The directory checks above apply to the default path only.

Any process running as you can connect, as with any per-user socket. Device names come from hardware and paired peers, so all output is JSON-escaped and invalid UTF-8 is replaced.

In the TypeScript layer no value is ever interpolated into AppleScript or a shell command. Subprocesses are started with argument arrays; text for `say` follows a `--`; `afplay` (which does not accept `--`) is always given an absolute path.

## Measurements

Read-only operations only, measured with `npm run bench` (`scripts/benchmark.mjs`). Each row is 50 sequential calls from Node (10 for `system_profiler`), timed around a full request: connect, write, read the reply for the daemon; spawn to exit for the commands.

Mac mini (Mac16,11, Apple Silicon), macOS 26.3, Node 22.22.0, one audio device present:

| Operation | Path | min (ms) | median (ms) | p95 (ms) |
|---|---|---:|---:|---:|
| Ping | `audiod` | 0.040 | 0.049 | 0.307 |
| Read output volume | `audiod` | 0.312 | 0.478 | 0.658 |
| List devices | `audiod` | 0.349 | 0.365 | 0.393 |
| Read output volume | `osascript` | 88.590 | 99.657 | 102.745 |
| List devices | `system_profiler SPAudioDataType -json` | 64.804 | 81.962 | 148.391 |

This is one run on one machine with a single device; enumeration time grows with the number of devices. Switching devices and setting volume were **not** measured, because the benchmark must not change audio state, and SwitchAudioSource was not installed. Run the script yourself for numbers that mean something on your hardware.

## Architecture

```text
MCP client (agent)
      |  MCP over stdio
TypeScript server      src/server.ts    tool definitions
                       src/audio.ts     daemon first, system commands as fallback
                       src/route.ts     route_and_play with restore
                       src/zones.ts     zone store
                       src/exec.ts      the one place subprocesses are started
      |  Unix socket, one JSON object per line
audiod (C)             native/audiod.c             socket server, access checks
                       native/dispatch.c           request validation and dispatch
                       native/json.c, linebuf.c    JSON and line framing
                       native/coreaudio_backend.c  CoreAudio HAL calls
```

The daemon does not subscribe to CoreAudio change notifications; every request reads the current state.

## Development

```shell
npm run typecheck      # tsc over src/ and test/
npm run lint           # ESLint (typescript-eslint strict, type-checked), zero warnings allowed
npm test               # vitest; integration tests run only if native/audiod is built
npm run build:native   # C, with -Wall -Wextra -Wpedantic -Wconversion -Werror
npm run test:native    # C unit tests
make -C native test-asan
npm run inspect        # MCP Inspector against the built server
```

No test changes audio state or plays sound. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Troubleshooting

| Problem | What to check |
|---------|---------------|
| Switching devices fails | Build the daemon (`npm run build:native`) or install SwitchAudioSource |
| "requires the native audiod daemon" | `hog_device` and `set_device_volume` have no fallback; build and start `audiod` |
| Volume does not change | Some devices (many HDMI displays) have no software volume control; the daemon reports this as an error |
| A device is missing | It must be visible in System Settings > Sound |
| Daemon will not start | Run `./native/audiod -v` in a terminal and read the message; a second instance on the same socket exits immediately |

## License

[MIT](LICENSE)
