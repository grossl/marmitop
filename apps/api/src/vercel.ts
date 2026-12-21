// apps/api on Vercel (ADR-047), bundled by scripts/build-vercel.ts. Adapts the Hono app to the
// Node (req, res) signature of Vercel's runtime. A bad configuration throws while the function
// loads, so every request answers 500 and the log names the variables.

import { getRequestListener } from "@hono/node-server";
import { WaitUntilDeferrer } from "@mt/jobs";
import { waitUntil } from "@vercel/functions";

import { createApiLogger } from "./http/logger";
import { createApiServer } from "./server";

const log = createApiLogger(process.env.MT_LOG_LEVEL);
const result = createApiServer({ env: process.env, log, defer: new WaitUntilDeferrer(waitUntil, log) });
if (!result.ok) {
  log.error("api cannot start: missing or invalid configuration", { variables: result.missing });
  throw new Error(`api cannot start: missing or invalid configuration: ${result.missing.join(", ")}`);
}

export default getRequestListener(result.server.app.fetch);
