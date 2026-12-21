import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from '@hongbi/schema';
import { expect, it } from 'vitest';
import { DOCUMENT_BYTES, PDF_BYTES, PY_RETRY_503_DELAYS_MS, PyToolsClient, pyToolsTimeoutMs } from './py.js';

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (client: PyToolsClient, url: string) => Promise<void>,
  retryDelaysMs?: readonly number[],
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  const url = `http://127.0.0.1:${addr.port}`;
  const client = new PyToolsClient(url, retryDelaysMs);
  try {
    await fn(client, url);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

it('exposes clean JSON detail on py-tools HTTP errors and preserves status', async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: '  image resolution exceeds 65MP limit  ' }));
    },
    async (client) => {
      await expect(client.call('/pdf/render', {}, z.object({}))).rejects.toMatchObject({
        message: 'py-tools /pdf/render HTTP 422: image resolution exceeds 65MP limit',
        status: 422,
      });
    },
  );
});

it('falls back to status-only message for non-JSON, empty, oversized, or unsafe error bodies', async () => {
  const cases: Array<{ name: string; contentType?: string; body: string }> = [
    { name: 'non-JSON HTML', contentType: 'text/html', body: '<html>422 Unprocessable</html>' },
    { name: 'empty body', contentType: 'application/json', body: '' },
    {
      name: 'oversized JSON (>4096 bytes)',
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'valid detail', pad: 'x'.repeat(5000) }),
    },
    {
      name: 'multiline detail with newline',
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'line1\nline2' }),
    },
    {
      name: 'detail with control character',
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'bad\u0007bell' }),
    },
    {
      name: 'non-string detail array',
      contentType: 'application/json',
      body: JSON.stringify({ detail: [{ msg: 'validation error' }] }),
    },
    {
      name: 'blank detail',
      contentType: 'application/json',
      body: JSON.stringify({ detail: '   ' }),
    },
  ];

  let idx = 0;
  await withMockServer(
    (_req, res) => {
      const current = cases[idx++]!;
      res.writeHead(422, current.contentType ? { 'Content-Type': current.contentType } : undefined);
      res.end(current.body);
    },
    async (client) => {
      for (const current of cases) {
        await expect(
          client.call('/pdf/render', {}, z.object({})),
          `case: ${current.name}`,
        ).rejects.toMatchObject({
          message: 'py-tools /pdf/render HTTP 422',
          status: 422,
        });
      }
    },
  );
});

it('retries HTTP 503 up to 3 times with exponential backoff, respects AbortSignal, and stops after max retries', async () => {
  expect(PY_RETRY_503_DELAYS_MS).toEqual([400, 1000, 2200]);

  // 1. Recovers after 2 consecutive 503 responses.
  let attempts = 0;
  await withMockServer(
    (_req, res) => {
      attempts++;
      if (attempts <= 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'PDF tools queue full; retry later' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    },
    async (client) => {
      const result = await client.call('/pdf/info', {}, z.object({ ok: z.boolean() }));
      expect(result).toEqual({ ok: true });
      expect(attempts).toBe(3);
    },
    [5, 10, 20],
  );

  // 2. Exhausts all 3 retries (4 total attempts) and surfaces 503 detail.
  let failAttempts = 0;
  await withMockServer(
    (_req, res) => {
      failAttempts++;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'PDF tools queue timed out; retry later' }));
    },
    async (client) => {
      await expect(client.call('/pdf/info', {}, z.object({}))).rejects.toMatchObject({
        status: 503,
        message: 'py-tools /pdf/info HTTP 503: PDF tools queue timed out; retry later',
      });
      expect(failAttempts).toBe(4);
    },
    [5, 10, 20],
  );

  // 3. Respects AbortSignal during backoff sleep without sending further retries.
  let abortAttempts = 0;
  await withMockServer(
    (_req, res) => {
      abortAttempts++;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'busy' }));
    },
    async (client) => {
      const ac = new AbortController();
      const promise = client.call('/pdf/info', {}, z.object({}), ac.signal);
      setTimeout(() => ac.abort(new Error('cancelled by caller')), 15);
      await expect(promise).rejects.toThrow('cancelled by caller');
      expect(abortAttempts).toBe(1);
    },
    [500, 1000, 2000],
  );
});

