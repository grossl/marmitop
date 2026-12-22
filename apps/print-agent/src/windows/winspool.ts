// Raw printing through the Windows print spooler (FR-258, ADR-051): winspool.drv with data
// type RAW, so the ESC/POS bytes reach the printer unchanged. Works with the maker's driver
// or "Generic / Text Only". No administrator rights.

import { dlopen, FFIType, ptr } from "bun:ffi";

import type { TicketPrinter } from "../ports";
import type { PrinterSystem } from "../printers";
import { readPrinterNames, wide } from "./printer-info";

const { symbols: spool } = dlopen("winspool.drv", {
  EnumPrintersW: {
    args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  OpenPrinterW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  ClosePrinter: { args: [FFIType.u64], returns: FFIType.i32 },
  StartDocPrinterW: { args: [FFIType.u64, FFIType.u32, FFIType.ptr], returns: FFIType.u32 },
  EndDocPrinter: { args: [FFIType.u64], returns: FFIType.i32 },
  StartPagePrinter: { args: [FFIType.u64], returns: FFIType.i32 },
  EndPagePrinter: { args: [FFIType.u64], returns: FFIType.i32 },
  WritePrinter: { args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
});

const LOCAL_AND_CONNECTIONS = 0x2 | 0x4;

function listPrinters(): string[] {
  const needed = Buffer.alloc(4);
  const count = Buffer.alloc(4);
  spool.EnumPrintersW(LOCAL_AND_CONNECTIONS, null, 4, null, 0, ptr(needed), ptr(count));
  const size = needed.readUInt32LE(0);
  if (size === 0) return [];
  const buffer = Buffer.alloc(size);
  const base = ptr(buffer);
  if (!spool.EnumPrintersW(LOCAL_AND_CONNECTIONS, null, 4, base, size, ptr(needed), ptr(count))) {
    throw new Error("Windows did not list the printers.");
  }
  return readPrinterNames(buffer, Number(base), count.readUInt32LE(0));
}

class SpoolerPrinter implements TicketPrinter {
  constructor(private readonly name: string) {}

  async print(bytes: Uint8Array): Promise<void> {
    if (bytes.length === 0) return;
    const name = wide(this.name);
    const handleOut = Buffer.alloc(8);
    if (!spool.OpenPrinterW(ptr(name), ptr(handleOut), null)) throw new Error(`Printer not found: ${this.name}`);
    const handle = handleOut.readBigUInt64LE(0);
    try {
      const title = wide("Marmitop comanda");
      const type = wide("RAW");
      const doc = Buffer.alloc(24); // DOC_INFO_1W: name, output file (null), data type
      doc.writeBigUInt64LE(BigInt(ptr(title)), 0);
      doc.writeBigUInt64LE(BigInt(ptr(type)), 16);
      if (!spool.StartDocPrinterW(handle, 1, ptr(doc))) throw new Error("The print queue refused the ticket.");
      try {
        if (!spool.StartPagePrinter(handle)) throw new Error("The print queue did not start the page.");
        const data = Buffer.from(bytes);
        const written = Buffer.alloc(4);
        const ok = spool.WritePrinter(handle, ptr(data), data.length, ptr(written));
        spool.EndPagePrinter(handle);
        if (!ok || written.readUInt32LE(0) !== data.length) throw new Error("The ticket was not fully sent.");
      } finally {
        spool.EndDocPrinter(handle);
      }
    } finally {
      spool.ClosePrinter(handle);
    }
  }
}

export class WindowsPrinters implements PrinterSystem {
  async list(): Promise<string[]> {
    return listPrinters();
  }

  open(name: string): TicketPrinter {
    return new SpoolerPrinter(name);
  }
}
