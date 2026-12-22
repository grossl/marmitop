import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";

import { buildCsp, createNonce } from "@/lib/csp";
import { getPublicEnv } from "@/lib/env";
import { CONNECT_PRINTER_PATH, safeNextPath } from "@/lib/next-path";

// Next 16 proxy (formerly middleware). Refreshes the Supabase session cookie
// on every navigation and redirects unauthenticated requests to /login
// (FR-003, ADR-005). This is the optimistic check; pages and actions verify
// the user again on the server (lib/server/session.ts). It also sets the
// per-request nonce CSP (lib/csp.ts, 07.security.md "Transport").

const PUBLIC_PATHS = new Set(["/login"]);
// The public menu page needs no session (ADR-030, FR-220).
const PUBLIC_PREFIXES = ["/m/"];

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export async function proxy(request: NextRequest) {
  const env = getPublicEnv();
  const nonce = createNonce();
  const csp = buildCsp({ nonce, supabaseUrl: env.supabaseUrl, dev: process.env.NODE_ENV === "development" });
  // Next reads the nonce from the request's CSP header; the layout reads x-nonce. Built from the
  // current request headers each time, so cookies that setAll writes reach the page.
  const next = () => {
    const headers = new Headers(request.headers);
    headers.set("x-nonce", nonce);
    headers.set("content-security-policy", csp);
    const res = NextResponse.next({ request: { headers } });
    res.headers.set("content-security-policy", csp);
    return res;
  };
  let response = next();
  // Unconfigured: the pages render the setup notice.
  if (!env.isSupabaseConfigured) return response;

  const supabase = createServerClient(env.supabaseUrl as string, env.supabaseAnonKey as string, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = next();
        for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { pathname } = request.nextUrl;

  if (!user && !isPublic(pathname)) {
    const url = request.nextUrl.clone();
    // The print app's approval page comes back after login (FR-255); every other page starts at home.
    const back = pathname === CONNECT_PRINTER_PATH ? pathname + request.nextUrl.search : null;
    url.pathname = "/login";
    url.search = back ? `?${new URLSearchParams({ next: back })}` : "";
    return NextResponse.redirect(url);
  }
  if (user && pathname === "/login") {
    const url = request.nextUrl.clone();
    return NextResponse.redirect(new URL(safeNextPath(url.searchParams.get("next")), url));
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
