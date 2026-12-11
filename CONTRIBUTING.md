# Contributing

Contributions are welcome. This document describes how the project is built and
checked today.

## Getting started

Requires macOS with the Xcode command line tools (`xcode-select --install`) and
Node.js (see `engines` in `package.json`).

```shell
git clone https://github.com/nickbeentjes/mac-audio-router-mcp.git
cd mac-audio-router-mcp
npm install            # also compiles TypeScript into build/ (the `prepare` script)
npm run build:native   # compiles native/audiod
```

## Checks to run before opening a pull request

```shell
npm run typecheck      # tsc over src/ and test/
npm run lint           # ESLint, zero warnings allowed
npm test               # vitest: unit tests, plus daemon integration tests if native/audiod is built
npm run build:native   # C daemon, compiled with -Wall -Wextra -Wpedantic -Werror
npm run test:native    # C unit tests (JSON, framing, dispatcher against a mock backend)
make -C native test-asan   # the same C tests under AddressSanitizer + UBSan
```

## What the tests do and do not cover

- **TypeScript unit tests** mock every system command and the daemon. They
  check the exact argument lists passed to `osascript`, `say`, `afplay` and
  `SwitchAudioSource`, including hostile device names, text and file paths.
- **C unit tests** exercise JSON escaping, the request parser, line framing,
  device-name matching and the request dispatcher against a mock backend,
  including malformed and randomised input.
- **Integration tests** start the real `audiod` on a temporary socket and send
  read-only requests only (`ping`, `status`, `list_devices`, `get_volume`,
  malformed input). They are skipped when `native/audiod` has not been built.
- **Nothing automated changes audio state.** No test switches devices, sets
  volume, mutes, takes exclusive access or plays sound, so those code paths
  against real hardware are only ever checked by hand. Please keep it that
  way: a test must not alter the audio configuration of the machine it runs on.
  If you change one of those paths, say in the pull request what you tested
  manually and on what hardware.

## Code style

- TypeScript in strict mode; `async`/`await` over callbacks.
- Log to stderr only. stdout carries the MCP JSON-RPC stream.
- Never build a script or command line by string interpolation. Subprocesses go
  through `src/exec.ts` with an argument array; values for AppleScript are
  passed as `argv`.
- C: C11, no dependencies beyond CoreAudio/CoreFoundation, must compile with
  the warning flags in `native/Makefile`. Anything that can be tested without
  CoreAudio belongs in `json.c`, `linebuf.c` or `dispatch.c`, not in
  `coreaudio_backend.c`.

## Adding a tool

1. Put system access in `src/audio.ts` (or a new module) behind `src/exec.ts`
   or the daemon client.
2. Register the tool in `src/server.ts` with a description that says what it
   really does, including limits.
3. Add unit tests, including input an agent could get wrong or abuse.
4. Add the tool to the table in `README.md`.

## Reporting issues

Open an issue with your macOS version, Node.js version, steps to reproduce,
expected and actual behaviour, and the output of `get_audio_status` if relevant.
Please do not include device names or paths you consider private.
