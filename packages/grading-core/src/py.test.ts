import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from '@hongbi/schema';
import { expect, it } from 'vitest';
import { PY_RETRY_503_DELAYS_MS, PyToolsClient } from './py.js';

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
      name: 'oversized JSON (>1024 bytes)',
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'valid detail', pad: 'x'.repeat(1200) }),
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
      name: 'detail exceeding 200 chars',
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'a'.repeat(201) }),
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

it('automatically renders large PDFs in 15-page chunks when full render hits 422 render output exceeds limit', async () => {
  const ranges: Array<{ start?: unknown; end?: unknown }> = [];
  const fakeJpg = Buffer.from('fake-jpeg-data').toString('base64');

  await withMockServer(
    async (req, res) => {
      const body = await readJsonBody(req);
      if (req.url === '/pdf/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ page_count: 35 }));
        return;
      }
      if (req.url === '/pdf/render') {
        const start = body.start_page as number | undefined;
        const end = body.end_page as number | undefined;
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
