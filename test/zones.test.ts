import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/text.js";
import { DEFAULT_ZONES, ZoneStore, type AudioZone } from "../src/zones.js";

const office: AudioZone = {
  id: "office",
  name: "Office",
  description: "Desk setup",
  outputDevice: "Office TV",
  inputDevice: null,
  volume: 30,
  muted: false,
};

let dir: string;
let file: string;
let log: ReturnType<typeof vi.fn<Logger>>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zones-test-"));
  file = join(dir, "zones.json");
  log = vi.fn<Logger>();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A store that has loaded `content` from the zones file. */
function storeLoadedFrom(content: string): ZoneStore {
  writeFileSync(file, content);
  const store = new ZoneStore({ file, log });
  store.load();
  return store;
}

describe("ZoneStore without a file", () => {
  it("starts with the default zones", () => {
    const store = new ZoneStore({ log });
    store.load();
    expect(store.list()).toEqual(DEFAULT_ZONES);
  });

  it("keeps changes in memory and reports that nothing was saved", () => {
    const store = new ZoneStore({ log });
    expect(store.upsert(office)).toEqual({ saved: false });
    expect(store.get("office")).toEqual(office);
    expect(log).not.toHaveBeenCalled();
  });

  it("treats an empty file path as no file", () => {
    const store = new ZoneStore({ file: "", log });
    store.load();
    expect(store.upsert(office)).toEqual({ saved: false });
  });
});

describe("ZoneStore.load", () => {
  it("keeps the defaults, silently, when the file does not exist yet", () => {
    const store = new ZoneStore({ file, log });
    store.load();
    expect(store.list()).toEqual(DEFAULT_ZONES);
    expect(log).not.toHaveBeenCalled();
  });

  it("loads zones from a valid file", () => {
    const store = storeLoadedFrom(JSON.stringify([office]));
    expect(store.list()).toEqual([office]);
    expect(log).not.toHaveBeenCalled();
  });

  it("reports invalid JSON, keeps the defaults and never overwrites the file", () => {
    const store = storeLoadedFrom("{ not json");

    expect(store.list()).toEqual(DEFAULT_ZONES);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("not valid JSON"));

    const result = store.upsert(office);
    expect(result.saved).toBe(false);
    expect(result.error).toContain("not being overwritten");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(store.get("office")).toEqual(office); // the change still applies in memory
  });

  it.each([
    ["a value of the wrong type", [{ ...office, volume: "loud" }]],
    ["a volume out of range", [{ ...office, volume: 101 }]],
    ["duplicate ids", [office, office]],
    ["an unknown key", [{ ...office, extra: true }]],
    ["something other than a list", { zones: [office] }],
  ])("reports %s and keeps the defaults", (_case, data) => {
    const store = storeLoadedFrom(JSON.stringify(data));
    expect(store.list()).toEqual(DEFAULT_ZONES);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("invalid zone data"));
  });
});

describe("ZoneStore.upsert", () => {
  it("adds a zone and saves JSON that a new store can load", () => {
    const store = new ZoneStore({ file, log });
    store.load();

    expect(store.upsert(office)).toEqual({ saved: true });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([...DEFAULT_ZONES, office]);
    expect(existsSync(`${file}.tmp`)).toBe(false);

    const reloaded = new ZoneStore({ file, log });
    reloaded.load();
    expect(reloaded.list()).toEqual([...DEFAULT_ZONES, office]);
    expect(log).not.toHaveBeenCalled();
  });

  it("replaces the zone that has the same id", () => {
    const store = storeLoadedFrom(JSON.stringify([office]));
    const quieter = { ...office, volume: 10 };

    expect(store.upsert(quieter)).toEqual({ saved: true });
    expect(store.list()).toEqual([quieter]);
  });

  it("rejects a zone that does not match the schema", () => {
    const store = new ZoneStore({ log });
    expect(() => store.upsert({ ...office, id: "" })).toThrow();
    expect(store.list()).toEqual(DEFAULT_ZONES);
  });

  it("reports a failed write and keeps the zone in memory", () => {
    const store = new ZoneStore({ file: join(dir, "missing-directory", "zones.json"), log });
    store.load();

    const result = store.upsert(office);

    expect(result.saved).toBe(false);
    expect(result.error).toContain("cannot save zones");
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("cannot save zones"));
    expect(store.get("office")).toEqual(office);
  });
});

describe("ZoneStore copies", () => {
  it("list() and get() return copies, so callers cannot change the store", () => {
    const store = storeLoadedFrom(JSON.stringify([office]));

    const listed = store.list();
    listed.pop();
    const fetched = store.get("office");
    if (fetched) fetched.volume = 99;

    expect(store.list()).toEqual([office]);
    expect(store.get("office")).toEqual(office);
  });

  it("get() returns undefined for an unknown id", () => {
    expect(new ZoneStore({ log }).get("nowhere")).toBeUndefined();
  });
});
