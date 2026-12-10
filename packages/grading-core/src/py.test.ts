import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from '@hongbi/schema';
import { expect, it } from 'vitest';
import { PyToolsClient } from './py.js';

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (client: PyToolsClient) => Promise<void>,
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  const client = new PyToolsClient(`http://127.0.0.1:${addr.port}`);
  try {
    await fn(client);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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
