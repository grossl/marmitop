// Reads the PRINTER_INFO_4W array that EnumPrintersW writes (64-bit layout). Pure, so it is
// tested on every system. The names live in the same buffer; each struct points at them.

const STRUCT_SIZE = 24; // LPWSTR pPrinterName, LPWSTR pServerName, DWORD Attributes, 4 bytes of padding

function wideString(buffer: Buffer, offset: number): string {
  let end = offset;
  while (end + 1 < buffer.length && buffer.readUInt16LE(end) !== 0) end += 2;
  return buffer.toString("utf16le", offset, end);
}

/** `base` is the address the buffer had during the call. */
export function readPrinterNames(buffer: Buffer, base: number, count: number): string[] {
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = i * STRUCT_SIZE;
    if (at + STRUCT_SIZE > buffer.length) break;
    const offset = Number(buffer.readBigUInt64LE(at)) - base;
    if (offset < 0 || offset >= buffer.length) continue;
    const name = wideString(buffer, offset);
    if (name) names.push(name);
  }
  return names;
}

/** A UTF-16 string with its terminator. */
export function wide(text: string): Buffer {
  return Buffer.from(`${text}\0`, "utf16le");
}
