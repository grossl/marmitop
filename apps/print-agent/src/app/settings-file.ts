// What the app remembers between starts, as one JSON file in the user's own folder (ADR-051).
// It holds the print key, so only the user may read it. A missing or broken file starts empty.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBase62 } from "@mt/core";

export interface AppSettings {
  /** Protects the local screen. Made once. */
  readonly localToken: string;
  readonly apiKey: string | null;
  readonly restaurantName: string | null;
  readonly printer: string | null;
  /** 48 for 80 mm paper, 32 for 58 mm. */
  readonly columns: number;
}

export function defaultDataDir(env: Record<string, string | undefined> = process.env): string {
  if (env.MT_PRINT_HOME) return env.MT_PRINT_HOME;
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "Marmitop", "Impressora");
  return join(homedir(), ".marmitop", "print-app");
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export class SettingsFile {
  private value: AppSettings;

  constructor(private readonly path: string) {
    let raw: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
    } catch {}
    this.value = {
      localToken: text(raw.localToken) ?? randomBase62(43),
      apiKey: text(raw.apiKey),
      restaurantName: text(raw.restaurantName),
      printer: text(raw.printer),
      columns: raw.columns === 32 ? 32 : 48,
    };
    if (raw.localToken !== this.value.localToken) this.save({});
  }

  get(): AppSettings {
    return this.value;
  }

  save(change: Partial<AppSettings>): void {
    this.value = { ...this.value, ...change };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.value), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
