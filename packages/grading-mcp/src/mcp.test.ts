import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createGradingMcp, executeTool } from './index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
it('advertises exactly three stateless tools; crops only host-authorized pages', async () => {
  const img = await sharp({ create: { width: 100, height: 80, channels: 3, background: 'white' } })
    .jpeg()
    .toBuffer();
  const ctx = {
    readPage: async (n: number) => {
      if (n !== 2) throw new Error('unauthorized page');
      return img;
    },
    py: {
      equivalence: vi.fn(async () => ({
        equivalent: true,
        simplified_student: 'x',
        simplified_reference: 'x',
      })),
      sympy: vi.fn(async () => ({ stdout: '2', values: {} })),
    },
  };
  const server = createGradingMcp(ctx),
    client = new Client({ name: 'test', version: '1' }),
    [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'crop_and_zoom',
      'run_python_math',
      'verify_math',
    ]);
    expect(
      (
        await client.callTool({
          name: 'verify_math',
          arguments: { student_latex: 'x', reference_latex: 'x' },
        })
      ).isError,
    ).not.toBe(true);
    expect(ctx.py.equivalence).toHaveBeenCalledOnce();
    expect((await executeTool(ctx, 'run_python_math', { script: 'print(1+1)' })).type).toBe('text');
    const crop = { page: 2, bbox: [0, 0, 500, 500], scale: 2 },
      r = await executeTool(ctx, 'crop_and_zoom', crop);
    if (r.type !== 'image') throw new Error('Expected JPEG');
    expect(await sharp(Buffer.from(r.data, 'base64')).metadata()).toMatchObject({
      width: 100,
      height: 80,
      format: 'jpeg',
    });
    await expect(executeTool(ctx, 'crop_and_zoom', { ...crop, page: 1 })).rejects.toThrow('unauthorized');
  } finally {
    await client.close();
    await server.close();
  }
});
