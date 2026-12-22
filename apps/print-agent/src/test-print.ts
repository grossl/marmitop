// Prints a sample ticket on MT_PRINTER without the API (11.operations.md "Order ticket printer").

import { TICKET_COLUMNS } from "@mt/core";

import { testTicket } from "./app/test-ticket";
import { systemPrinters } from "./printers";

const queue = process.env.MT_PRINTER?.trim();
if (!queue) {
  console.error("Set MT_PRINTER to the printer's name (macOS: lpstat -p).");
  process.exit(1);
}
const printers = await systemPrinters();
await printers.open(queue).print(testTicket("Marmitop", Number(process.env.MT_PRINT_COLUMNS) || TICKET_COLUMNS));
console.log(`Sample ticket sent to ${queue}.`);
