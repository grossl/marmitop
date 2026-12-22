// apps/print-agent. With MT_API_KEY in the environment it runs as in ADR-038 (settings from
// .env, no screen). Without it, it is the print app that pairs through the browser (ADR-051).

if (process.env.MT_API_KEY?.trim()) await (await import("./headless")).runHeadless();
else await (await import("./app/main")).runApp(process.argv.slice(2));

export {};
