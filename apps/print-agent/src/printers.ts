// The printers of this computer, behind one port (FR-258, NFR-061, ADR-051).

import { CupsPrinter } from "./cups-printer";
import type { TicketPrinter } from "./ports";

export interface PrinterSystem {
  list(): Promise<string[]>;
  open(name: string): TicketPrinter;
}

/** macOS and Linux: CUPS queues (ADR-038). */
export class CupsPrinters implements PrinterSystem {
  async list(): Promise<string[]> {
    const proc = Bun.spawn(["lpstat", "-e"], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  open(name: string): TicketPrinter {
    return new CupsPrinter(name);
  }
}

// Queues that write files or send faxes. They never print a ticket.
const VIRTUAL = /\b(pdf|xps|onenote|fax|anydesk|send to)\b/i;
const RECEIPT =
  /elgin|bematech|epson tm|\btm-|daruma|sweda|tanca|gertec|diebold|control ?id|pos-?\d|\bpos\b|thermal|t[ée]rmica|receipt|58 ?mm|80 ?mm|generic.*text/i;

export function realPrinters(names: readonly string[]): string[] {
  return names.filter((n) => !VIRTUAL.test(n));
}

/** The printer to preselect: a likely receipt printer, or the only printer. */
export function suggestPrinter(names: readonly string[]): string | null {
  const real = realPrinters(names);
  return real.find((n) => RECEIPT.test(n)) ?? (real.length === 1 ? (real[0] ?? null) : null);
}

export async function systemPrinters(): Promise<PrinterSystem> {
  // Loaded only on Windows: the module opens winspool.drv.
  if (process.platform === "win32") return new (await import("./windows/winspool")).WindowsPrinters();
  return new CupsPrinters();
}
