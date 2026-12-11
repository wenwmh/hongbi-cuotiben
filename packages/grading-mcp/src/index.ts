import sharp from 'sharp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { figureBbox, toolInputs } from '@hongbi/schema';
import type { FigureBbox } from '@hongbi/schema';
import type { PyToolsClient } from '@hongbi/grading-core';

export interface ToolContext {
  /** Host resolves only pages belonging to the current document/window. */
  readPage(page: number, signal?: AbortSignal): Promise<Buffer>;
  py: Pick<PyToolsClient, 'equivalence' | 'sympy'> & Partial<Pick<PyToolsClient, 'stepChain'>>;
}
export type ToolResult =
  { type: 'image'; mimeType: 'image/jpeg'; data: string } | { type: 'text'; text: string };
export const descriptions = {
  crop_and_zoom:
    'Read a detail on a student page. bbox is [left,top,right,bottom] in 0–1000 page coordinates.',
  verify_math: 'Compare two mathematical expressions with SymPy.',
  verify_step_chain:
    'Verify an ordered chain of 2–20 student algebraic/equation derivation steps with SymPy. from_index/to_index are zero-based; first_error_index is the 1-based target step of the first non-equivalent transition.',
  run_python_math: 'Evaluate a restricted mathematical Python script in the SymPy sandbox.',
};
export interface NormalizeVisionImageOptions {
  maxEdge: number;
  quality?: number;
}

export interface NormalizedVisionImage {
  data: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  bytes: number;
}

export const MAX_SHARP_INPUT_PIXELS = 220_000_000;

function getOrientedDimensions(meta: sharp.Metadata): { width: number; height: number } {
  const auto = meta.autoOrient;
  if (auto && auto.width > 0 && auto.height > 0) {
    return { width: auto.width, height: auto.height };
  }
  const rawW = meta.width ?? 0;
  const rawH = meta.height ?? 0;
  if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8) {
    return { width: rawH, height: rawW };
  }
  return { width: rawW, height: rawH };
}

/**
 * 通用视觉图片规范化工具：
 * - 自动按 EXIF 旋转扶正并铺白底去透明通道；
 * - 严格保持比例缩小至长边 <= maxEdge，绝不插值放大低分图；
 * - 统一编码为标准 JPEG，返回 base64 与最终尺寸/字节数。
 */
export async function normalizeVisionImage(
  buffer: Buffer,
  options: NormalizeVisionImageOptions,
): Promise<NormalizedVisionImage> {
  const maxEdge = Math.max(1, Math.trunc(options.maxEdge));
  const quality = Math.max(1, Math.min(100, Math.trunc(options.quality ?? 82)));
  const { data, info } = await sharp(buffer, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer({ resolveWithObject: true });
  return {
    data: data.toString('base64'),
    mimeType: 'image/jpeg',
    width: info.width,
    height: info.height,
    bytes: data.length,
  };
}

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 将 0..1000 归一化坐标 [x1, y1, x2, y2] 换算为像素矩形，四周自动增加约 2% 安全留白并严格 clamp 到页面边界。
 * 若裁剪区小于 24x24px 或参数不合法则返回 null。
 */
export function computeFigureCropRect(
  pageWidth: number,
  pageHeight: number,
  bbox: FigureBbox,
): CropRect | null {
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth < 24 || pageHeight < 24) {
    return null;
  }
  const parsed = figureBbox.safeParse(bbox);
  if (!parsed.success) return null;
  const [x1, y1, x2, y2] = parsed.data;
  const padX = Math.round(pageWidth * 0.02);
  const padY = Math.round(pageHeight * 0.02);
  const left = Math.max(0, Math.min(pageWidth - 1, Math.floor((x1 * pageWidth) / 1000) - padX));
  const top = Math.max(0, Math.min(pageHeight - 1, Math.floor((y1 * pageHeight) / 1000) - padY));
  const right = Math.max(left, Math.min(pageWidth, Math.ceil((x2 * pageWidth) / 1000) + padX));
  const bottom = Math.max(top, Math.min(pageHeight, Math.ceil((y2 * pageHeight) / 1000) + padY));
  const width = right - left;
  const height = bottom - top;
  if (width < 24 || height < 24) return null;
  return { left, top, width, height };
}

export interface CropPageFigureOptions {
  /** 是否默认对裁剪出的配图做快速局部纸底光照归一化净底（默认 true；纯白电子页自动直通） */
  cleanBackground?: boolean;
}

