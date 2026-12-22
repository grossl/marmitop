// One JSON line per event on stdout, like the worker (11.operations.md). Fields
// never carry the API key or the ticket text (NFR-064).

import type { Logger } from "./ports";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

/** `sink` takes each line; by default stdout, or stderr for warnings and errors. */
export function createLogger(level: string = "info", sink?: (line: string) => void): Logger {
  const min = LEVELS[(level in LEVELS ? level : "info") as Level];
  const emit = (lvl: Level, message: string, fields: Record<string, unknown> = {}) => {
    if (LEVELS[lvl] < min) return;
    const line = JSON.stringify({
      t: new Date().toISOString(),
      level: lvl,
      service: "print-agent",
      msg: message,
      ...fields,
    });
    if (sink) sink(line);
    else if (lvl === "error" || lvl === "warn") console.error(line);
    else console.log(line);
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}
