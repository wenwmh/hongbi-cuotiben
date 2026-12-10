import { inflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { csv, zip } from './export.js';

function inspectZip(buf: Buffer) {
  const entries: Record<string, { method: number; compressedSize: number; data: Buffer }> = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    entries[name] = { method, compressedSize: compSize, data };
    offset = dataStart + compSize;
  }
  return entries;
}

it('zip defaults to level 0 (STORE) and supports level 6 (DEFLATE) with per-entry override', () => {
  const html = Buffer.from('<html><body>' + '<p>数学错题巩固卷内容重复段落</p>'.repeat(200) + '</body></html>', 'utf8');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

  const stored = zip({ 'sheet.html': html, 'fig.jpg': jpg });
  const deflated = zip({ 'sheet.html': html, 'fig.jpg': [jpg, { level: 0 }] }, { level: 6 });

  expect(Buffer.isBuffer(stored)).toBe(true);
  expect(Buffer.isBuffer(deflated)).toBe(true);
  expect(deflated.length).toBeLessThan(stored.length / 4);

  const storedEntries = inspectZip(stored);
  expect(storedEntries['sheet.html'].method).toBe(0);
  expect(storedEntries['sheet.html'].data.equals(html)).toBe(true);
  expect(storedEntries['fig.jpg'].method).toBe(0);

  const deflatedEntries = inspectZip(deflated);
  expect(deflatedEntries['sheet.html'].method).toBe(8);
  expect(deflatedEntries['sheet.html'].data.equals(html)).toBe(true);
  expect(deflatedEntries['fig.jpg'].method).toBe(0);
  expect(deflatedEntries['fig.jpg'].data.equals(jpg)).toBe(true);
});

it('csv prefixes UTF-8 BOM and neutralizes formula injection cells', () => {
  const out = csv([
    ['姓名', '备注'],
    ['张三', '=SUM(A1:A2)'],
  ]);
  expect(out.startsWith('\uFEFF')).toBe(true);
  expect(out).toContain(`"'=SUM(A1:A2)"`);
});
