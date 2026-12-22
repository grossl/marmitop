// The app's local web server, as a plain request handler (FR-258, ADR-051). It listens on
// 127.0.0.1 only, but any page in the browser can still send requests there. So:
//
//   Host     must be 127.0.0.1:<port>; this stops DNS rebinding
//   Origin   must be this server on every POST; this stops forms on other sites
//   cookie   holds the local token; only /health, /connect before pairing, and
//            /callback with a state this app made work without it

import { timingSafeEqual } from "node:crypto";

import type { Logger } from "../ports";
import type { PrinterSystem } from "../printers";
import { APP_ID, APP_VERSION } from "./constants";
import type { Pairing } from "./pairing";
import type { PrintLoop } from "./print-loop";
import { connectScreen, lockedScreen, mainScreen, NOTICES, type Notice } from "./screen";
import type { SettingsFile } from "./settings-file";
import { testTicket } from "./test-ticket";

export interface LocalServerDeps {
  readonly port: number;
  readonly settings: SettingsFile;
  readonly pairing: Pairing;
  readonly printers: PrinterSystem;
  readonly loop: PrintLoop;
  readonly log: Logger;
  /** Ends the app, so a newer copy can take its place. */
  readonly quit: () => void;
}

const COOKIE = "marmitop_print";

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieValue(req: Request): string {
  const pair = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return pair?.slice(COOKIE.length + 1) ?? "";
}

const SECURITY = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Cache-Control": "no-store",
  // Not `no-referrer`: with it, browsers send `Origin: null` on the page's own forms.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export function createLocalHandler(deps: LocalServerDeps): (req: Request) => Promise<Response> {
  const { settings, pairing, printers, loop, log } = deps;
  const host = `127.0.0.1:${deps.port}`;
  const origin = `http://${host}`;
  const html = (body: string, status = 200) =>
    new Response(body, { status, headers: { ...SECURITY, "Content-Type": "text/html; charset=utf-8" } });
  const refuse = (status: number) => new Response(null, { status, headers: SECURITY });
  const go = (to: string, withCookie = false) => {
    const headers = new Headers({ ...SECURITY, Location: to });
    // Lax: the browser arrives from the dashboard, another site.
    if (withCookie) {
      headers.set(
        "Set-Cookie",
        `${COOKIE}=${settings.get().localToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`,
      );
    }
    return new Response(null, { status: 303, headers });
  };
  const home = (n: Notice, withCookie = false) => go(`/?n=${n}`, withCookie);

  async function save(req: Request): Promise<Response> {
    const form = await req.formData();
    const printer = String(form.get("printer") ?? "");
    if (!(await printers.list()).includes(printer)) return home("printer_missing");
    const columns = form.get("columns") === "32" ? 32 : 48;
    settings.save({ printer, columns });
    if (!form.get("test")) return home("saved");
    try {
      await printers.open(printer).print(testTicket(settings.get().restaurantName ?? "Marmitop", columns));
      return home("tested");
    } catch (error) {
      log.error("test print failed", { error: error instanceof Error ? error.message : String(error) });
      return home("test_failed");
    }
  }

  async function callback(url: URL): Promise<Response> {
    try {
      const paired = await pairing.finish(url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? "");
      if (paired === null) return home("expired");
      settings.save(paired);
      loop.reset();
      log.info("connected");
      return home("connected", true);
    } catch (error) {
      log.error("pairing failed", { error: error instanceof Error ? error.message : String(error) });
      return home("pair_failed");
    }
  }

  return async (req) => {
    const url = new URL(req.url);
    if (req.headers.get("host") !== host) return refuse(403);
    const trusted = same(cookieValue(req), settings.get().localToken);
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /health") return Response.json({ app: APP_ID, version: APP_VERSION }, { headers: SECURITY });
    if (route === "GET /callback") return callback(url);
    if (route === "POST /quit") {
      // Called by a newer copy of the app, never by a browser: a header, not the cookie.
      if (!same(req.headers.get("x-local-token") ?? "", settings.get().localToken)) return refuse(403);
      deps.quit();
      return refuse(204);
    }
    const paired = settings.get().apiKey !== null;
    if (route === "GET /connect") return paired && !trusted ? html(lockedScreen()) : go(pairing.start(deps.port));
    if (route === "GET /") {
      const token = url.searchParams.get("t");
      if (token !== null && same(token, settings.get().localToken)) return go("/", true);
      const n = url.searchParams.get("n") ?? "";
      const notice = Object.hasOwn(NOTICES, n) ? (n as Notice) : null;
      if (!paired) return html(connectScreen(notice));
      if (!trusted) return html(lockedScreen());
      if (loop.connection === "refused") return html(connectScreen(notice, true));
      const names = await printers.list().catch((error: unknown) => {
        log.error("printers not listed", { error: error instanceof Error ? error.message : String(error) });
        return [];
      });
      return html(
        mainScreen({
          settings: settings.get(),
          printers: names,
          connection: loop.connection,
          lastPrint: loop.lastPrint,
          notice,
        }),
      );
    }
    if (req.method === "POST") {
      if (!trusted || req.headers.get("origin") !== origin) return refuse(403);
      if (url.pathname === "/printer") return save(req);
      if (url.pathname === "/disconnect") {
        settings.save({ apiKey: null, restaurantName: null });
        loop.reset();
        return home("disconnected");
      }
    }
    return refuse(404);
  };
}
