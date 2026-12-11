/**
 * The only module that starts other processes.
 *
 * Commands are always run as an executable plus an argument array (never
 * through a shell), so no argument can be reinterpreted as shell syntax.
 * Tests replace this seam instead of touching the real system.
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Kill the command if it runs longer than this. Omit for no limit (e.g. playback). */
  timeoutMs?: number;
}

export type RunFn = (file: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const execFileAsync = promisify(execFile);

/** Run a command to completion and collect its output. Rejects on a non-zero exit. */
export const run: RunFn = async (file, args, options = {}) => {
  const { stdout, stderr } = await execFileAsync(file, [...args], {
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: options.timeoutMs ?? 0, // 0 means no limit
  });
  return { stdout, stderr };
};

export type SpawnDetachedFn = (
  file: string,
  args: readonly string[],
  onError: (err: Error) => void,
) => void;

/**
 * Start a long-running background process that outlives this one.
 *
 * No timeout is applied: the process is expected to keep running. A failure to
 * start (for example a missing binary) is reported through `onError`.
 */
export const spawnDetached: SpawnDetachedFn = (file, args, onError) => {
  const child = spawn(file, [...args], { detached: true, stdio: "ignore" });
  child.on("error", onError);
  child.unref();
};

/** True if `err` says the executable itself could not be found. */
export function isCommandNotFound(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}
