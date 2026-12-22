// covers FR-255, FR-256, FR-258: the print app's local screen, pairing, settings, printers, and loop
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiError } from "../http-api";
import type { ClaimedJob, Logger, PrintJobApi } from "../ports";
import { type PrinterSystem, realPrinters, suggestPrinter } from "../printers";
import { readPrinterNames, wide } from "../windows/printer-info";
import { createLocalHandler } from "./local-server";
import { Pairing } from "./pairing";
import { PrintLoop } from "./print-loop";
import { SettingsFile } from "./settings-file";

const PORT = 47813;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = `mtk_live_${"k".repeat(32)}`;

class FakePrinters implements PrinterSystem {
  names = ["Microsoft Print to PDF", "ELGIN i8"];
  printed: { name: string; bytes: Uint8Array }[] = [];
  fail: string | null = null;
  async list() {
    return this.names;
  }
  open(name: string) {
    return {
      print: async (bytes: Uint8Array) => {
        if (this.fail) throw new Error(this.fail);
        this.printed.push({ name, bytes });
      },
    };
  }
}

class FakeApi implements PrintJobApi {
  jobs: ClaimedJob[] = [];
  error: Error | null = null;
  claims = 0;
  reports: unknown[] = [];
  async claim() {
    this.claims++;
    if (this.error) throw this.error;
    return this.jobs.splice(0);
  }
  async report(id: string, result: object) {
    this.reports.push({ id, ...result });
  }
}

let dir: string;
let settings: SettingsFile;
let printers: FakePrinters;
let api: FakeApi;
let loop: PrintLoop;
let handler: (req: Request) => Promise<Response>;
let lines: string[];
let pairCalls: { url: string; body: Record<string, string> }[];
let pairStatus: number;
let quits: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "print-app-"));
  settings = new SettingsFile(join(dir, "settings.json"));
  printers = new FakePrinters();
  api = new FakeApi();
  lines = [];
  pairCalls = [];
  pairStatus = 200;
  quits = 0;
  const write = (m: string, f?: object) => void lines.push(`${m} ${JSON.stringify(f ?? {})}`);
  const log: Logger = { info: write, warn: write, error: write };
  loop = new PrintLoop({ settings, printers, printed: { has: () => false, add() {} }, log, apiFor: () => api });
  const pairing = new Pairing({
    dashboardUrl: "https://app.test",
    apiUrl: "https://api.test",
    device: "CAIXA & 1",
    fetchFn: (async (url: string, init: RequestInit) => {
      pairCalls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ api_key: KEY, restaurant_name: "Casa <b>" }, { status: pairStatus });
    }) as unknown as typeof fetch,
  });
  handler = createLocalHandler({ port: PORT, settings, pairing, printers, loop, log, quit: () => quits++ });
});

const cookie = () => `marmitop_print=${settings.get().localToken}`;
const get = (path: string, headers: Record<string, string> = {}) =>
  handler(new Request(`${BASE}${path}`, { headers: { host: `127.0.0.1:${PORT}`, ...headers } }));
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  handler(
    new Request(`${BASE}${path}`, {
      method: "POST",
      body: new URLSearchParams(form),
      headers: { host: `127.0.0.1:${PORT}`, origin: BASE, cookie: cookie(), ...headers },
    }),
  );
const startPairing = async () => new URL((await get("/connect")).headers.get("location") ?? "");

