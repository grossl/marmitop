import pkg from "../../package.json";

export const APP_NAME = "Marmitop Impressora";
export const APP_ID = "marmitop-print";
export const APP_VERSION: string = pkg.version;

/** The dashboard links to the first port ("Abrir o app"). The rest are for a port already in use. */
export const PORTS = [47813, 47814, 47815, 47816, 47817] as const;

// scripts/build.ts fixes both addresses in the .exe. From a checkout, the environment sets them.
export const DASHBOARD_URL = (process.env.MT_DASHBOARD_URL || "https://marmitop.vercel.app").replace(/\/$/, "");
export const API_URL = (process.env.MT_API_URL || "https://marmitop-api.vercel.app").replace(/\/$/, "");
