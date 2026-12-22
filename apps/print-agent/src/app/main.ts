// The print app (FR-258, ADR-051).
//
//   (no argument)   install on Windows when needed, start, and open the screen
//   --background    start with the computer, without opening the screen
//   uninstall       stop and remove the app (Windows)

import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { createLogger } from "../logger";
import { FilePrintedRecord } from "../printed-file";
import { systemPrinters } from "../printers";
import { API_URL, APP_ID, APP_VERSION, DASHBOARD_URL, PORTS } from "./constants";
import { createLocalHandler } from "./local-server";
import { fileSink } from "./log-file";
import { Pairing } from "./pairing";
import { httpApiFor, PrintLoop } from "./print-loop";
import { defaultDataDir, SettingsFile } from "./settings-file";

function openBrowser(url: string): void {
  const command =
    process.platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler", url]
      : [process.platform === "darwin" ? "open" : "xdg-open", url];
  Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
}

/** The port of a copy that already runs, or null. */
async function runningPort(): Promise<number | null> {
  const found = await Promise.all(
    PORTS.map(async (port) => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
        return ((await res.json()) as { app?: string }).app === APP_ID ? port : null;
      } catch {
        return null;
      }
    }),
  );
  return found.find((p) => p !== null) ?? null;
}

async function stopRunning(token: string): Promise<void> {
  const port = await runningPort();
  if (port === null) return;
  await fetch(`http://127.0.0.1:${port}/quit`, { method: "POST", headers: { "x-local-token": token } }).catch(() => {});
  for (let i = 0; i < 40 && (await runningPort()) !== null; i++) await Bun.sleep(250);
}

export async function runApp(args: readonly string[]): Promise<void> {
  const dataDir = defaultDataDir();
  mkdirSync(dataDir, { recursive: true });
  const log = createLogger("info", fileSink(join(dataDir, "print-app.log")));
  const settings = new SettingsFile(join(dataDir, "settings.json"));
  const token = settings.get().localToken;

  // From a checkout, process.execPath is Bun itself: nothing to install.
  if (process.platform === "win32" && process.env.MT_COMPILED === "1") {
    const windows = await import("../windows/install");
    if (args.includes("uninstall")) {
      await stopRunning(token);
      windows.uninstall(dataDir);
      return;
    }
    if (!windows.isInstalledCopy(dataDir)) {
      await stopRunning(token);
      try {
        windows.startDetached(windows.install(dataDir), args.includes("--background") ? ["--background"] : []);
      } catch (error) {
        log.error("install failed", { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      return;
    }
  }

  const screen = (port: number) => openBrowser(`http://127.0.0.1:${port}/?t=${token}`);
  const running = await runningPort();
  if (running !== null) {
    if (!args.includes("--background")) screen(running);
    return;
  }

  const printers = await systemPrinters();
  const loop = new PrintLoop({
    settings,
    printers,
    printed: new FilePrintedRecord(join(dataDir, "printed-jobs.json")),
    log,
    apiFor: httpApiFor(API_URL),
  });
  const pairing = new Pairing({ dashboardUrl: DASHBOARD_URL, apiUrl: API_URL, device: hostname() || "Computador" });
  const quit = () => {
    loop.stop();
    log.info("print app stopped");
    // Leaves time for the answer to /quit.
    setTimeout(() => process.exit(0), 200);
  };

  let port: number | null = null;
  for (const candidate of PORTS) {
    try {
      const fetchHandler = createLocalHandler({ port: candidate, settings, pairing, printers, loop, log, quit });
      Bun.serve({ hostname: "127.0.0.1", port: candidate, fetch: fetchHandler });
      port = candidate;
      break;
    } catch {
      // Another program has this port: try the next.
    }
  }
  if (port === null) {
    log.error("no free local port", { ports: PORTS.join(",") });
    process.exit(1);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, quit);
  log.info("print app started", { version: APP_VERSION, port, api_url: API_URL });
  if (!args.includes("--background")) screen(port);
  await loop.run();
}
