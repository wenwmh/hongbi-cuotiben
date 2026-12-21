import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  computeAnswerSliceRect,
  computeFigureCropRect,
  cropAnswerRegionsSlice,
  cropPageFigure,
  createGradingMcp,
  executeTool,
  MAX_SHARP_INPUT_PIXELS,
  mergeOverlappingAnswerRegions,
  normalizeVisionImage,
  transcodeRasterForLatex,
} from './index.js';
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

it('allows >30MP phone photos under 220MP sharp limit and rotates EXIF orientation before cropping', async () => {
  expect(MAX_SHARP_INPUT_PIXELS).toBe(220_000_000);

  // 1. 48MP (6000x8000) image must pass normalizeVisionImage instead of failing 30MP limit.
  const img48mp = await sharp({
    create: { width: 6000, height: 8000, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const normalized = await normalizeVisionImage(img48mp, { maxEdge: 1280, quality: 80 });
  expect(normalized.width).toBe(960);
  expect(normalized.height).toBe(1280);
  expect(normalized.mimeType).toBe('image/jpeg');

  // 2. EXIF Orientation=6 (90° CW): raw 400x200 with top half red (y < 100) and bottom half blue (y >= 100)
  // rotates to 200x400 where right half (x >= 100) is red and left half (x < 100) is blue.
  const raw = Buffer.alloc(400 * 200 * 3);
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 400; x++) {
      const i = (y * 400 + x) * 3;
      if (y < 100) {
        raw[i] = 240;
        raw[i + 1] = 20;
        raw[i + 2] = 20;
      } else {
        raw[i] = 20;
        raw[i + 1] = 20;
        raw[i + 2] = 240;
      }
    }
  }
  const rotatedJpg = await sharp(raw, { raw: { width: 400, height: 200, channels: 3 } })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toBuffer();

  // Crop right half [550, 100, 950, 900] in oriented 200x400 coordinates -> must be red!
  const cropRes = await executeTool(
    {
      readPage: async () => rotatedJpg,
      py: { equivalence: vi.fn(), sympy: vi.fn() },
    },
    'crop_and_zoom',
    { page: 1, bbox: [550, 100, 950, 900] },
  );
  expect(cropRes.type).toBe('image');
  if (cropRes.type !== 'image') throw new Error('Expected image');
  const cropBuf = Buffer.from(cropRes.data, 'base64');
  const cropRaw = await sharp(cropBuf).raw().toBuffer({ resolveWithObject: true });
  expect(cropRaw.info.height).toBeGreaterThan(cropRaw.info.width);
  const mid = (Math.floor(cropRaw.info.height / 2) * cropRaw.info.width + Math.floor(cropRaw.info.width / 2)) * 3;
  expect(cropRaw.data[mid]).toBeGreaterThan(200);
  expect(cropRaw.data[mid + 2]).toBeLessThan(60);

  // cropPageFigure on left half [50, 100, 450, 900] in oriented 200x400 coordinates -> must be blue!
  const figBuf = await cropPageFigure(rotatedJpg, [50, 100, 450, 900]);
  expect(figBuf).not.toBeNull();
  const figRaw = await sharp(figBuf!).raw().toBuffer({ resolveWithObject: true });
  expect(figRaw.info.height).toBeGreaterThan(figRaw.info.width);
  const fMid = (Math.floor(figRaw.info.height / 2) * figRaw.info.width + Math.floor(figRaw.info.width / 2)) * 3;
  expect(figRaw.data[fMid + 2]).toBeGreaterThan(200);
  expect(figRaw.data[fMid]).toBeLessThan(60);
});

it('cropPageFigure cleans shadowed paper backgrounds while keeping gray geometry lines and passing through pure white pages', async () => {
  const width = 400;
  const height = 300;
  const shadowed = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const t = (x / width + y / height) * 0.5;
      // 渐暗发黄纸底 (224, 214, 188) -> (162, 152, 126)
      shadowed[i] = Math.round(224 - 62 * t);
      shadowed[i + 1] = Math.round(214 - 62 * t);
      shadowed[i + 2] = Math.round(188 - 62 * t);
    }
  }
  // 绘制 6px 浅灰铅笔几何辅助线 RGB(145, 145, 145)
  for (let y = 110; y < 116; y++) {
    for (let x = 80; x < 320; x++) {
      const i = (y * width + x) * 3;
      shadowed[i] = 145;
      shadowed[i + 1] = 145;
      shadowed[i + 2] = 145;
    }
  }
  // 绘制红笔标注 RGB(210, 45, 45)
  for (let y = 190; y < 196; y++) {
    for (let x = 100; x < 300; x++) {
      const i = (y * width + x) * 3;
      shadowed[i] = 210;
      shadowed[i + 1] = 45;
      shadowed[i + 2] = 45;
    }
  }
  const shadowedPng = await sharp(shadowed, { raw: { width, height, channels: 3 } }).png().toBuffer();

  // 默认开启净底：阴影底变纯白，几何灰线与红笔标注保留
  const cleanedJpg = await cropPageFigure(shadowedPng, [0, 0, 1000, 1000]);
  expect(cleanedJpg).not.toBeNull();
  const cleanedRaw = await sharp(cleanedJpg!).raw().toBuffer({ resolveWithObject: true });
  const sampleAt = (rawObj: { data: Buffer; info: { width: number; height: number } }, x: number, y: number) => {
    const idx = (y * rawObj.info.width + x) * 3;
    return [rawObj.data[idx], rawObj.data[idx + 1], rawObj.data[idx + 2]] as const;
  };
  const [brR, brG, brB] = sampleAt(cleanedRaw, 350, 260);
  expect(Math.min(brR, brG, brB)).toBeGreaterThan(245);

  const [lineR, lineG, lineB] = sampleAt(cleanedRaw, 200, 113);
  const lineLuma = 0.299 * lineR + 0.587 * lineG + 0.114 * lineB;
  expect(lineLuma).toBeLessThan(220);

  const [redR, redG, redB] = sampleAt(cleanedRaw, 200, 193);
  expect(redR).toBeGreaterThan(190);
  expect(redR - redG).toBeGreaterThan(110);
  expect(redR - redB).toBeGreaterThan(100);

  // cleanBackground=false 时保留原阴影底色
  const rawCropJpg = await cropPageFigure(shadowedPng, [0, 0, 1000, 1000], { cleanBackground: false });
  expect(rawCropJpg).not.toBeNull();
  const rawCrop = await sharp(rawCropJpg!).raw().toBuffer({ resolveWithObject: true });
  const [rawBrR, , rawBrB] = sampleAt(rawCrop, 350, 260);
  expect(rawBrR).toBeLessThan(200);
  expect(rawBrB).toBeLessThan(165);

  // 纯白电子 PDF 页面近似恒等无损直通
  const whitePage = Buffer.alloc(width * height * 3, 255);
  for (let y = 140; y < 146; y++) {
    for (let x = 60; x < 340; x++) {
      const i = (y * width + x) * 3;
      whitePage[i] = 160;
      whitePage[i + 1] = 160;
      whitePage[i + 2] = 160;
    }
  }
  const whitePng = await sharp(whitePage, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const whiteCropped = await cropPageFigure(whitePng, [0, 0, 1000, 1000]);
  expect(whiteCropped).not.toBeNull();
  const whiteRaw = await sharp(whiteCropped!).raw().toBuffer({ resolveWithObject: true });
  const [wBgR, wBgG, wBgB] = sampleAt(whiteRaw, 40, 40);
  expect(Math.min(wBgR, wBgG, wBgB)).toBeGreaterThan(252);
  const [wLineR, wLineG, wLineB] = sampleAt(whiteRaw, 200, 143);
  expect(Math.abs(wLineR - 160)).toBeLessThan(12);
  expect(Math.abs(wLineG - 160)).toBeLessThan(12);
  expect(Math.abs(wLineB - 160)).toBeLessThan(12);
});