async function readMultipartFields(req: IncomingMessage): Promise<{
  fields: Record<string, string>;
  files: Array<{ field: string; bytes: Buffer }>;
}> {
  const ct = String(req.headers['content-type'] ?? '');
  const match = ct.match(/boundary=([^;\s]+)/i);
  if (!match) throw new Error(`Expected multipart boundary, got: ${ct}`);
  const boundary = match[1].replace(/^"|"$/g, '');
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks);
  const sep = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  const files: Array<{ field: string; bytes: Buffer }> = [];
  let pos = raw.indexOf(sep);
  while (pos >= 0) {
    pos += sep.length;
    if (raw.subarray(pos, pos + 2).toString('latin1') === '--') break;
    if (raw.subarray(pos, pos + 2).toString('latin1') === '\r\n') pos += 2;
    const next = raw.indexOf(sep, pos);
    if (next < 0) break;
    const part = raw.subarray(pos, next - 2); // strip trailing \r\n
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const body = part.subarray(headerEnd + 4);
      const nameMatch = headers.match(/name="([^"]+)"/i);
      const hasFilename = /filename="/i.test(headers);
      if (nameMatch) {
        if (hasFilename) {
          files.push({ field: nameMatch[1], bytes: Buffer.from(body) });
        } else {
          fields[nameMatch[1]] = body.toString('utf8');
        }
      }
    }
    pos = next;
  }
  return { fields, files };
}

it('automatically renders large PDFs in 15-page chunks when full render hits 422 render output exceeds limit', async () => {
  const ranges: Array<{ start?: unknown; end?: unknown }> = [];
  const fakeJpg = Buffer.from('fake-jpeg-data').toString('base64');

  await withMockServer(
    async (req, res) => {
      const { fields, files } = await readMultipartFields(req);
      expect(files).toHaveLength(1);
      expect(files[0].bytes.toString('latin1')).toContain('%PDF-1.7');
      if (req.url === '/pdf/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ page_count: 35 }));
        return;
      }
      if (req.url === '/pdf/render') {
        const start = fields.start_page ? Number(fields.start_page) : undefined;
        const end = fields.end_page ? Number(fields.end_page) : undefined;
        ranges.push({ start, end });
        if (start === undefined && end === undefined) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'render output exceeds limit' }));
          return;
        }
        const pages = [];
        for (let p = start!; p <= end!; p++) {
          pages.push({
            page: p,
            width: 1200,
            height: 1600,
            rotation: 0,
            matrix: [1, 0, 0, 1, 0, 0],
            full: fakeJpg,
            preview: fakeJpg,
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ page_count: 35, pages }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (client) => {
      const out = await client.render(Buffer.from('%PDF-1.7\nlarge'), 'application/pdf');
      expect(out.page_count).toBe(35);
      expect(out.pages).toHaveLength(35);
      expect(out.pages[0].page).toBe(1);
      expect(out.pages[34].page).toBe(35);
      expect(ranges).toEqual([
        { start: undefined, end: undefined },
        { start: 1, end: 15 },
        { start: 16, end: 30 },
        { start: 31, end: 35 },
      ]);
    },
  );
});

it('sends multipart binary payloads for annotate and merge and accepts raw application/pdf responses', async () => {
  expect(DOCUMENT_BYTES).toBe(50 * 1024 * 1024);
  expect(PDF_BYTES).toBe(80 * 1024 * 1024);

  const syntheticPdf = Buffer.from('%PDF-1.4\n%synthetic-binary\n%%EOF\n');
  let sawAnnotateAccept = '';
  let sawMergeFileCount = 0;

  await withMockServer(
    async (req, res) => {
      const { fields, files } = await readMultipartFields(req);
      if (req.url === '/pdf/annotate') {
        sawAnnotateAccept = String(req.headers.accept ?? '');
        expect(fields.mime).toBe('application/pdf');
        expect(JSON.parse(fields.annotations)).toEqual([{ page: 1, text: '✓ 10/10' }]);
        expect(fields.header).toBe('总分 10/10');
        expect(files[0].bytes.equals(syntheticPdf)).toBe(true);
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(Buffer.from('%PDF-1.4\n%annotated\n%%EOF\n'));
        return;
      }
      if (req.url === '/pdf/merge') {
        sawMergeFileCount = files.length;
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(Buffer.from('%PDF-1.4\n%merged\n%%EOF\n'));
        return;
      }
      res.writeHead(404).end();
    },
    async (client) => {
      const annotated = await client.annotate(
        syntheticPdf,
        'application/pdf',
        [{ page: 1, text: '✓ 10/10' }],
        '总分 10/10',
      );
      expect(sawAnnotateAccept).toContain('application/pdf');
      expect(annotated.toString('latin1')).toContain('%annotated');

      const merged = await client.merge([syntheticPdf, syntheticPdf]);
      expect(sawMergeFileCount).toBe(2);
      expect(merged.toString('latin1')).toContain('%merged');

      await expect(client.pageCount(Buffer.alloc(DOCUMENT_BYTES + 1), 'application/pdf')).rejects.toThrow(
        'Source too large',
      );
    },
  );
});

