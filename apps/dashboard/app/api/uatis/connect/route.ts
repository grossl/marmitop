import { startUatisConnect } from "@mt/http";
import { type NextRequest, NextResponse } from "next/server";
import { canOpen } from "@/lib/nav";
import { requireDeps } from "@/lib/server/deps";
import { getSession } from "@/lib/server/session";
import { startPendingConnect } from "@/lib/server/uatis-connect";
import { settingsResultPath, UATIS_CALLBACK_PATH } from "@/lib/uatis-connect-state";

// "Conectar com Uatis" (ADR-046, FR-260): admins only. Sets the state cookie and sends the
// browser to the Uatis consent page. The client secret never leaves the server.
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.redirect(new URL("/login", request.nextUrl.origin));
  if (!session.ctx || !canOpen(session.ctx.role, "settings")) return new NextResponse(null, { status: 404 });

  const state = await startPendingConnect(session.ctx.restaurantId);
  const started = startUatisConnect(requireDeps(), session.ctx, {
    redirectUri: new URL(UATIS_CALLBACK_PATH, request.nextUrl.origin).toString(),
    state,
  });
  if (!started.ok) return NextResponse.redirect(new URL(settingsResultPath("unavailable"), request.nextUrl.origin));
  return NextResponse.redirect(started.url);
}
