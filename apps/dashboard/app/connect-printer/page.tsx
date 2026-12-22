import { listMemberships } from "@mt/http";
import { approvePrintPairingSchema } from "@mt/schemas";
import { Printer } from "lucide-react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { ApprovePrinter } from "@/components/approve-printer";
import { NoRestaurantNotice } from "@/components/no-restaurant-notice";
import { SetupNotice } from "@/components/setup-notice";
import { CONNECT_PRINTER_PATH } from "@/lib/next-path";
import { requireDeps } from "@/lib/server/deps";
import { requireConfiguredEnv } from "@/lib/server/env-gate";
import { getSession } from "@/lib/server/session";

export const metadata: Metadata = { title: "Conectar impressora — Marmitop" };

// The print app opens this page (FR-255, ADR-051). Only a click on "Autorizar" gives access.
export default async function ConnectPrinterRoute({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const env = await requireConfiguredEnv();
  if (!env.isConfigured) return <SetupNotice missing={env.missing} />;

  const params = await searchParams;
  const request = approvePrintPairingSchema.safeParse(params);
  const session = await getSession();
  if (!session) {
    const query = request.success
      ? `?${new URLSearchParams({ ...request.data, port: String(request.data.port) })}`
      : "";
    redirect(`/login?next=${encodeURIComponent(CONNECT_PRINTER_PATH + query)}`);
  }
  if (!session.ctx) return <NoRestaurantNotice email={session.user.email} />;

  const { restaurantId, role } = session.ctx;
  const memberships = await listMemberships(requireDeps(), session.user.id);
  const restaurantName = memberships.find((m) => m.restaurantId === restaurantId)?.restaurantName ?? "seu restaurante";

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-8 shadow-sm">
        <div className="mb-5 flex h-11 w-11 items-center justify-center rounded-xl bg-primary">
          <Printer className="h-6 w-6 text-primary-foreground" aria-hidden="true" />
        </div>
        <h1 className="text-xl font-semibold text-foreground">Conectar impressora</h1>
        {!request.success ? (
          <p className="mt-2 text-sm text-muted-foreground">
            Este link não é válido. Abra o Marmitop Impressora no computador da impressora e clique em Conectar.
          </p>
        ) : role !== "admin" ? (
          <p className="mt-2 text-sm text-muted-foreground">
            Só um administrador pode conectar a impressora. Entre com a conta de administrador do restaurante.
          </p>
        ) : (
          <ApprovePrinter request={request.data} restaurantName={restaurantName} />
        )}
      </div>
    </main>
  );
}
