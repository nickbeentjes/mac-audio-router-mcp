import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { isCommandNotFound, spawnDetached } from "../src/exec.js";

// Replaces the module for this file only, so no real process is ever started.
vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));

describe("spawnDetached", () => {
  function fakeChild() {
    return Object.assign(new EventEmitter(), { unref: vi.fn() });
  }

  it("starts the process detached, with no timeout, and reports a start failure", () => {
    const child = fakeChild();
    // The fake has only the two members spawnDetached uses: on() and unref().
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
    const onError = vi.fn<(err: Error) => void>();

    spawnDetached("/opt/audio/audiod", ["/tmp/audiod.sock"], onError);

    // Exact options: a `timeout` here would kill the long-running daemon.
    expect(spawn).toHaveBeenCalledExactlyOnceWith("/opt/audio/audiod", ["/tmp/audiod.sock"], {
      detached: true,
      stdio: "ignore",
    });
    expect(child.unref).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();

    const failure = new Error("spawn ENOENT");
    child.emit("error", failure);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  });
});

describe("isCommandNotFound", () => {
  it("is true for an Error with code ENOENT", () => {
    expect(isCommandNotFound(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))).toBe(true);
  });

  it("is false for other errors and for values that are not errors", () => {
    expect(isCommandNotFound(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
    expect(isCommandNotFound(new Error("exit 1"))).toBe(false);
    expect(isCommandNotFound({ code: "ENOENT" })).toBe(false);
    expect(isCommandNotFound(undefined)).toBe(false);
  });
});
