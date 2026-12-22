"use server";

import { approvePrintPairing } from "@mt/http";
import { approvePrintPairingSchema } from "@mt/schemas";
import { revalidatePath } from "next/cache";

import { adminAction } from "@/lib/server/safe-action";

/** FR-255 (ADR-051): the browser then carries the one-time code to the app on this computer. */
export const approvePrintPairingAction = adminAction(
  { name: "printing.approvePairing", input: approvePrintPairingSchema },
  async ({ deps, ctx, input }) => {
    const approved = await approvePrintPairing(deps, ctx, input);
    revalidatePath("/settings");
    return approved;
  },
);