it('renderDiagram posts spec to /diagram/render and surfaces 422 geometry details', async () => {
  const receivedBodies: Record<string, unknown>[] = [];
  await withMockServer(
    async (req, res) => {
      const body = await readJsonBody(req);
      receivedBodies.push(body);
      if (req.url === '/diagram/render') {
        const spec = body.spec as Record<string, unknown> | undefined;
        if (spec?.kind === 'broken') {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: "GeometryError: point 'E' references undefined point 'D'" }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 280"><line x1="0" y1="0" x2="10" y2="10"/></svg>',
            tikz: '\\begin{tikzpicture}\\end{tikzpicture}',
            width: 360,
            height: 280,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (client) => {
      const ok = await client.renderDiagram({ kind: 'geometry', points: [] });
      expect(ok.width).toBe(360);
      expect(ok.height).toBe(280);
      expect(ok.svg).toContain('<svg ');
      expect(ok.tikz).toContain('tikzpicture');
      expect(receivedBodies[0]).toEqual({ spec: { kind: 'geometry', points: [] } });

      await expect(client.renderDiagram({ kind: 'broken' })).rejects.toMatchObject({
        status: 422,
        message: "py-tools /diagram/render HTTP 422: GeometryError: point 'E' references undefined point 'D'",
      });
    },
  );
});

it('cleanIllustrationCrop sends base64 image, maps camelCase fields, and guards empty/oversized inputs', async () => {
  const fakeJpg = Buffer.from('clean-illustration-jpg').toString('base64');
  let capturedUrl = '';
  let capturedData = '';
  await withMockServer(
    async (req, res) => {
      capturedUrl = req.url ?? '';
      const body = await readJsonBody(req);
      capturedData = String(body.data ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: fakeJpg,
          width: 480,
          height: 200,
          trimmed_edges: true,
          cleaned_background: true,
        }),
      );
    },
    async (client) => {
      await expect(client.cleanIllustrationCrop(Buffer.alloc(0))).rejects.toThrow('不能为空');
      const src = Buffer.from('raw-crop-bytes');
      const out = await client.cleanIllustrationCrop(src);
      expect(capturedUrl).toBe('/image/clean-illustration-crop');
      expect(capturedData).toBe(src.toString('base64'));
      expect(out).toEqual({
        data: fakeJpg,
        width: 480,
        height: 200,
        trimmedEdges: true,
        cleanedBackground: true,
      });
    },
  );
});

it('extracts valid error_code onto thrown error and safely truncates >200-char details without dropping them', async () => {
  const longReason = 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE: ' + '超纲复杂插图说明'.repeat(40);
  const longBody = JSON.stringify({
    detail: longReason,
    error_code: 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE',
    fallback: 'original_image',
  });
  // Multibyte Chinese payload exceeds old 1024-byte limit but stays within 4096 bytes
  expect(Buffer.byteLength(longBody, 'utf8')).toBeGreaterThan(1024);

  let callIdx = 0;
  await withMockServer(
    (_req, res) => {
      callIdx++;
      res.writeHead(422, { 'Content-Type': 'application/json' });
      if (callIdx === 1) {
        res.end(longBody);
        return;
      }
      res.end(JSON.stringify({ detail: 'bad code test', error_code: 'invalid-lowercase code' }));
    },
    async (client) => {
      await expect(client.renderDiagram({ kind: 'unsupported' })).rejects.toMatchObject({
        status: 422,
        code: 'UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE',
        message: `py-tools /diagram/render HTTP 422: ${longReason.slice(0, 200)}`,
      });

      let err2: (Error & { status?: number; code?: string }) | null = null;
      try {
        await client.renderDiagram({ kind: 'invalid_code' });
      } catch (e) {
        err2 = e as Error & { status?: number; code?: string };
      }
      expect(err2?.status).toBe(422);
      expect(err2?.code).toBeUndefined();
      expect(err2?.message).toBe('py-tools /diagram/render HTTP 422: bad code test');
    },
  );
});

it('uses tight per-route timeouts for /math, /diagram/render, and /image/clean-illustration-crop', () => {
  expect(pyToolsTimeoutMs('/math/verify')).toBe(6000);
  expect(pyToolsTimeoutMs('/diagram/render')).toBe(8000);
  expect(pyToolsTimeoutMs('/image/clean-illustration-crop')).toBe(20000);
  expect(pyToolsTimeoutMs('/pdf/render')).toBe(90000);
});
