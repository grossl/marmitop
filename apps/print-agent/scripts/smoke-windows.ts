// The whole print app on Windows, for CI (10.testing.md, FR-258): install, pair, list printers,
// print a test and an order through a real print queue, uninstall. Needs an .exe built with
// MT_API_URL=http://127.0.0.1:3999, a printer "POS-80 Teste", and MT_SMOKE_OUT, the file its port writes.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EXE = join(import.meta.dir, "..", "dist", "Marmitop-Impressora.exe");
const OUT = process.env.MT_SMOKE_OUT ?? "";
const HOME = join(process.env.LOCALAPPDATA ?? "", "Marmitop", "Impressora");
const BASE = "http://127.0.0.1:47813";
const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const PRINTER = "POS-80 Teste";

const order = {
  code: "ORD-SMOKE",
  fulfillment: "pickup",
  source: "counter",
  created_at: new Date().toISOString(),
  payment_method: "pix",
  subtotal_cents: 1000,
  delivery_fee_cents: 0,
  total_cents: 1000,
  items: [{ name: "Marmita", size_name: null, unit_price_cents: 1000, qty: 1, notes: null }],
};
let waiting = [
  {
    id: "job-1",
    attempts: 1,
    ticket: {
      restaurant_name: "Smoke",
      timezone: "America/Sao_Paulo",
      customer_name: "Ana",
      customer_phone: null,
      order,
    },
  },
];
const reports: unknown[] = [];
Bun.serve({
  hostname: "127.0.0.1",
  port: 3999,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/v1/print-agent/pair") {
      return Response.json({ api_key: `mtk_live_${"s".repeat(32)}`, restaurant_name: "Smoke" });
    }
    if (path === "/v1/print-jobs/claim") {
      const data = waiting;
      waiting = [];
      return Response.json({ data });
    }
    reports.push(await req.json());
    return Response.json({});
  },
});

async function until(what: string, check: () => boolean | Promise<boolean>, seconds = 30): Promise<void> {
  for (let i = 0; i < seconds * 4; i++) {
    if (await check()) return console.log(`ok  ${what}`);
    await Bun.sleep(250);
  }
  const log = join(HOME, "print-app.log");
  console.error(`FAILED  ${what}`, reports, existsSync(log) ? readFileSync(log, "utf8") : "(no log)");
  process.exit(1);
}
const up = () =>
  fetch(`${BASE}/health`).then(
    (r) => r.ok,
    () => false,
  );
const runEntry = () => Bun.spawnSync(["reg", "query", RUN, "/v", "MarmitopImpressora"]);
const paper = () => (existsSync(OUT) ? readFileSync(OUT).toString("latin1") : "");

Bun.spawnSync([EXE, "--background"]);
await until("the installed copy runs", up);
await until("it starts with Windows", () => {
  const out = runEntry().stdout.toString();
  return out.includes(`"${join(HOME, "app", "Marmitop-Impressora.exe")}" --background`);
});
const lnk = join(process.env.APPDATA ?? "", "Microsoft/Windows/Start Menu/Programs/Marmitop Impressora.lnk");
await until("the Start menu shortcut exists", () => existsSync(lnk));

const connect = await fetch(`${BASE}/connect`, { redirect: "manual" });
const state = new URL(connect.headers.get("location") ?? "").searchParams.get("state");
const back = await fetch(`${BASE}/callback?code=c&state=${state}`, { redirect: "manual" });
const cookie = (back.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
const screen = await (await fetch(`${BASE}/`, { headers: { cookie } })).text();
await until("the printer is listed and suggested", () => screen.includes(`<option value="${PRINTER}" selected>`));

const saved = await fetch(`${BASE}/printer`, {
  method: "POST",
  redirect: "manual",
  headers: { cookie, origin: BASE },
  body: new URLSearchParams({ printer: PRINTER, columns: "48", test: "1" }),
});
await until("the test ticket was accepted", () => saved.headers.get("location") === "/?n=tested");
await until("the order was printed and reported", () => JSON.stringify(reports) === '[{"printed":true}]');
await until("raw ESC/POS bytes reached the port", () => paper().startsWith("\x1b@") && paper().includes("ORD-SMOKE"));

Bun.spawnSync([EXE, "--background"]);
await until("running the file again replaces the running copy", up);
Bun.spawnSync([join(HOME, "app", "Marmitop-Impressora.exe"), "uninstall"]);
await until("uninstall stops the app", async () => !(await up()));
await until("uninstall removes the startup entry", () => runEntry().exitCode !== 0);
await until("uninstall removes the files", () => !existsSync(HOME) && !existsSync(lnk));
process.exit(0);
