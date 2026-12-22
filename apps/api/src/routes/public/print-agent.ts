// POST /v1/print-agent/pair (06.api-spec.md; FR-256, ADR-051). No API key: the one-time code
// from the dashboard and the app's PKCE verifier are the credential. The code carries 256
// random bits and its format is checked before any database work.

import type { PublicApiBackend } from "@mt/http";
import { pairPrintAgentBodySchema } from "@mt/schemas";
import { Hono } from "hono";

import type { ApiDeps } from "../../http/types";
import { handle, type PublicEnv, readBody } from "./middleware";

export function printAgentRoutes(deps: ApiDeps, backend: PublicApiBackend): Hono<PublicEnv> {
  return new Hono<PublicEnv>().post(
    "/pair",
    handle(deps, async (c) => {
      const paired = await backend.pairPrintAgent(await readBody(c, pairPrintAgentBodySchema));
      c.header("Cache-Control", "no-store");
      return c.json(paired);
    }),
  );
}