function histogramPercentile(hist: Uint32Array, count: number, pct: number): number {
  const target = Math.max(1, Math.ceil(count * pct));
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

/**
 * 纯内存、零外部依赖的快速局部背景光照归一化：
 * - 分块统计高分位纸面底色（跳过高饱和彩笔与深墨像素），双线性平滑插值估算局部光照场 bg；
 * - 若整块原图本身已是纯白电子 PDF（各网格纸底 >= 250）或非白纸场景（如纯色测试块/深色实景图）则无损直通返回 null；
 * - 对灰暗/发黄阴影底做柔和光照除法并平滑推白浅灰残底，同时完整保留浅灰铅笔线与彩色批注。
 */
function cleanFigureBackgroundRgb(rgb: Buffer, width: number, height: number): Buffer | null {
  if (width < 16 || height < 16 || rgb.length < width * height * 3) return null;

  const gridX = Math.max(2, Math.min(20, Math.round(width / 48)));
  const gridY = Math.max(2, Math.min(20, Math.round(height / 48)));
  const cellCount = gridX * gridY;
  const cellR = new Float32Array(cellCount);
  const cellG = new Float32Array(cellCount);
  const cellB = new Float32Array(cellCount);
  const cellValid = new Uint8Array(cellCount);

  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);

  let validCells = 0;
  let totalSampled = 0;
  let totalPaper = 0;
  let sumValidR = 0;
  let sumValidG = 0;
  let sumValidB = 0;

  for (let gy = 0; gy < gridY; gy++) {
    const y0 = Math.floor((gy * height) / gridY);
    const y1 = Math.floor(((gy + 1) * height) / gridY);
    for (let gx = 0; gx < gridX; gx++) {
      const x0 = Math.floor((gx * width) / gridX);
      const x1 = Math.floor(((gx + 1) * width) / gridX);
      histR.fill(0);
      histG.fill(0);
      histB.fill(0);
      let cellSamples = 0;
      let paperCount = 0;

      for (let y = y0; y < y1; y += 2) {
        const rowOff = y * width * 3;
        for (let x = x0; x < x1; x += 2) {
          const i = rowOff + x * 3;
          const r = rgb[i];
          const g = rgb[i + 1];
          const b = rgb[i + 2];
          cellSamples++;
          const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
          const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
          const chroma = maxC - minC;
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          if (luma >= 95 && chroma <= 68) {
            histR[r]++;
            histG[g]++;
            histB[b]++;
            paperCount++;
          }
        }
      }

      totalSampled += cellSamples;
      totalPaper += paperCount;
      const idx = gy * gridX + gx;
      if (paperCount >= Math.max(4, Math.floor(cellSamples * 0.2))) {
        const br = histogramPercentile(histR, paperCount, 0.9);
        const bg = histogramPercentile(histG, paperCount, 0.9);
        const bb = histogramPercentile(histB, paperCount, 0.9);
        cellR[idx] = br;
        cellG[idx] = bg;
        cellB[idx] = bb;
        cellValid[idx] = 1;
        validCells++;
        sumValidR += br;
        sumValidG += bg;
        sumValidB += bb;
      }
    }
  }

  // 非白纸背景（如纯色块或深色实景图）直通不改像素
  if (validCells === 0 || totalPaper < totalSampled * 0.25) return null;

  const avgR = sumValidR / validCells;
  const avgG = sumValidG / validCells;
  const avgB = sumValidB / validCells;

  // 补齐偶发被大块深色图形占满的局部网格
  if (validCells < cellCount) {
    for (let gy = 0; gy < gridY; gy++) {
      for (let gx = 0; gx < gridX; gx++) {
        const idx = gy * gridX + gx;
        if (cellValid[idx]) continue;
        let nr = 0;
        let ng = 0;
        let nb = 0;
        let nCnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = gy + dy;
          if (ny < 0 || ny >= gridY) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = gx + dx;
            if (nx < 0 || nx >= gridX) continue;
            const nIdx = ny * gridX + nx;
            if (cellValid[nIdx]) {
              nr += cellR[nIdx];
              ng += cellG[nIdx];
              nb += cellB[nIdx];
              nCnt++;
            }
          }
        }
        if (nCnt > 0) {
          cellR[idx] = nr / nCnt;
          cellG[idx] = ng / nCnt;
          cellB[idx] = nb / nCnt;
        } else {
          cellR[idx] = avgR;
          cellG[idx] = avgG;
          cellB[idx] = avgB;
        }
      }
    }
  }

  // 若整幅配图原本已是纯白电子 PDF（全网纸底均 >= 250），近似恒等无损直通
  let minBg = 255;
  for (let i = 0; i < cellCount; i++) {
    if (cellR[i] < minBg) minBg = cellR[i];
    if (cellG[i] < minBg) minBg = cellG[i];
    if (cellB[i] < minBg) minBg = cellB[i];
  }
  if (minBg >= 250) return null;

  // 3×3 空间平滑粗网格光照场，避免块边界接缝
  const smoothR = new Float32Array(cellCount);
  const smoothG = new Float32Array(cellCount);
  const smoothB = new Float32Array(cellCount);
  for (let gy = 0; gy < gridY; gy++) {
    for (let gx = 0; gx < gridX; gx++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wSum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.max(0, Math.min(gridY - 1, gy + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(gridX - 1, gx + dx));
          const wt = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
          const nIdx = ny * gridX + nx;
          sr += cellR[nIdx] * wt;
          sg += cellG[nIdx] * wt;
          sb += cellB[nIdx] * wt;
          wSum += wt;
        }
      }
      const idx = gy * gridX + gx;
      smoothR[idx] = Math.max(32, sr / wSum);
      smoothG[idx] = Math.max(32, sg / wSum);
      smoothB[idx] = Math.max(32, sb / wSum);
    }
  }

  // 预计算列方向插值权重，加速全图逐像素光照除法
  const x0Arr = new Int32Array(width);
  const x1Arr = new Int32Array(width);
  const txArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const fx = Math.max(0, Math.min(gridX - 1, ((x + 0.5) * gridX) / width - 0.5));
    const ix0 = Math.floor(fx);
    const ix1 = Math.min(gridX - 1, ix0 + 1);
    x0Arr[x] = ix0;
    x1Arr[x] = ix1;
    txArr[x] = fx - ix0;
  }

  const out = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    const fy = Math.max(0, Math.min(gridY - 1, ((y + 0.5) * gridY) / height - 0.5));
    const iy0 = Math.floor(fy);
    const iy1 = Math.min(gridY - 1, iy0 + 1);
    const ty = fy - iy0;
    const oneMinusTy = 1 - ty;
    const row0 = iy0 * gridX;
    const row1 = iy1 * gridX;
    const rowOff = y * width * 3;

    for (let x = 0; x < width; x++) {
      const ix0 = x0Arr[x];
      const ix1 = x1Arr[x];
      const tx = txArr[x];
      const oneMinusTx = 1 - tx;

      const i00 = row0 + ix0;
      const i10 = row0 + ix1;
      const i01 = row1 + ix0;
      const i11 = row1 + ix1;

      const w00 = oneMinusTx * oneMinusTy;
      const w10 = tx * oneMinusTy;
      const w01 = oneMinusTx * ty;
      const w11 = tx * ty;

      const bgR = smoothR[i00] * w00 + smoothR[i10] * w10 + smoothR[i01] * w01 + smoothR[i11] * w11;
      const bgG = smoothG[i00] * w00 + smoothG[i10] * w10 + smoothG[i01] * w01 + smoothG[i11] * w11;
      const bgB = smoothB[i00] * w00 + smoothB[i10] * w10 + smoothB[i01] * w01 + smoothB[i11] * w11;

      const p = rowOff + x * 3;
      let nr = (rgb[p] * 255) / bgR;
      let ng = (rgb[p + 1] * 255) / bgG;
      let nb = (rgb[p + 2] * 255) / bgB;
      if (nr > 255) nr = 255;
      if (ng > 255) ng = 255;
      if (nb > 255) nb = 255;

      const luma = 0.299 * nr + 0.587 * ng + 0.114 * nb;
      if (luma > 232) {
        const maxC = nr >= ng ? (nr >= nb ? nr : nb) : ng >= nb ? ng : nb;
        const minC = nr <= ng ? (nr <= nb ? nr : nb) : ng <= nb ? ng : nb;
        const chroma = maxC - minC;
        if (chroma < 22) {
          const wt = luma >= 246 ? 1 : (luma - 232) / 14;
          const ct = chroma <= 14 ? 1 : (22 - chroma) / 8;
          const alpha = wt * ct;
          nr += (255 - nr) * alpha;
          ng += (255 - ng) * alpha;
          nb += (255 - nb) * alpha;
        }
      }

      out[p] = nr >= 254.5 ? 255 : Math.round(nr);
      out[p + 1] = ng >= 254.5 ? 255 : Math.round(ng);
      out[p + 2] = nb >= 254.5 ? 255 : Math.round(nb);
    }
  }
  return out;
}

