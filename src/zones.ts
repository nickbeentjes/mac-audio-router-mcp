/**
 * Audio zones: named presets of output device, input device and volume.
 *
 * Zones live in memory and, when a file path is configured (environment
 * variable MAC_AUDIO_ROUTER_ZONES), are also saved to that file as JSON.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { errorMessage, logToStderr, type Logger } from "./text.js";

export const zoneSchema = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(128),
  description: z.string().max(512),
  outputDevice: z.string().min(1).max(256).nullable(),
  inputDevice: z.string().min(1).max(256).nullable(),
  volume: z.number().min(0).max(100),
  muted: z.boolean(),
});

export type AudioZone = z.infer<typeof zoneSchema>;

const zonesFileSchema = z
  .array(zoneSchema)
  .max(256)
  .refine((zones) => new Set(zones.map((zone) => zone.id)).size === zones.length, {
    error: "zone ids must be unique",
  });

export const DEFAULT_ZONES: readonly AudioZone[] = [
  {
    id: "main",
    name: "Main",
    description: "Primary output zone (default system output)",
    outputDevice: null,
    inputDevice: null,
    volume: 50,
    muted: false,
  },
];

export interface ZoneStoreOptions {
  /** JSON file to load from and save to. Without it zones are kept in memory only. */
  file?: string | undefined;
  log?: Logger;
}

/** Result of saving after a change. `error` is set only when a save was attempted and failed. */
export interface SaveResult {
  saved: boolean;
  error?: string;
}

export class ZoneStore {
  private zones: AudioZone[] = DEFAULT_ZONES.map((zone) => ({ ...zone }));
  private readonly file: string | undefined;
  private readonly log: Logger;
  /** Set when the file exists but could not be used; it is then never overwritten. */
  private fileUnusable = false;

  constructor(options: ZoneStoreOptions = {}) {
    this.file = options.file === "" ? undefined : options.file;
    this.log = options.log ?? logToStderr;
  }

  /**
   * Load zones from the configured file. A missing file is normal (first run).
   * A file that cannot be read or fails validation is reported, the defaults
   * are kept, and saving is disabled so the file is not overwritten.
   */
  load(): void {
    if (this.file === undefined) return;

    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      this.rejectFile(`cannot read: ${errorMessage(err)}`);
      return;
    }

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (err) {
      this.rejectFile(`not valid JSON: ${errorMessage(err)}`);
      return;
    }

    const parsed = zonesFileSchema.safeParse(data);
    if (!parsed.success) {
      this.rejectFile(`invalid zone data: ${z.prettifyError(parsed.error)}`);
      return;
    }
    this.zones = parsed.data;
  }

  /** A copy of all zones; changing it does not change the store. */
  list(): AudioZone[] {
    return this.zones.map((zone) => ({ ...zone }));
  }

  get(id: string): AudioZone | undefined {
    const zone = this.zones.find((candidate) => candidate.id === id);
    return zone ? { ...zone } : undefined;
  }

  /** Add a zone, or replace the zone with the same id, then save. */
  upsert(zone: AudioZone): SaveResult {
    const valid = zoneSchema.parse(zone);
    const index = this.zones.findIndex((candidate) => candidate.id === valid.id);
    if (index >= 0) {
      this.zones[index] = valid;
    } else {
      this.zones.push(valid);
    }
    return this.save();
  }

  private save(): SaveResult {
    if (this.file === undefined) return { saved: false };
    if (this.fileUnusable) {
      return {
        saved: false,
        error: `zones file ${this.file} could not be loaded, so it is not being overwritten`,
      };
    }
    try {
      // Write to a temporary file first so a crash cannot leave a half-written file.
      const temporary = `${this.file}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(this.zones, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.file);
      return { saved: true };
    } catch (err) {
      const error = `cannot save zones to ${this.file}: ${errorMessage(err)}`;
      this.log(`zones: ${error}`);
      return { saved: false, error };
    }
  }

  private rejectFile(reason: string): void {
    this.fileUnusable = true;
    this.log(
      `zones: ignoring ${String(this.file)} (${reason}). Using default zones; ` +
        "changes will not be saved until the file is fixed or removed.",
    );
  }
}