it('cropPageFigure supports paddingRatio=0 exact WYSIWYG crop and preserves gray shaded triangles on white & shadowed pages', async () => {
  // 1) paddingRatio=0 精确零外扩：紧贴 bbox=[200,200,800,800] 外的黑字带绝不被吸入裁剪图
  const pageW = 1000;
  const pageH = 1000;
  const exactRect = computeFigureCropRect(pageW, pageH, [200, 200, 800, 800], 0);
  expect(exactRect).toEqual({ left: 200, top: 200, width: 600, height: 600 });
  const defaultRect = computeFigureCropRect(pageW, pageH, [200, 200, 800, 800]);
  expect(defaultRect).toEqual({ left: 180, top: 180, width: 640, height: 640 });

  const exactBuf = Buffer.alloc(pageW * pageH * 3, 255);
  // 在选框上方 190..199 与下方 801..810 画黑条模拟题干文字
  for (let y = 188; y < 200; y++) {
    for (let x = 200; x < 800; x++) {
      const i = (y * pageW + x) * 3;
      exactBuf[i] = 15;
      exactBuf[i + 1] = 15;
      exactBuf[i + 2] = 15;
    }
  }
  const exactPng = await sharp(exactBuf, { raw: { width: pageW, height: pageH, channels: 3 } }).png().toBuffer();
  const wysiwygJpg = await cropPageFigure(exactPng, [200, 200, 800, 800], {
    paddingRatio: 0,
    cleanBackground: false,
  });
  expect(wysiwygJpg).not.toBeNull();
  const wysiwygRaw = await sharp(wysiwygJpg!).raw().toBuffer({ resolveWithObject: true });
  expect(wysiwygRaw.info.width).toBe(600);
  expect(wysiwygRaw.info.height).toBe(600);
  // 顶部第 2 行全是白纸，绝无框外 y=190..199 黑字残留
  const topSampleIdx = (2 * wysiwygRaw.info.width + 300) * 3;
  expect(wysiwygRaw.data[topSampleIdx]).toBeGreaterThan(245);

  // 2) 纯白电子 PDF 中央带大块灰色「求阴影面积」三角形（RGB=155,155,155）：零修改直通不漂白
  const w = 480;
  const h = 420;
  const whiteTri = Buffer.alloc(w * h * 3, 255);
  for (let y = 120; y < 300; y++) {
    const halfSpan = Math.floor(((y - 120) / 180) * 120);
    for (let x = 240 - halfSpan; x <= 240 + halfSpan; x++) {
      const i = (y * w + x) * 3;
      whiteTri[i] = 155;
      whiteTri[i + 1] = 155;
      whiteTri[i + 2] = 155;
    }
  }
  const whiteTriPng = await sharp(whiteTri, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const whiteTriOut = await cropPageFigure(whiteTriPng, [0, 0, 1000, 1000], { paddingRatio: 0 });
  expect(whiteTriOut).not.toBeNull();
  const whiteTriRaw = await sharp(whiteTriOut!).raw().toBuffer({ resolveWithObject: true });
  const wtCenter = (240 * whiteTriRaw.info.width + 240) * 3;
  expect(whiteTriRaw.data[wtCenter]).toBeLessThan(175);
  expect(whiteTriRaw.data[wtCenter]).toBeGreaterThan(135);

  // 3) 带黄灰阴影的拍照几何图含大块灰色阴影三角形：阴影纸底提白 > 244，而灰阴影三角形内部保持灰阶不漂白
  const shadowTri = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const t = (x / w + y / h) * 0.5;
      shadowTri[i] = Math.round(226 - 50 * t);
      shadowTri[i + 1] = Math.round(218 - 50 * t);
      shadowTri[i + 2] = Math.round(196 - 48 * t);
    }
  }
  for (let y = 120; y < 300; y++) {
    const halfSpan = Math.floor(((y - 120) / 180) * 120);
    for (let x = 240 - halfSpan; x <= 240 + halfSpan; x++) {
      const i = (y * w + x) * 3;
      shadowTri[i] = 148;
      shadowTri[i + 1] = 148;
      shadowTri[i + 2] = 148;
    }
  }
  const shadowTriPng = await sharp(shadowTri, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const shadowTriOut = await cropPageFigure(shadowTriPng, [0, 0, 1000, 1000], { paddingRatio: 0 });
  expect(shadowTriOut).not.toBeNull();
  const shadowTriRaw = await sharp(shadowTriOut!).raw().toBuffer({ resolveWithObject: true });
  const cornerIdx = (380 * shadowTriRaw.info.width + 440) * 3;
  expect(
    Math.min(shadowTriRaw.data[cornerIdx], shadowTriRaw.data[cornerIdx + 1], shadowTriRaw.data[cornerIdx + 2]),
  ).toBeGreaterThan(244);
  const stCenter = (240 * shadowTriRaw.info.width + 240) * 3;
  const stLuma =
    0.299 * shadowTriRaw.data[stCenter] +
    0.587 * shadowTriRaw.data[stCenter + 1] +
    0.114 * shadowTriRaw.data[stCenter + 2];
  expect(stLuma).toBeLessThan(222);
});