describe("pairing through the browser", () => {
  test("/connect opens the dashboard with a state and a challenge; the callback trades the code", async () => {
    const url = await startPairing();
    expect(url.origin + url.pathname).toBe("https://app.test/connect-printer");
    expect(url.searchParams.get("device")).toBe("CAIXA & 1");
    expect(url.searchParams.get("port")).toBe(String(PORT));

    const res = await get(`/callback?code=abc&state=${url.searchParams.get("state")}`);
    expect(res.headers.get("location")).toBe("/?n=connected");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Lax");
    expect(pairCalls[0]?.url).toBe("https://api.test/v1/print-agent/pair");
    expect(pairCalls[0]?.body.code).toBe("abc");
    const challenge = createHash("sha256")
      .update(pairCalls[0]?.body.code_verifier ?? "")
      .digest("base64url");
    expect(url.searchParams.get("challenge")).toBe(challenge);
    expect(settings.get()).toMatchObject({ apiKey: KEY, restaurantName: "Casa <b>" });
    expect(lines.join()).not.toContain(KEY);
  });

  test("a callback with an unknown or used state changes nothing and gives no cookie", async () => {
    const state = (await startPairing()).searchParams.get("state");
    for (const s of ["x", ""]) {
      const res = await get(`/callback?code=abc&state=${s}`);
      expect(res.headers.get("location")).toBe("/?n=expired");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    await get(`/callback?code=abc&state=${state}`);
    expect((await get(`/callback?code=abc&state=${state}`)).headers.get("location")).toBe("/?n=expired");
    expect(pairCalls).toHaveLength(1);
  });

  test("a refused code keeps the app unpaired", async () => {
    pairStatus = 401;
    const state = (await startPairing()).searchParams.get("state");
    const res = await get(`/callback?code=abc&state=${state}`);
    expect(res.headers.get("location")).toBe("/?n=pair_failed");
    expect(settings.get().apiKey).toBeNull();
  });

  test("an old pairing expires", async () => {
    let now = 0;
    const p = new Pairing({ dashboardUrl: "https://d", apiUrl: "https://a", device: "x", now: () => now });
    const state = new URL(p.start(PORT)).searchParams.get("state") ?? "";
    now = 10 * 60_000;
    expect(await p.finish(state, "abc")).toBeNull();
  });
});

describe("the local screen", () => {
  beforeEach(() => settings.save({ apiKey: KEY, restaurantName: "Casa <b>" }));

  test("another Host is refused (DNS rebinding)", async () => {
    expect((await get("/", { host: "evil.test" })).status).toBe(403);
    expect((await get("/health", { host: "localhost:47813" })).status).toBe(403);
  });

  test("without the cookie a paired app shows no data and starts no pairing", async () => {
    for (const path of ["/", "/connect", "/?t=wrong"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("Já está conectado");
      expect(body).not.toContain("ELGIN");
    }
  });

  test("the token opens the screen; text is escaped, virtual printers are hidden, the receipt printer is picked", async () => {
    const res = await get(`/?t=${settings.get().localToken}`);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).toContain(settings.get().localToken);
    const page = await get("/", { cookie: cookie() });
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    // `no-referrer` would make the browser send `Origin: null` on the forms, which a POST refuses.
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const body = await page.text();
    expect(body).toContain("Casa &#60;b&#62;");
    expect(body).toContain(`<option value="ELGIN i8" selected>`);
    expect(body).not.toContain("Print to PDF");
    expect(body).not.toContain(KEY);
  });

  test("a POST needs the cookie and this Origin", async () => {
    const form = { printer: "ELGIN i8", columns: "48" };
    expect((await post("/printer", form, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post("/printer", form, { cookie: "" })).status).toBe(403);
    expect((await post("/disconnect", {}, { origin: "null" })).status).toBe(403);
    expect(settings.get().printer).toBeNull();
    expect(settings.get().apiKey).toBe(KEY);
  });

  test("save and test prints a ticket; a failure is shown; an unknown printer is refused", async () => {
    const form = { printer: "ELGIN i8", columns: "32", test: "1" };
    expect((await post("/printer", form)).headers.get("location")).toBe("/?n=tested");
    expect(settings.get()).toMatchObject({ printer: "ELGIN i8", columns: 32 });
    expect(printers.printed).toHaveLength(1);
    expect(Buffer.from(printers.printed[0]?.bytes ?? []).toString("latin1")).toContain("TESTE");
    printers.fail = "no paper";
    expect((await post("/printer", form)).headers.get("location")).toBe("/?n=test_failed");
    const missing = await post("/printer", { printer: "nope", columns: "48" });
    expect(missing.headers.get("location")).toBe("/?n=printer_missing");
  });

  test("disconnect forgets the key; /quit needs the token header", async () => {
    expect((await post("/quit", {}, { "x-local-token": "bad" })).status).toBe(403);
    expect(quits).toBe(0);
    expect((await post("/quit", {}, { "x-local-token": settings.get().localToken })).status).toBe(204);
    expect(quits).toBe(1);
    await post("/disconnect", {});
    expect(settings.get().apiKey).toBeNull();
  });
});

describe("the print loop", () => {
  test("claims nothing before the app has a key and a printer", async () => {
    await loop.tick();
    settings.save({ apiKey: KEY });
    await loop.tick();
    expect(api.claims).toBe(0);
    settings.save({ printer: "ELGIN i8" });
    await loop.tick();
    expect(api.claims).toBe(1);
    expect(loop.connection).toBe("online");
  });

  test("a network error retries; a refused key stops the loop until a new pairing", async () => {
    settings.save({ apiKey: KEY, printer: "ELGIN i8" });
    api.error = new Error("offline");
    await loop.tick();
    expect(loop.connection).toBe("offline");
    api.error = new ApiError(401, "no");
    await loop.tick();
    await loop.tick();
    expect(loop.connection).toBe("refused");
    expect(api.claims).toBe(2);
    expect(await (await get("/", { cookie: cookie() })).text()).toContain("O acesso deste computador foi removido");
    loop.reset();
    api.error = null;
    await loop.tick();
    expect(loop.connection).toBe("online");
  });
});

describe("settings and printer names", () => {
  test("the settings survive a restart, only the user can read them, and a broken file starts empty", () => {
    settings.save({ apiKey: KEY, printer: "X" });
    const path = join(dir, "settings.json");
    expect(new SettingsFile(path).get()).toEqual(settings.get());
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, "{broken");
    expect(new SettingsFile(path).get().apiKey).toBeNull();
    expect(JSON.parse(readFileSync(path, "utf8")).localToken).toHaveLength(43);
  });

  test("the suggestion is a receipt printer, or the only real one", () => {
    expect(suggestPrinter(["HP LaserJet", "Bematech MP-4200 TH"])).toBe("Bematech MP-4200 TH");
    expect(suggestPrinter(["HP LaserJet", "Fax"])).toBe("HP LaserJet");
    expect(suggestPrinter(["HP LaserJet", "Canon G3110"])).toBeNull();
    expect(realPrinters(["Microsoft XPS Document Writer", "OneNote (Desktop)", "POS-80"])).toEqual(["POS-80"]);
  });

  test("reads the names out of a PRINTER_INFO_4W array", () => {
    const base = 0x7ff0_0000;
    const names = [wide("ELGIN i8"), wide("Impressão Caixa")];
    const head = Buffer.alloc(48);
    head.writeBigUInt64LE(BigInt(base + 48), 0);
    head.writeBigUInt64LE(BigInt(base + 48 + names[0]!.length), 24);
    const buffer = Buffer.concat([head, ...names]);
    expect(readPrinterNames(buffer, base, 2)).toEqual(["ELGIN i8", "Impressão Caixa"]);
    expect(readPrinterNames(buffer, base + 9999, 2)).toEqual([]);
  });
});
