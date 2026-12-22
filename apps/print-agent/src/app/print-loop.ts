// Prints orders while the app is connected and has a printer (FR-254, FR-258). Uses the same
// tick as the agent from a checkout (../agent.ts). A key the server refuses stops the loop
// until the restaurant connects again.

import { type AgentDeps, CLAIM_LIMIT, runOnce } from "../agent";
import { ApiError, HttpPrintJobApi } from "../http-api";
import type { Logger, PrintedRecord, PrintJobApi, TicketPrinter } from "../ports";
import type { PrinterSystem } from "../printers";
import type { SettingsFile } from "./settings-file";

export type Connection = "waiting" | "online" | "offline" | "refused";

export class PrintLoop {
  connection: Connection = "waiting";
  lastPrint: { readonly at: Date; readonly error: string | null } | null = null;
  private stopped = false;
  private readonly state = { claimFailing: false };

  constructor(
    private readonly deps: {
      readonly settings: SettingsFile;
      readonly printers: PrinterSystem;
      readonly printed: PrintedRecord;
      readonly log: Logger;
      readonly apiFor: (key: string) => PrintJobApi;
      readonly pollMs?: number;
    },
  ) {}

  /** A new key: forget what the old one did. */
  reset(): void {
    this.connection = "waiting";
    this.state.claimFailing = false;
  }

  stop(): void {
    this.stopped = true;
  }

  /** The printer, remembering its last result for the screen. */
  private watched(printer: TicketPrinter): TicketPrinter {
    return {
      print: async (bytes) => {
        try {
          await printer.print(bytes);
          this.lastPrint = { at: new Date(), error: null };
        } catch (error) {
          this.lastPrint = { at: new Date(), error: error instanceof Error ? error.message : String(error) };
          throw error;
        }
      },
    };
  }

  private watchedApi(api: PrintJobApi, key: string): PrintJobApi {
    // An answer to an old key says nothing about the new one.
    const set = (c: Connection) => {
      if (this.deps.settings.get().apiKey === key) this.connection = c;
    };
    return {
      claim: async (limit) => {
        try {
          const jobs = await api.claim(limit);
          set("online");
          return jobs;
        } catch (error) {
          set(error instanceof ApiError && (error.status === 401 || error.status === 403) ? "refused" : "offline");
          throw error;
        }
      },
      report: (id, result) => api.report(id, result),
    };
  }

  /** One pass. Returns the number of jobs handled. */
  async tick(): Promise<number> {
    const { apiKey, printer, columns } = this.deps.settings.get();
    if (!apiKey || !printer || this.connection === "refused") return 0;
    const deps: AgentDeps = {
      api: this.watchedApi(this.deps.apiFor(apiKey), apiKey),
      printer: this.watched(this.deps.printers.open(printer)),
      printed: this.deps.printed,
      log: this.deps.log,
      columns,
      state: this.state,
    };
    return runOnce(deps);
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      let handled = 0;
      try {
        handled = await this.tick();
      } catch (error) {
        this.deps.log.error("tick failed", { error: error instanceof Error ? error.message : String(error) });
      }
      if (handled < CLAIM_LIMIT) await Bun.sleep(this.deps.pollMs ?? 3000);
    }
  }
}

export const httpApiFor = (apiUrl: string) => (key: string) => new HttpPrintJobApi(apiUrl, key);
