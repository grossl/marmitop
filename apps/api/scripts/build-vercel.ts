// Bundles the api into Vercel's Build Output API layout, .vercel/output (ADR-047).
//
// Vercel's Node builder compiles each .ts file on its own, so it cannot follow the workspace
// packages that export raw TypeScript. Bun resolves them and emits one self-contained file.
import { rm, writeFile } from "node:fs/promises";

process.chdir(`${import.meta.dir}/..`);
const output = ".vercel/output";
const fn = `${output}/functions/index.func`;

await rm(output, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: ["src/vercel.ts"],
  outdir: fn,
  naming: "index.mjs",
  target: "node",
  format: "esm",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The function runs on Node: a Bun-only call would fail only when it is reached.
const bundle = await Bun.file(`${fn}/index.mjs`).text();
const bunOnly = bundle.match(/(?<![\w.$])Bun\.\w+|from "bun(:\w+)?"/g);
if (bunOnly) {
  console.error(`The bundle uses Bun-only APIs: ${[...new Set(bunOnly)].join(", ")}`);
  process.exit(1);
}

await writeFile(
  `${fn}/.vc-config.json`,
  JSON.stringify({
    runtime: "nodejs22.x",
    handler: "index.mjs",
    launcherType: "Nodejs",
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
    // A drain reads for 40 s and may then start a 100 s AI turn, whose reply is sent after it.
    maxDuration: 300,
  }),
);

// Every path goes to the one function; Hono does the routing.
await writeFile(`${output}/config.json`, JSON.stringify({ version: 3, routes: [{ src: "/(.*)", dest: "/index" }] }));

console.log(`Built ${fn}/index.mjs`);
