// Print job bodies for the local print agent (06.api-spec.md "Print jobs"; FR-251, FR-252, ADR-038).

import { z } from "zod";

/** `POST /v1/print-jobs/claim`. */
export const claimPrintJobsBodySchema = z.object({ limit: z.number().int().min(1).max(10).default(5) }).strict();

/** `POST /v1/print-jobs/{id}/result`. */
export const printJobResultBodySchema = z
  .object({ printed: z.boolean(), error: z.string().max(500).optional() })
  .strict();

/** `POST /v1/print-agent/pair` (FR-256, ADR-051). The verifier follows RFC 7636. */
export const pairPrintAgentBodySchema = z
  .object({
    code: z.string().regex(/^[0-9A-Za-z]{43}$/),
    code_verifier: z.string().regex(/^[0-9A-Za-z._~-]{43,128}$/),
  })
  .strict();

/** What the print app puts in the `/connect-printer` address, and the approval sends back (FR-255). */
export const approvePrintPairingSchema = z.object({
  port: z.coerce.number().int().min(1024).max(65535),
  state: z.string().regex(/^[0-9A-Za-z_-]{20,128}$/),
  challenge: z.string().regex(/^[0-9A-Za-z_-]{43}$/),
  device: z
    .string()
    .transform((v) => v.replace(/\p{C}/gu, "").trim().slice(0, 60))
    .pipe(z.string().min(1)),
});