it('PR3 2D answer slicing: pads >=18px, merges overlapping same-page regions, stacks multi-region WebP and preserves colored ink', async () => {
  // 1) computeAnswerSliceRect enforces >= 18px safety padding on each side (clamped to bounds)
  const rect = computeAnswerSliceRect(1000, 1000, [200, 200, 400, 300]);
  expect(rect).not.toBeNull();
  expect(rect!.left).toBeLessThanOrEqual(182);
  expect(rect!.top).toBeLessThanOrEqual(182);
  expect(rect!.left + rect!.width).toBeGreaterThanOrEqual(418);
  expect(rect!.top + rect!.height).toBeGreaterThanOrEqual(318);

  // 2) mergeOverlappingAnswerRegions merges heavily overlapping same-page regions and keeps distinct ones
  const merged = mergeOverlappingAnswerRegions([
    { page: 1, bbox: [100, 100, 500, 300], kind: 'work' },
    { page: 1, bbox: [120, 120, 520, 310], kind: 'annotated_figure' },
    { page: 1, bbox: [100, 600, 500, 850], kind: 'work' },
    { page: 2, bbox: [100, 100, 500, 300], kind: 'work' },
  ]);
  expect(merged).toHaveLength(3);
  expect(merged[0]).toMatchObject({ page: 1, bbox: [100, 100, 520, 310] });
  expect(merged[1]).toMatchObject({ page: 1, bbox: [100, 600, 500, 850] });
  expect(merged[2]).toMatchObject({ page: 2, bbox: [100, 100, 500, 300] });

  // 3) cropAnswerRegionsSlice preserves red/blue pen ink (no binarization) and stacks 2 regions into compact WebP
  const w = 800;
  const h = 1000;
  const rawPage = Buffer.alloc(w * h * 3, 255);
  // Draw a vivid red auxiliary mark in upper region (y=180..240, x=240..360)
  for (let y = 180; y < 240; y++) {
    for (let x = 240; x < 360; x++) {
      const i = (y * w + x) * 3;
      rawPage[i] = 220;
      rawPage[i + 1] = 30;
      rawPage[i + 2] = 30;
    }
  }
  const pagePng = await sharp(rawPage, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

  const stacked = await cropAnswerRegionsSlice(
    async (p) => (p === 1 ? pagePng : null),
    [
      { page: 1, bbox: [200, 140, 600, 300], kind: 'annotated_figure' },
      { page: 1, bbox: [100, 620, 700, 820], kind: 'work' },
    ],
  );
  expect(stacked).not.toBeNull();
  const meta = await sharp(stacked!).metadata();
  expect(meta.format).toBe('webp');
  expect(meta.width!).toBeLessThanOrEqual(1400);
  // Stacked height should include both crops plus 8px separator
  expect(meta.height!).toBeGreaterThan(360);

  // Verify red ink is preserved in the upper region (not bleached or binarized to monochrome)
  const decoded = await sharp(stacked!).raw().toBuffer({ resolveWithObject: true });
  let redPixels = 0;
  for (let i = 0; i < decoded.data.length; i += decoded.info.channels) {
    if (decoded.data[i] > 180 && decoded.data[i + 1] < 80 && decoded.data[i + 2] < 80) {
      redPixels++;
    }
  }
  expect(redPixels).toBeGreaterThan(500);

  // 4) anchorY fallback when regions is empty
  const fallback = await cropAnswerRegionsSlice(
    async (p) => (p === 1 ? pagePng : null),
    [],
    { page: 1, anchorY: 220 },
  );
  expect(fallback).not.toBeNull();
  expect((await sharp(fallback!).metadata()).format).toBe('webp');
});

it('cropAnswerRegionsSlice scales ultra-tall 18000px single & stacked slices below WebP 16383px limit', async () => {
  // 单块超高 200x18000 条形页图（超过 WebP 16383px 硬上限）
  const ultraTallPage = await sharp({
    create: { width: 200, height: 18000, channels: 3, background: { r: 250, g: 248, b: 242 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  const singleWebp = await cropAnswerRegionsSlice(
    async () => ultraTallPage,
    [{ page: 1, bbox: [0, 0, 1000, 1000], kind: 'work' }],
    { paddingRatio: 0, minPadPx: 0 },
  );
  expect(singleWebp).not.toBeNull();
  const singleMeta = await sharp(singleWebp!).metadata();
  expect(singleMeta.format).toBe('webp');
  expect(singleMeta.height!).toBeLessThanOrEqual(16383);
  expect(singleMeta.height!).toBeGreaterThan(1000);

  // 多块拼接后总高度超过 16383px（两块 9000px 纵向拼接 = 18008px）
  const tall9kPage = await sharp({
    create: { width: 200, height: 9000, channels: 3, background: { r: 245, g: 250, b: 255 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const stackedWebp = await cropAnswerRegionsSlice(
    async (p) => (p === 1 || p === 2 ? tall9kPage : null),
    [
      { page: 1, bbox: [0, 0, 1000, 1000], kind: 'work' },
      { page: 2, bbox: [0, 0, 1000, 1000], kind: 'work' },
    ],
    { paddingRatio: 0, minPadPx: 0 },
  );
  expect(stackedWebp).not.toBeNull();
  const stackedMeta = await sharp(stackedWebp!).metadata();
  expect(stackedMeta.format).toBe('webp');
  expect(stackedMeta.height!).toBeLessThanOrEqual(16383);
  expect(stackedMeta.height!).toBeGreaterThan(1000);
});

it('transcodeRasterForLatex normalizes EXIF Orientation and CMYK->sRGB on JPEG while keeping clean sRGB PNG lossless', async () => {
  // 1. Clean unrotated sRGB PNG passes through losslessly
  const cleanPng = await sharp({
    create: { width: 32, height: 24, channels: 3, background: { r: 240, g: 245, b: 255 } },
  })
    .png()
    .toBuffer();
  const cleanOut = await transcodeRasterForLatex(cleanPng);
  expect(cleanOut.ext).toBe('png');
  expect(cleanOut.buffer).toBe(cleanPng);

  // 2. Phone-captured JPEG with EXIF Orientation=6 (90° CW): raw 40x20 must become upright 20x40 with no EXIF rotation tag
  const rotatedJpg = await sharp({
    create: { width: 40, height: 20, channels: 3, background: { r: 20, g: 80, b: 200 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();
  const rawRotMeta = await sharp(rotatedJpg).metadata();
  expect(rawRotMeta.orientation).toBe(6);

  const fixedRot = await transcodeRasterForLatex(rotatedJpg);
  expect(fixedRot.ext).toBe('jpg');
  expect(fixedRot.mime).toBe('image/jpeg');
  const fixedRotMeta = await sharp(fixedRot.buffer).metadata();
  expect(fixedRotMeta.width).toBe(20);
  expect(fixedRotMeta.height).toBe(40);
  expect(fixedRotMeta.orientation === undefined || fixedRotMeta.orientation === 1).toBe(true);

  // 3. CMYK JPEG must be converted to sRGB for XeLaTeX compatibility
  const cmykJpg = await sharp({
    create: { width: 30, height: 30, channels: 3, background: { r: 200, g: 50, b: 30 } },
  })
    .toColorspace('cmyk')
    .jpeg({ quality: 90 })
    .toBuffer();
  const rawCmykMeta = await sharp(cmykJpg).metadata();
  expect(rawCmykMeta.space).toBe('cmyk');

  const fixedCmyk = await transcodeRasterForLatex(cmykJpg);
  expect(fixedCmyk.ext).toBe('jpg');
  const fixedCmykMeta = await sharp(fixedCmyk.buffer).metadata();
  expect(fixedCmykMeta.space).toBe('srgb');
});
