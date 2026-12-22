// The app has no console window, so its log goes to a file. At 1 MB the file becomes `.old`.

import { appendFileSync, renameSync, statSync } from "node:fs";

const MAX_BYTES = 1_000_000;

export function fileSink(path: string): (line: string) => void {
  return (line) => {
    try {
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(path, `${path}.old`);
      appendFileSync(path, `${line}\n`);
    } catch {
      // A full disk must not stop printing.
    }
    console.log(line);
  };
}
