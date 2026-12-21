import { completeUatisConnect } from "@mt/http";
import { revalidatePath } from "next/cache";
import { type NextRequest, NextResponse } from "next/server";

import { canOpen } from "@/lib/nav";
import { requireDeps } from "@/lib/server/deps";
import { getSession } from "@/lib/server/session";
import { takePendingConnect } from "@/lib/server/uatis-connect";
import { settingsResultPath, type UatisConnectOutcome } from "@/lib/uatis-connect-state";

// Uatis sends the admin back here after they approve or deny (ADR-046, FR-261). The code is
// traded on the server with the client secret; the key and the webhook secret go straight to
// `secrets` (ADR-012). Every answer clears the state cookie.
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const back = (outcome: UatisConnectOutcome) =>
    NextResponse.redirect(new URL(settingsResultPath(outcome), request.nextUrl.origin));

  const session = await getSession();
  if (!session) return NextResponse.redirect(new URL("/login", request.nextUrl.origin));
  if (!session.ctx || !canOpen(session.ctx.role, "settings")) return new NextResponse(null, { status: 404 });

  const pending = await takePendingConnect(params.get("state"), session.ctx.restaurantId);
  if (!pending) return back("expired");
  if (params.get("error")) return back("denied");
  const code = params.get("code");
  if (!code) return back("failed");

  const result = await completeUatisConnect(requireDeps(), session.ctx, { code });
  revalidatePath("/settings");
  if (result.ok) return back("connected");
  return back(result.reason === "not_configured" ? "unavailable" : "failed");
}
