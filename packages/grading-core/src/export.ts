import { zipSync, type Zippable } from 'fflate';
export function csv(rows: unknown[][]) {
  const quote = (value: unknown) => {
    const s = String(value ?? '');
    const escaped =
      typeof value === 'string' && (/^[\s\u0000-\u001f]*[=+@-]/.test(s) || /^[\t\r\n]/.test(s)) ? "'" + s : s;
    return '"' + escaped.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + rows.map((row) => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

export type ZipCompressionLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface ZipOptions {
  level?: ZipCompressionLevel;
}

export type ZipEntryValue = Uint8Array | [Uint8Array, ZipOptions];

export const zip = (entries: Record<string, ZipEntryValue>, options?: ZipOptions): Buffer => {
  const out = zipSync(entries as Zippable, { level: options?.level ?? 0 });
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
};
