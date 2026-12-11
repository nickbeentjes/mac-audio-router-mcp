import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/version.js";

const readRepoFile = (relativePath: string): string =>
  readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");

describe("VERSION", () => {
  it("matches the version in package.json", () => {
    const manifest: unknown = JSON.parse(readRepoFile("package.json"));
    expect(manifest).toHaveProperty("version", VERSION);
  });

  it("matches AUDIOD_VERSION in native/dispatch.h", () => {
    const match = /^#define\s+AUDIOD_VERSION\s+"([^"]+)"/m.exec(readRepoFile("native/dispatch.h"));
    expect(match?.[1]).toBe(VERSION);
  });
});
