import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createGradingMcp, executeTool, normalizeVisionImage } from './index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
it('advertises four stateless tools including verify_step_chain; crops only host-authorized pages', async () => {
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
      stepChain: vi.fn(async () => ({
        all_equivalent: false,
        first_error_index: 3,
        transitions: [
          { from_index: 0, to_index: 1, equivalent: true },
          { from_index: 1, to_index: 2, equivalent: false, counterexample: { x: 1 } },
        ],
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
      'verify_step_chain',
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
    const chainCall = await client.callTool({
      name: 'verify_step_chain',
      arguments: { steps: ['2x + 3 = 7', '2x = 4', 'x = 3'] },
    });
    expect(chainCall.isError).not.toBe(true);
    expect(ctx.py.stepChain).toHaveBeenCalledOnce();
    const chainRes = await executeTool(ctx, 'verify_step_chain', {
      steps: ['2x + 3 = 7', '2x = 4', 'x = 3'],
    });
    expect(chainRes.type).toBe('text');
    if (chainRes.type === 'text') {
      expect(JSON.parse(chainRes.text)).toMatchObject({ all_equivalent: false, first_error_index: 3 });
    }
    const degraded = await executeTool(
      { readPage: ctx.readPage, py: { equivalence: ctx.py.equivalence, sympy: ctx.py.sympy } },
      'verify_step_chain',
      { steps: ['x + 1', '1 + x'] },
    );
    expect(degraded.type).toBe('text');
    if (degraded.type === 'text') {
      expect(JSON.parse(degraded.text)).toMatchObject({
        all_equivalent: null,
        first_error_index: null,
        error: expect.stringContaining('unavailable'),
      });
    }
    expect((await executeTool(ctx, 'run_python_math', { script: 'print(1+1)' })).type).toBe('text');
    const crop = { page: 2, bbox: [0, 0, 500, 500], scale: 2 },
      r = await executeTool(ctx, 'crop_and_zoom', crop);
    if (r.type !== 'image') throw new Error('Expected JPEG');
    // 禁止假放大：100×80 裁切一半 [0,0,500,500] 保持原生 50×40，即便传入 scale=2 也不插值放大
    expect(await sharp(Buffer.from(r.data, 'base64')).metadata()).toMatchObject({
      width: 50,
      height: 40,
      format: 'jpeg',
    });
    await expect(executeTool(ctx, 'crop_and_zoom', { ...crop, page: 1 })).rejects.toThrow('unauthorized');
  } finally {
    await client.close();
    await server.close();
  }
});

it('caps large crop_and_zoom regions at 1280px and normalizes vision images without enlargement', async () => {
  const largePage = await sharp({
    create: { width: 2400, height: 2400, channels: 3, background: { r: 240, g: 245, b: 250 } },
  })
    .jpeg()
    .toBuffer();
  const largeCtx = {
    readPage: async () => largePage,
    py: {
      equivalence: vi.fn(),
      sympy: vi.fn(),
    },
  };
  const largeCrop = await executeTool(largeCtx, 'crop_and_zoom', {
    page: 1,
    bbox: [0, 0, 1000, 1000],
    scale: 3,
  });
  if (largeCrop.type !== 'image') throw new Error('Expected JPEG');
  const largeMeta = await sharp(Buffer.from(largeCrop.data, 'base64')).metadata();
  expect(largeMeta.width).toBe(1280);
  expect(largeMeta.height).toBe(1280);
  expect(largeMeta.format).toBe('jpeg');

  // normalizeVisionImage: 缩小大图并去透明通道铺白底，不放大小图
  const bigPng = await sharp({
    create: { width: 2000, height: 1000, channels: 4, background: { r: 0, g: 120, b: 255, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
  const resized = await normalizeVisionImage(bigPng, { maxEdge: 1280, quality: 82 });
  expect(resized.mimeType).toBe('image/jpeg');
  expect(resized.width).toBe(1280);
  expect(resized.height).toBe(640);
  expect(resized.bytes).toBeGreaterThan(0);

  const smallPng = await sharp({
    create: { width: 400, height: 300, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  const kept = await normalizeVisionImage(smallPng, { maxEdge: 1280, quality: 82 });
  expect(kept.width).toBe(400);
  expect(kept.height).toBe(300);
  expect(kept.mimeType).toBe('image/jpeg');
});
