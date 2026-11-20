import { zipSync } from 'fflate';
export function csv(rows: unknown[][]) {
  const quote = (value: unknown) => {
    const s = String(value ?? '');
    const escaped =
      typeof value === 'string' && (/^[\s\u0000-\u001f]*[=+@-]/.test(s) || /^[\t\r\n]/.test(s)) ? "'" + s : s;
    return '"' + escaped.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + rows.map((row) => row.map(quote).join(',')).join('\r\n') + '\r\n';
}
export const zip = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries, { level: 0 }));
