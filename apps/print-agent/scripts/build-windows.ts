// Builds dist/Marmitop-Impressora.exe (ADR-051). Works from any system.
//
//   MT_API_URL, MT_DASHBOARD_URL   fixed in the file; production by default

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import pkg from "../package.json";

const root = join(import.meta.dir, "..");
const outfile = join(root, "dist", "Marmitop-Impressora.exe");
mkdirSync(join(root, "dist"), { recursive: true });

const fixed = {
  "process.env.MT_API_URL": process.env.MT_API_URL || "https://marmitop-api.vercel.app",
  "process.env.MT_DASHBOARD_URL": process.env.MT_DASHBOARD_URL || "https://marmitop.vercel.app",
  "process.env.MT_COMPILED": "1",
};

const result = await Bun.build({
  entrypoints: [join(root, "src", "index.ts")],
  minify: true,
  define: Object.fromEntries(Object.entries(fixed).map(([k, v]) => [k, JSON.stringify(v)])),
  compile: {
    // baseline: old counter computers have no AVX2.
    target: "bun-windows-x64-baseline",
    outfile,
    autoloadDotenv: false,
    autoloadBunfig: false,
    windows: {
      hideConsole: true,
      title: "Marmitop Impressora",
      publisher: "Marmitop",
      version: `${pkg.version}.0`,
      description: "Imprime os pedidos do Marmitop",
    },
  },
});
if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}
console.log(`${outfile} ${(Bun.file(outfile).size / 1e6).toFixed(0)} MB`);