/**
 * 高清原图配图裁剪默认保底：
 * - 读取真实像素宽高并加约 2% 安全留白，过小或损坏安全返回 null，绝不拖垮整卷批改/提取；
 * - 铺白底、最长边不超过 1280px（绝不插值放大）、默认内置快速局部纸底净底（纯白电子页自动无损直通）；
 * - 输出 quality=88 mozjpeg 高清 JPEG。
 */
export async function cropPageFigure(
  pageBuf: Buffer,
  bbox: FigureBbox,
  options?: CropPageFigureOptions,
): Promise<Buffer | null> {
  if (!Buffer.isBuffer(pageBuf) || pageBuf.length === 0) return null;
  const parsed = figureBbox.safeParse(bbox);
  if (!parsed.success) return null;
  const cleanBackground = options?.cleanBackground ?? true;
  try {
    const meta = await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
    const { width: w, height: h } = getOrientedDimensions(meta);
    const rect = computeFigureCropRect(w, h, parsed.data);
    if (!rect) return null;
    const basePipeline = sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
      .rotate()
      .extract(rect)
      .flatten({ background: '#ffffff' })
      .resize({
        width: 1280,
        height: 1280,
        fit: 'inside',
        withoutEnlargement: true,
      });

    if (!cleanBackground) {
      return await basePipeline.jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    }

    const { data: rawRgb, info } = await basePipeline
      .removeAlpha()
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });

    const cleaned =
      info.channels === 3 ? cleanFigureBackgroundRgb(rawRgb, info.width, info.height) : null;
    return await sharp(cleaned ?? rawRgb, {
      raw: { width: info.width, height: info.height, channels: info.channels },
    })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

