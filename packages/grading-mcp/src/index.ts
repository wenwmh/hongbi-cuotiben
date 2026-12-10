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

/**
 * 高清原图配图裁剪默认保底：
 * - 读取真实像素宽高并加约 2% 安全留白，过小或损坏安全返回 null，绝不拖垮整卷批改/提取；
 * - 铺白底、最长边不超过 1280px（绝不插值放大）、输出 quality=88 mozjpeg 高清 JPEG。
 */
export async function cropPageFigure(
  pageBuf: Buffer,
  bbox: FigureBbox,
): Promise<Buffer | null> {
  if (!Buffer.isBuffer(pageBuf) || pageBuf.length === 0) return null;
  const parsed = figureBbox.safeParse(bbox);
  if (!parsed.success) return null;
  try {
    const meta = await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
    const { width: w, height: h } = getOrientedDimensions(meta);
    const rect = computeFigureCropRect(w, h, parsed.data);
    if (!rect) return null;
    return await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
      .rotate()
      .extract(rect)
      .flatten({ background: '#ffffff' })
      .resize({
        width: 1280,
        height: 1280,
        fit: 'inside',
        withoutEnlargement: true,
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
