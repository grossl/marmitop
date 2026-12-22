// Where login may send the user (FR-255). Only the print app's approval page: any other value,
// another host included, falls back to the home page, so login is no open redirect.

import { HOME_PATH } from "@/lib/nav";

export const CONNECT_PRINTER_PATH = "/connect-printer";

export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 1000) return HOME_PATH;
  try {
    const url = new URL(value, "http://dashboard.invalid");
    if (url.origin !== "http://dashboard.invalid" || url.pathname !== CONNECT_PRINTER_PATH) return HOME_PATH;
    return `${CONNECT_PRINTER_PATH}${url.search}`;
  } catch {
    return HOME_PATH;
  }
}
