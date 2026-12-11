#!/usr/bin/env node
/**
 * Latency benchmark: audiod round-trips next to the equivalent system commands.
 *
 * Read-only: it sends only `ping`, `get_volume` and `list_devices` to the
 * daemon and runs only commands that query state. Nothing here changes
 * routing, volume or mute, or plays sound.
 *
 * Usage: node scripts/benchmark.mjs [--n <iterations>] [--socket <path>]
 *
 * Without --socket it starts native/audiod on a temporary socket and stops it
 * again afterwards. Prints a Markdown table to stdout.
 */
import { execFile, spawn } from "node:child_process";
import { constants, accessSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const HELP = `Usage: node scripts/benchmark.mjs [options]

  --n <int>        iterations per operation (default 50)
  --socket <path>  use an already-running audiod instead of starting one
  --help           show this help
`;

const DAEMON_BINARY = fileURLToPath(new URL("../native/audiod", import.meta.url));
/** system_profiler takes long enough that a few runs are plenty. */
const SLOW_COMMAND_MAX_RUNS = 10;

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Statistics (all on an ascending-sorted, non-empty array of milliseconds)
// ---------------------------------------------------------------------------

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank percentile: the smallest sample with at least p% at or below it. */
function percentile(sorted, p) {
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
}

/** Run `fn` n times, one after another, and return the sorted durations in ms. */
async function measure(n, fn) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return samples.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

/** One fresh connection, one request line, one reply line. */
function request(socketPath, cmd, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = "";

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no reply to '${cmd}' within ${timeoutMs} ms`));
    }, timeoutMs);
    const fail = (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ cmd })}\n`));
    socket.on("data", (chunk) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end === -1) return;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(JSON.parse(received.slice(0, end)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", fail);
    socket.on("end", () => fail(new Error(`connection closed before the reply to '${cmd}'`)));
  });
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Start audiod on a temporary socket; resolves once it answers ping. */
async function startDaemon() {
  const dir = mkdtempSync(join("/tmp", "mar-bench-"));
  const socketPath = join(dir, "audiod.sock");
  const child = spawn(DAEMON_BINARY, [socketPath], { stdio: "ignore" });

  const stop = async () => {
    if (!exited(child)) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      await gone;
      clearTimeout(killTimer);
    }
    rmSync(dir, { recursive: true, force: true });
  };

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !exited(child)) {
    try {
      if ((await request(socketPath, "ping", 500)).ok === true) return { socketPath, stop };
    } catch {
      // Not listening yet.
    }
    await sleep(25);
  }
  await stop();
  throw new Error("audiod did not answer ping within 3 s");
}

async function benchmarkDaemon(socketPath, n, rows, notes) {
  const commands = [
    ["Ping", "ping"],
    ["Read output volume", "get_volume"],
    ["List devices", "list_devices"],
  ];
  for (const [operation, cmd] of commands) {
    const probe = await request(socketPath, cmd);
    if (probe.ok !== true) {
      // The reason may name a device, so it is deliberately not printed.
      notes.push(`\`${cmd}\` replied \`ok:false\` on this machine; the timing is still a full round-trip.`);
    }
    const samples = await measure(n, () => request(socketPath, cmd));
    rows.push({ operation, path: `audiod \`${cmd}\``, samples });
  }
}

// ---------------------------------------------------------------------------
// System commands
// ---------------------------------------------------------------------------

/** Absolute path of an executable called `name` on PATH, or null. */
function findOnPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

async function run(file, args) {
  const { stdout } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
  return stdout.trim();
}

async function benchmarkCommands(n, rows, notes) {
  const commands = [
    {
      operation: "Read output volume",
      path: "`osascript`",
      file: "/usr/bin/osascript",
      args: ["-e", "output volume of (get volume settings)"],
      runs: n,
    },
    {
      operation: "List devices",
      path: "`system_profiler SPAudioDataType -json`",
      file: "/usr/sbin/system_profiler",
      args: ["SPAudioDataType", "-json"],
      runs: Math.min(n, SLOW_COMMAND_MAX_RUNS),
    },
    {
      operation: "List devices",
      path: "`SwitchAudioSource -a -f json`",
      file: findOnPath("SwitchAudioSource"),
      args: ["-a", "-f", "json"],
      runs: n,
    },
  ];
  for (const { operation, path, file, args, runs } of commands) {
    if (file === null || !existsSync(file)) {
      notes.push(`${path} skipped: command not found.`);
      continue;
    }
    try {
      rows.push({ operation, path, samples: await measure(runs, () => run(file, args)) });
    } catch {
      notes.push(`${path} skipped: the command failed.`);
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/** Machine model and OS version only; never the host or user name. */
async function environmentLine() {
  const orUnknown = (promise) => promise.catch(() => "unknown");
  const model = await run("/usr/sbin/sysctl", ["-n", "hw.model"]).catch(
    () => os.cpus()[0]?.model ?? "unknown",
  );
  const macos = await orUnknown(run("/usr/bin/sw_vers", ["-productVersion"]));
  return `${model}, macOS ${macos}, Node ${process.version}, ${process.arch}`;
}

function printReport(environment, rows, notes) {
  const ms = (value) => value.toFixed(3);

  console.log("## audiod benchmark\n");
  console.log(`Environment: ${environment}\n`);
  console.log("| Operation | Path | n | min (ms) | median (ms) | p95 (ms) |");
  console.log("| --- | --- | ---: | ---: | ---: | ---: |");
  for (const { operation, path, samples } of rows) {
    const cells = [operation, path, samples.length, ms(samples[0]), ms(median(samples)), ms(percentile(samples, 95))];
    console.log(`| ${cells.join(" | ")} |`);
  }
  if (notes.length > 0) {
    console.log("");
    for (const note of notes) console.log(`- ${note}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { values } = parseArgs({
    options: {
      n: { type: "string", default: "50" },
      socket: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (!/^[1-9]\d*$/.test(values.n)) {
    throw new Error(`--n must be a positive integer, got '${values.n}'`);
  }
  const n = Number(values.n);

  const rows = [];
  const notes = [];

  if (values.socket !== undefined) {
    await benchmarkDaemon(values.socket, n, rows, notes);
  } else if (!existsSync(DAEMON_BINARY)) {
    notes.push("audiod rows skipped: native/audiod is not built (build it with: npm run build:native).");
  } else {
    const daemon = await startDaemon();
    try {
      await benchmarkDaemon(daemon.socketPath, n, rows, notes);
    } finally {
      await daemon.stop();
    }
  }
  await benchmarkCommands(n, rows, notes);

  printReport(await environmentLine(), rows, notes);
}

main().catch((error) => {
  console.error(`benchmark: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