export async function executeTool(
  ctx: ToolContext,
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  if (name === 'crop_and_zoom') {
    const {
      page,
      bbox: [x, y, r, b],
      scale: _compatScale = 2,
    } = toolInputs.crop_and_zoom.parse(args);
    void _compatScale;
    const full = await ctx.readPage(page, signal);
    const meta = await sharp(full, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
    const { width: w, height: h } = getOrientedDimensions(meta);
    if (!w || !h) throw new Error('Invalid page image dimensions');
    const left = Math.min(w - 1, Math.max(0, Math.floor((x * w) / 1000)));
    const top = Math.min(h - 1, Math.max(0, Math.floor((y * h) / 1000)));
    const width = Math.max(1, Math.min(w - left, Math.ceil((r * w) / 1000) - left));
    const height = Math.max(1, Math.min(h - top, Math.ceil((b * h) / 1000) - top));
    const data = await sharp(full, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
      .rotate()
      .extract({ left, top, width, height })
      .flatten({ background: '#ffffff' })
      .resize({
        width: 1280,
        height: 1280,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 82 })
      .toBuffer();
    return { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') };
  }
  if (name === 'verify_math')
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.equivalence(toolInputs.verify_math.parse(args), signal)),
    };
  if (name === 'verify_step_chain') {
    const parsed = toolInputs.verify_step_chain.parse(args);
    if (!ctx.py.stepChain) {
      return {
        type: 'text',
        text: JSON.stringify({
          all_equivalent: null,
          first_error_index: null,
          transitions: [],
          error: 'stepChain tool is unavailable in this runtime',
        }),
      };
    }
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.stepChain(parsed, signal)),
    };
  }
  if (name === 'run_python_math')
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.sympy(toolInputs.run_python_math.parse(args).script, signal)),
    };
  throw new Error('Unknown grading tool');
}
export function createGradingMcp(ctx: ToolContext) {
  const server = new McpServer({ name: 'hongbi-grading', version: '1.0.0' });
  for (const name of Object.keys(toolInputs) as (keyof typeof toolInputs)[]) {
    server.registerTool(
      name,
      { description: descriptions[name], inputSchema: toolInputs[name] },
      async (args: unknown, extra: { signal: AbortSignal }) => ({
        content: [await executeTool(ctx, name, args, extra.signal)],
      }),
    );
  }
  return server;
}
