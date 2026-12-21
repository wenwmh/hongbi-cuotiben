import sharp from 'sharp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { answerRegion, figureBbox, toolInputs } from '@hongbi/schema';
import type { AnswerRegion, FigureBbox } from '@hongbi/schema';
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

export async function readImageDimensions(
  buffer: Buffer,
): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(buffer, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
    const dims = getOrientedDimensions(meta);
    if (dims.width > 0 && dims.height > 0) return dims;
  } catch {
    // ignore corrupt/non-image stubs
  }
  return null;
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

export interface TranscodedLatexRaster {
  buffer: Buffer;
  ext: 'png' | 'jpg';
  mime: 'image/png' | 'image/jpeg';
}

export const EXPORT_FIGURE_MAX_INPUT_PIXELS = 36_000_000;
export const EXPORT_FIGURE_MAX_EDGE = 2400;

const LATEX_SAFE_COLOR_SPACES = new Set(['srgb', 'b-w', 'rgb16', 'grey16']);

/**
 * 将栅格图规范化为 XeLaTeX \includegraphics 原生支持的 PNG / JPEG：
 * - 对所有光栅图（含 JPEG / PNG）检查 EXIF Orientation 旋转标记与色彩空间（如 CMYK）；
 * - 已是无旋转且为 sRGB/灰度的 PNG / JPEG 时零损耗直通；
 * - 含 EXIF 旋转、CMYK 色彩空间或 WebP 等其他格式时，统一经 sharp 自动扶正、转 sRGB、铺白底并限边导出。
 */
export async function transcodeRasterForLatex(buffer: Buffer): Promise<TranscodedLatexRaster> {
  const isPng =
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  const isJpeg =
    buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  if (isPng || isJpeg) {
    let meta: sharp.Metadata | null = null;
    try {
      meta = await sharp(buffer, { limitInputPixels: EXPORT_FIGURE_MAX_INPUT_PIXELS }).metadata();
    } catch {
      meta = null;
    }
    const needsOrientationFix = Boolean(meta?.orientation && meta.orientation !== 1);
    const needsColorFix = Boolean(meta?.space && !LATEX_SAFE_COLOR_SPACES.has(meta.space));
    if (!needsOrientationFix && !needsColorFix) {
      return isPng
        ? { buffer, ext: 'png', mime: 'image/png' }
        : { buffer, ext: 'jpg', mime: 'image/jpeg' };
    }
    const pipeline = sharp(buffer, { limitInputPixels: EXPORT_FIGURE_MAX_INPUT_PIXELS })
      .rotate()
      .toColorspace('srgb')
      .flatten({ background: '#ffffff' })
      .resize({
        width: EXPORT_FIGURE_MAX_EDGE,
        height: EXPORT_FIGURE_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      });
    if (isJpeg) {
      const jpgBuffer = await pipeline.jpeg({ quality: 92 }).toBuffer();
      return { buffer: jpgBuffer, ext: 'jpg', mime: 'image/jpeg' };
    }
    const pngBuffer = await pipeline.png().toBuffer();
    return { buffer: pngBuffer, ext: 'png', mime: 'image/png' };
  }

  const pngBuffer = await sharp(buffer, { limitInputPixels: EXPORT_FIGURE_MAX_INPUT_PIXELS })
    .rotate()
    .toColorspace('srgb')
    .flatten({ background: '#ffffff' })
    .resize({
      width: EXPORT_FIGURE_MAX_EDGE,
      height: EXPORT_FIGURE_MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  return { buffer: pngBuffer, ext: 'png', mime: 'image/png' };
}

/**
 * 将净化后的 SVG 矢量图按安全像素与尺寸上限栅格化为白底 PNG，供 XeLaTeX \includegraphics 直接编译。
 */
export async function rasterizeSvgToPng(svg: string): Promise<Buffer> {
  return sharp(Buffer.from(svg, 'utf8'), {
    density: 200,
    limitInputPixels: EXPORT_FIGURE_MAX_INPUT_PIXELS,
  })
    .flatten({ background: '#ffffff' })
    .resize({
      width: EXPORT_FIGURE_MAX_EDGE,
      height: EXPORT_FIGURE_MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
}

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 将 0..1000 归一化坐标 [x1, y1, x2, y2] 换算为像素矩形，四周按 paddingRatio（默认 2%，手动重框可传 0 实现所见即所得）增加留白并严格 clamp 到页面边界。
 * 若裁剪区小于 24x24px 或参数不合法则返回 null。
 */
export function computeFigureCropRect(
  pageWidth: number,
  pageHeight: number,
  bbox: FigureBbox,
  paddingRatio = 0.02,
): CropRect | null {
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth < 24 || pageHeight < 24) {
    return null;
  }
  const parsed = figureBbox.safeParse(bbox);
  if (!parsed.success) return null;
  const [x1, y1, x2, y2] = parsed.data;
  const safePad = Number.isFinite(paddingRatio) && paddingRatio >= 0 ? Math.min(0.25, paddingRatio) : 0.02;
  const padX = Math.round(pageWidth * safePad);
  const padY = Math.round(pageHeight * safePad);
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
  /** 四周外扩留白比例：AI 自动提取默认 0.02；手动拉框重裁传 0 实现 100% 所见即所得 */
  paddingRatio?: number;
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

/** 求解 3×3 对称正定线性方程组 A * x = b（用于拟合配图粗网格的平滑光照平面 a + b*u + c*v） */
function solve3x3(
  m00: number,
  m01: number,
  m02: number,
  m11: number,
  m12: number,
  m22: number,
  b0: number,
  b1: number,
  b2: number,
): [number, number, number] | null {
  const det =
    m00 * (m11 * m22 - m12 * m12) -
    m01 * (m01 * m22 - m12 * m02) +
    m02 * (m01 * m12 - m11 * m02);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-8) return null;
  const invDet = 1 / det;
  const c00 = (m11 * m22 - m12 * m12) * invDet;
  const c01 = (m02 * m12 - m01 * m22) * invDet;
  const c02 = (m01 * m12 - m02 * m11) * invDet;
  const c11 = (m00 * m22 - m02 * m02) * invDet;
  const c12 = (m01 * m02 - m00 * m12) * invDet;
  const c22 = (m00 * m11 - m01 * m01) * invDet;
  return [
    c00 * b0 + c01 * b1 + c02 * b2,
    c01 * b0 + c11 * b1 + c12 * b2,
    c02 * b0 + c12 * b1 + c22 * b2,
  ];
}

/**
 * 纯内存、零外部依赖的快速局部背景光照归一化：
 * - 先基于外圈边缘与全图低色度（chroma <= 26）像素的 80% 分位判断纯白电子 PDF：三通道均 >= 246 直接零修改直通
 *   （哪怕中央有大块灰色“求阴影面积”三角形或浅蓝条形图也绝不误触发漂白）；
 * - 对带黄灰阴影的真实拍照配图，采用 <= 4×4 粗网格 + 稳健线性光照平面剔除图形内部灰块与彩色填充，
 *   再由周围真实纸底插值生成平滑光照场，同时对彩色像素做保色相高光保护，100% 保住几何阴影、彩柱、铅笔线与红笔。
 */
function cleanFigureBackgroundRgb(rgb: Buffer, width: number, height: number): Buffer | null {
  if (width < 16 || height < 16 || rgb.length < width * height * 3) return null;

  const globalPaperHistR = new Uint32Array(256);
  const globalPaperHistG = new Uint32Array(256);
  const globalPaperHistB = new Uint32Array(256);
  const globalLowChromaHistR = new Uint32Array(256);
  const globalLowChromaHistG = new Uint32Array(256);
  const globalLowChromaHistB = new Uint32Array(256);
  const borderLowChromaHistR = new Uint32Array(256);
  const borderLowChromaHistG = new Uint32Array(256);
  const borderLowChromaHistB = new Uint32Array(256);

  let totalSampled = 0;
  let totalPaper = 0;
  let globalLowChromaCount = 0;
  let borderLowChromaCount = 0;
  const borderX = Math.max(2, Math.floor(width * 0.12));
  const borderY = Math.max(2, Math.floor(height * 0.12));

  for (let y = 0; y < height; y += 2) {
    const isBorderY = y < borderY || y >= height - borderY;
    const rowOff = y * width * 3;
    for (let x = 0; x < width; x += 2) {
      const i = rowOff + x * 3;
      const r = rgb[i];
      const g = rgb[i + 1];
      const b = rgb[i + 2];
      totalSampled++;
      const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
      const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
      const chroma = maxC - minC;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (luma >= 95 && chroma <= 65) {
        globalPaperHistR[r]++;
        globalPaperHistG[g]++;
        globalPaperHistB[b]++;
        totalPaper++;
      }
      if (luma >= 95 && chroma <= 26) {
        globalLowChromaHistR[r]++;
        globalLowChromaHistG[g]++;
        globalLowChromaHistB[b]++;
        globalLowChromaCount++;
        if (isBorderY || x < borderX || x >= width - borderX) {
          borderLowChromaHistR[r]++;
          borderLowChromaHistG[g]++;
          borderLowChromaHistB[b]++;
          borderLowChromaCount++;
        }
      }
    }
  }

  // 非白纸背景（如纯色测试块或深色实景截图）直通不改像素
  if (totalSampled === 0 || totalPaper < totalSampled * 0.25) return null;

  // 纯白电子 PDF 精准直通：外圈边缘与全图低色度（chroma <= 26）的 p80 三通道均 >= 246 时零修改直通
  if (globalLowChromaCount >= 16 && borderLowChromaCount >= 8) {
    const gP80R = histogramPercentile(globalLowChromaHistR, globalLowChromaCount, 0.8);
    const gP80G = histogramPercentile(globalLowChromaHistG, globalLowChromaCount, 0.8);
    const gP80B = histogramPercentile(globalLowChromaHistB, globalLowChromaCount, 0.8);
    const bP80R = histogramPercentile(borderLowChromaHistR, borderLowChromaCount, 0.8);
    const bP80G = histogramPercentile(borderLowChromaHistG, borderLowChromaCount, 0.8);
    const bP80B = histogramPercentile(borderLowChromaHistB, borderLowChromaCount, 0.8);
    if (Math.min(gP80R, gP80G, gP80B) >= 246 && Math.min(bP80R, bP80G, bP80B) >= 246) {
      return null;
    }
  }

  const p85R = histogramPercentile(globalPaperHistR, totalPaper, 0.85);
  const p85G = histogramPercentile(globalPaperHistG, totalPaper, 0.85);
  const p85B = histogramPercentile(globalPaperHistB, totalPaper, 0.85);
  const p85Luma = 0.299 * p85R + 0.587 * p85G + 0.114 * p85B;

  // 粗网格（<= 4×4）估算平滑光照平面，防止把大块几何灰阴影或彩柱误当背景
  const gridX = Math.max(2, Math.min(4, Math.round(width / 120)));
  const gridY = Math.max(2, Math.min(4, Math.round(height / 120)));
  const cellCount = gridX * gridY;
  const cellR = new Float32Array(cellCount);
  const cellG = new Float32Array(cellCount);
  const cellB = new Float32Array(cellCount);
  const cellU = new Float32Array(cellCount);
  const cellV = new Float32Array(cellCount);
  const cellValid = new Uint8Array(cellCount);

  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);

  let validCells = 0;

  for (let gy = 0; gy < gridY; gy++) {
    const y0 = Math.floor((gy * height) / gridY);
    const y1 = Math.floor(((gy + 1) * height) / gridY);
    const vCoord = ((gy + 0.5) / gridY) * 2 - 1;
    for (let gx = 0; gx < gridX; gx++) {
      const x0 = Math.floor((gx * width) / gridX);
      const x1 = Math.floor(((gx + 1) * width) / gridX);
      const uCoord = ((gx + 0.5) / gridX) * 2 - 1;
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
          if (luma >= 95 && chroma <= 42) {
            histR[r]++;
            histG[g]++;
            histB[b]++;
            paperCount++;
          }
        }
      }

      const idx = gy * gridX + gx;
      cellU[idx] = uCoord;
      cellV[idx] = vCoord;
      if (paperCount >= Math.max(4, Math.floor(cellSamples * 0.2))) {
        cellR[idx] = histogramPercentile(histR, paperCount, 0.9);
        cellG[idx] = histogramPercentile(histG, paperCount, 0.9);
        cellB[idx] = histogramPercentile(histB, paperCount, 0.9);
        cellValid[idx] = 1;
        validCells++;
      }
    }
  }

  if (validCells === 0) return null;

  // 稳健线性光照平面拟合（2 轮 IRLS）：剔除亮度比光照平面/全图纸底低超 18 灰阶或色度偏离超 15 的前景填充网格
  const fitPlane = (mask: Uint8Array) => {
    let m00 = 0;
    let m01 = 0;
    let m02 = 0;
    let m11 = 1e-4;
    let m12 = 0;
    let m22 = 1e-4;
    let br0 = 0;
    let br1 = 0;
    let br2 = 0;
    let bg0 = 0;
    let bg1 = 0;
    let bg2 = 0;
    let bb0 = 0;
    let bb1 = 0;
    let bb2 = 0;
    for (let i = 0; i < cellCount; i++) {
      if (!mask[i]) continue;
      const u = cellU[i];
      const v = cellV[i];
      m00 += 1;
      m01 += u;
      m02 += v;
      m11 += u * u;
      m12 += u * v;
      m22 += v * v;
      br0 += cellR[i];
      br1 += u * cellR[i];
      br2 += v * cellR[i];
      bg0 += cellG[i];
      bg1 += u * cellG[i];
      bg2 += v * cellG[i];
      bb0 += cellB[i];
      bb1 += u * cellB[i];
      bb2 += v * cellB[i];
    }
    if (m00 < 3) {
      const cnt = Math.max(1, m00);
      return {
        r: [br0 / cnt, 0, 0] as [number, number, number],
        g: [bg0 / cnt, 0, 0] as [number, number, number],
        b: [bb0 / cnt, 0, 0] as [number, number, number],
      };
    }
    const cr = solve3x3(m00, m01, m02, m11, m12, m22, br0, br1, br2) ?? [br0 / m00, 0, 0];
    const cg = solve3x3(m00, m01, m02, m11, m12, m22, bg0, bg1, bg2) ?? [bg0 / m00, 0, 0];
    const cb = solve3x3(m00, m01, m02, m11, m12, m22, bb0, bb1, bb2) ?? [bb0 / m00, 0, 0];
    return { r: cr, g: cg, b: cb };
  };

  let inlierMask = new Uint8Array(cellValid);
  let plane = fitPlane(inlierMask);
  for (let pass = 0; pass < 2; pass++) {
    const nextMask = new Uint8Array(cellCount);
    let nextCount = 0;
    for (let i = 0; i < cellCount; i++) {
      if (!cellValid[i]) continue;
      const u = cellU[i];
      const v = cellV[i];
      const pr = plane.r[0] + plane.r[1] * u + plane.r[2] * v;
      const pg = plane.g[0] + plane.g[1] * u + plane.g[2] * v;
      const pb = plane.b[0] + plane.b[1] * u + plane.b[2] * v;
      const planeLuma = 0.299 * pr + 0.587 * pg + 0.114 * pb;
      const cLuma = 0.299 * cellR[i] + 0.587 * cellG[i] + 0.114 * cellB[i];
      const refLuma = Math.min(planeLuma, p85Luma);
      const chromaDev = Math.max(
        Math.abs((cellR[i] - cellG[i]) - (pr - pg)),
        Math.abs((cellG[i] - cellB[i]) - (pg - pb)),
        Math.abs((cellR[i] - cellB[i]) - (pr - pb)),
      );
      if (cLuma >= refLuma - 18 && chromaDev <= 15) {
        nextMask[i] = 1;
        nextCount++;
      }
    }
    if (nextCount >= Math.min(3, validCells) && nextCount > 0) {
      inlierMask = nextMask;
      plane = fitPlane(inlierMask);
    } else {
      break;
    }
  }

  // 构造「全局线性光照平面 + 真实纸底平滑残差」：
  // - 平面部分精确外推至图像四边与四角（零边界回拉偏差）；
  // - 残差部分仅在真实纸底网格生效（灰阴影三角形/彩柱等前景网格残差为 0），兼顾曲面暗角与几何灰块保真。
  const inlierFloorR = Math.max(32, p85R * 0.62);
  const inlierFloorG = Math.max(32, p85G * 0.62);
  const inlierFloorB = Math.max(32, p85B * 0.62);

  const residR = new Float32Array(cellCount);
  const residG = new Float32Array(cellCount);
  const residB = new Float32Array(cellCount);
  let minBg = 255;

  for (let i = 0; i < cellCount; i++) {
    const u = cellU[i];
    const v = cellV[i];
    const pr = plane.r[0] + plane.r[1] * u + plane.r[2] * v;
    const pg = plane.g[0] + plane.g[1] * u + plane.g[2] * v;
    const pb = plane.b[0] + plane.b[1] * u + plane.b[2] * v;
    if (inlierMask[i]) {
      residR[i] = Math.max(-20, Math.min(20, cellR[i] - pr));
      residG[i] = Math.max(-20, Math.min(20, cellG[i] - pg));
      residB[i] = Math.max(-20, Math.min(20, cellB[i] - pb));
    }
    const estR = Math.max(inlierFloorR, Math.min(255, pr + residR[i]));
    const estG = Math.max(inlierFloorG, Math.min(255, pg + residG[i]));
    const estB = Math.max(inlierFloorB, Math.min(255, pb + residB[i]));
    if (estR < minBg) minBg = estR;
    if (estG < minBg) minBg = estG;
    if (estB < minBg) minBg = estB;
  }

  // 若纸底本身均已接近纯白（全网纸底 >= 248），无损直通
  if (minBg >= 248) return null;

  // 预计算列方向插值权重与归一化坐标 u
  const x0Arr = new Int32Array(width);
  const x1Arr = new Int32Array(width);
  const txArr = new Float32Array(width);
  const uArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const fx = Math.max(0, Math.min(gridX - 1, ((x + 0.5) * gridX) / width - 0.5));
    const ix0 = Math.floor(fx);
    const ix1 = Math.min(gridX - 1, ix0 + 1);
    x0Arr[x] = ix0;
    x1Arr[x] = ix1;
    txArr[x] = fx - ix0;
    uArr[x] = ((x + 0.5) / width) * 2 - 1;
  }

  const out = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    const fy = Math.max(0, Math.min(gridY - 1, ((y + 0.5) * gridY) / height - 0.5));
    const iy0 = Math.floor(fy);
    const iy1 = Math.min(gridY - 1, iy0 + 1);
    const ty = fy - iy0;
    const oneMinusTy = 1 - ty;
    const vCoord = ((y + 0.5) / height) * 2 - 1;
    const planeRBase = plane.r[0] + plane.r[2] * vCoord;
    const planeGBase = plane.g[0] + plane.g[2] * vCoord;
    const planeBBase = plane.b[0] + plane.b[2] * vCoord;
    const row0 = iy0 * gridX;
    const row1 = iy1 * gridX;
    const rowOff = y * width * 3;

    for (let x = 0; x < width; x++) {
      const ix0 = x0Arr[x];
      const ix1 = x1Arr[x];
      const tx = txArr[x];
      const oneMinusTx = 1 - tx;
      const uCoord = uArr[x];

      const i00 = row0 + ix0;
      const i10 = row0 + ix1;
      const i01 = row1 + ix0;
      const i11 = row1 + ix1;

      const w00 = oneMinusTx * oneMinusTy;
      const w10 = tx * oneMinusTy;
      const w01 = oneMinusTx * ty;
      const w11 = tx * ty;

      const rrOff = residR[i00] * w00 + residR[i10] * w10 + residR[i01] * w01 + residR[i11] * w11;
      const rgOff = residG[i00] * w00 + residG[i10] * w10 + residG[i01] * w01 + residG[i11] * w11;
      const rbOff = residB[i00] * w00 + residB[i10] * w10 + residB[i01] * w01 + residB[i11] * w11;

      const bgR = Math.max(inlierFloorR, Math.min(255, planeRBase + plane.r[1] * uCoord + rrOff));
      const bgG = Math.max(inlierFloorG, Math.min(255, planeGBase + plane.g[1] * uCoord + rgOff));
      const bgB = Math.max(inlierFloorB, Math.min(255, planeBBase + plane.b[1] * uCoord + rbOff));

      const p = rowOff + x * 3;
      const sr = rgb[p];
      const sg = rgb[p + 1];
      const sb = rgb[p + 2];
      const oMax = sr >= sg ? (sr >= sb ? sr : sb) : sg >= sb ? sg : sb;
      const oMin = sr <= sg ? (sr <= sb ? sr : sb) : sg <= sb ? sg : sb;
      const origChroma = oMax - oMin;

      let rr = sr / bgR;
      let rg = sg / bgG;
      let rb = sb / bgB;
      if (origChroma > 26) {
        const maxR = rr >= rg ? (rr >= rb ? rr : rb) : rg >= rb ? rg : rb;
        if (maxR > 1) {
          const cw = origChroma >= 40 ? 1 : (origChroma - 26) / 14;
          const invScale = 1 / (1 + cw * (maxR - 1));
          rr *= invScale;
          rg *= invScale;
          rb *= invScale;
        }
      }
      let nr = rr >= 1 ? 255 : rr * 255;
      let ng = rg >= 1 ? 255 : rg * 255;
      let nb = rb >= 1 ? 255 : rb * 255;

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
  const paddingRatio = options?.paddingRatio ?? 0.02;
  try {
    const meta = await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
    const { width: w, height: h } = getOrientedDimensions(meta);
    const rect = computeFigureCropRect(w, h, parsed.data, paddingRatio);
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

export interface CropAnswerSliceOptions {
  /** 当 regions 为空时回退用的旧版纵坐标 anchorY (0..1000) */
  anchorY?: number | null;
  /** 当 regions 为空时回退用的页码（默认 1） */
  page?: number;
  /** 若指定则仅裁切第 regionIndex 块（0-based） */
  regionIndex?: number;
  /** 单方向安全留白外扩比例（默认 0.055，即 5.5%） */
  paddingRatio?: number;
  /** 单方向最小留白像素数（默认 18px；手动精确重框可传 0） */
  minPadPx?: number;
  /** 输出切片最大宽度（默认 1400px） */
  maxWidth?: number;
  /** WebP 压缩质量（默认 80） */
  quality?: number;
  /** 最多拼接的作答区域块数（默认 3） */
  maxRegions?: number;
}

const DEFAULT_SLICE_PADDING_RATIO = 0.055;
const DEFAULT_SLICE_MIN_PAD_PX = 18;
const DEFAULT_SLICE_MAX_WIDTH = 1400;
const DEFAULT_SLICE_QUALITY = 80;
const DEFAULT_SLICE_MAX_REGIONS = 3;
const SLICE_SEPARATOR_PX = 8;
const SLICE_SEPARATOR_BG = { r: 226, g: 232, b: 240, alpha: 1 } as const;

function bboxOverlapMetrics(a: FigureBbox, b: FigureBbox): { iou: number; minOverlap: number } {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return { iou: 0, minOverlap: 0 };
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  const union = areaA + areaB - inter;
  return {
    iou: union > 0 ? inter / union : 0,
    minOverlap: inter / Math.min(areaA, areaB),
  };
}

/**
 * 合并同一页上高重叠度的 2D 作答区域，避免同一块手写过程或辅助线图被重复裁切拼接。
 */
export function mergeOverlappingAnswerRegions(
  regions: readonly AnswerRegion[],
  maxRegions = DEFAULT_SLICE_MAX_REGIONS,
): AnswerRegion[] {
  const merged: AnswerRegion[] = [];
  for (const raw of regions) {
    const parsed = answerRegion.safeParse(raw);
    if (!parsed.success) continue;
    let current: AnswerRegion = {
      page: parsed.data.page,
      bbox: [...parsed.data.bbox] as FigureBbox,
      kind: parsed.data.kind,
    };
    let mergedIntoExisting = true;
    while (mergedIntoExisting) {
      mergedIntoExisting = false;
      for (let i = 0; i < merged.length; i++) {
        const prev = merged[i];
        if (prev.page !== current.page) continue;
        const { iou, minOverlap } = bboxOverlapMetrics(prev.bbox, current.bbox);
        if (iou >= 0.35 || minOverlap >= 0.55) {
          current = {
            page: prev.page,
            bbox: [
              Math.min(prev.bbox[0], current.bbox[0]),
              Math.min(prev.bbox[1], current.bbox[1]),
              Math.max(prev.bbox[2], current.bbox[2]),
              Math.max(prev.bbox[3], current.bbox[3]),
            ],
            kind: prev.kind === 'annotated_figure' || current.kind === 'annotated_figure'
              ? 'annotated_figure'
              : 'work',
          };
          merged.splice(i, 1);
          mergedIntoExisting = true;
          break;
        }
      }
    }
    merged.push(current);
  }
  return merged.slice(0, Math.max(1, Math.trunc(maxRegions)));
}

/**
 * 将 0..1000 归一化作答区域换算为带外扩安全留白的像素裁剪矩形（四个方向外扩 5%~6% 且至少 minPadPx）。
 */
export function computeAnswerSliceRect(
  pageWidth: number,
  pageHeight: number,
  bbox: FigureBbox,
  paddingRatio = DEFAULT_SLICE_PADDING_RATIO,
  minPadPx = DEFAULT_SLICE_MIN_PAD_PX,
): CropRect | null {
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth < 16 || pageHeight < 16) {
    return null;
  }
  const parsed = figureBbox.safeParse(bbox);
  if (!parsed.success) return null;
  const [x1, y1, x2, y2] = parsed.data;
  const safeRatio =
    Number.isFinite(paddingRatio) && paddingRatio >= 0 ? Math.min(0.25, paddingRatio) : DEFAULT_SLICE_PADDING_RATIO;
  const safeMinPad = Number.isFinite(minPadPx) && minPadPx >= 0 ? Math.round(minPadPx) : DEFAULT_SLICE_MIN_PAD_PX;
  const rawLeft = Math.floor((x1 * pageWidth) / 1000);
  const rawTop = Math.floor((y1 * pageHeight) / 1000);
  const rawRight = Math.ceil((x2 * pageWidth) / 1000);
  const rawBottom = Math.ceil((y2 * pageHeight) / 1000);
  const boxW = Math.max(1, rawRight - rawLeft);
  const boxH = Math.max(1, rawBottom - rawTop);
  const padX = safeRatio === 0 && safeMinPad === 0 ? 0 : Math.max(safeMinPad, Math.round(boxW * safeRatio));
  const padY = safeRatio === 0 && safeMinPad === 0 ? 0 : Math.max(safeMinPad, Math.round(boxH * safeRatio));
  const left = Math.max(0, Math.min(pageWidth - 1, rawLeft - padX));
  const top = Math.max(0, Math.min(pageHeight - 1, rawTop - padY));
  const right = Math.max(left, Math.min(pageWidth, rawRight + padX));
  const bottom = Math.max(top, Math.min(pageHeight, rawBottom + padY));
  const width = right - left;
  const height = bottom - top;
  if (width < 16 || height < 16) return null;
  return { left, top, width, height };
}

/**
 * 基于 sharp 的学生作答 2D 原卷切片引擎：
 * - 不做激进二值化去色，完整保留铅笔辅助线、蓝黑钢笔推导与红笔批改/涂改痕迹；
 * - 支持空 regions 时按 anchorY 自动合成回退框，支持同页高重叠区域合并及多块（最多 3 块）8px 浅冷灰分隔带纵向拼接；
 * - 统一限制最大宽度 1400px，输出紧凑 WebP（quality 80）。
 */
export async function cropAnswerRegionsSlice(
  getPageBuf: (page: number) => Promise<Buffer | null>,
  regions: readonly AnswerRegion[],
  options?: CropAnswerSliceOptions,
): Promise<Buffer | null> {
  const maxWidth = Math.max(64, Math.trunc(options?.maxWidth ?? DEFAULT_SLICE_MAX_WIDTH));
  const quality = Math.max(1, Math.min(100, Math.trunc(options?.quality ?? DEFAULT_SLICE_QUALITY)));
  const paddingRatio = options?.paddingRatio ?? DEFAULT_SLICE_PADDING_RATIO;
  const minPadPx = options?.minPadPx ?? DEFAULT_SLICE_MIN_PAD_PX;
  const maxRegions = Math.max(1, Math.trunc(options?.maxRegions ?? DEFAULT_SLICE_MAX_REGIONS));

  let effectiveRegions: AnswerRegion[];
  if (options?.regionIndex !== undefined) {
    const picked = regions[options.regionIndex];
    if (!picked) return null;
    const parsed = answerRegion.safeParse(picked);
    if (!parsed.success) return null;
    effectiveRegions = [parsed.data];
  } else if (regions.length > 0) {
    effectiveRegions = mergeOverlappingAnswerRegions(regions, maxRegions);
  } else if (options?.anchorY !== null && options?.anchorY !== undefined && Number.isFinite(options.anchorY)) {
    const safePage = Math.max(1, Math.min(200, Math.trunc(options.page ?? 1)));
    const yCenter = Math.max(0, Math.min(1000, options.anchorY));
    let y1 = Math.max(0, Math.round(yCenter - 90));
    let y2 = Math.min(1000, Math.round(yCenter + 200));
    if (y2 <= y1 + 10) {
      y1 = Math.max(0, Math.min(980, y1));
      y2 = Math.min(1000, y1 + 20);
    }
    effectiveRegions = [{ page: safePage, bbox: [40, y1, 960, y2], kind: 'work' }];
  } else {
    return null;
  }

  if (effectiveRegions.length === 0) return null;

  const pageCache = new Map<number, Buffer | null>();
  const readPageCached = async (pageNum: number): Promise<Buffer | null> => {
    if (pageCache.has(pageNum)) return pageCache.get(pageNum) ?? null;
    let buf: Buffer | null = null;
    try {
      const loaded = await getPageBuf(pageNum);
      buf = loaded && Buffer.isBuffer(loaded) && loaded.length > 0 ? loaded : null;
    } catch {
      buf = null;
    }
    pageCache.set(pageNum, buf);
    return buf;
  };

  const MAX_SLICE_TOTAL_HEIGHT = 16_000;
  const pieces: Array<{ buf: Buffer; width: number; height: number }> = [];
  for (const reg of effectiveRegions) {
    const pageBuf = await readPageCached(reg.page);
    if (!pageBuf) continue;
    try {
      const meta = await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS }).metadata();
      const { width: w, height: h } = getOrientedDimensions(meta);
      const rect = computeAnswerSliceRect(w, h, reg.bbox, paddingRatio, minPadPx);
      if (!rect) continue;
      const { data, info } = await sharp(pageBuf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
        .rotate()
        .extract(rect)
        .flatten({ background: '#ffffff' })
        .resize({
          width: maxWidth,
          height: MAX_SLICE_TOTAL_HEIGHT,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .png()
        .toBuffer({ resolveWithObject: true });
      if (info.width > 0 && info.height > 0) {
        pieces.push({ buf: data, width: info.width, height: info.height });
      }
    } catch {
      // 单块损坏跳过，尝试保留其余有效块
    }
  }

  if (pieces.length === 0) return null;

  try {
    if (pieces.length === 1) {
      const single = pieces[0];
      const pipeline = sharp(single.buf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS });
      if (single.height > MAX_SLICE_TOTAL_HEIGHT || single.width > MAX_SLICE_TOTAL_HEIGHT) {
        pipeline.resize({
          width: Math.min(maxWidth, MAX_SLICE_TOTAL_HEIGHT),
          height: MAX_SLICE_TOTAL_HEIGHT,
          fit: 'inside',
          withoutEnlargement: true,
        });
      }
      return await pipeline.webp({ quality }).toBuffer();
    }

    const separatorsTotal = SLICE_SEPARATOR_PX * (pieces.length - 1);
    const rawPiecesHeight = pieces.reduce((sum, p) => sum + p.height, 0);
    let finalPieces = pieces;
    if (rawPiecesHeight + separatorsTotal > MAX_SLICE_TOTAL_HEIGHT) {
      const maxPiecesHeight = Math.max(pieces.length, MAX_SLICE_TOTAL_HEIGHT - separatorsTotal);
      const scale = maxPiecesHeight / rawPiecesHeight;
      const scaled: Array<{ buf: Buffer; width: number; height: number }> = [];
      for (const piece of pieces) {
        const targetH = Math.max(1, Math.floor(piece.height * scale));
        const targetW = Math.max(1, Math.min(maxWidth, Math.floor(piece.width * scale)));
        const { data, info } = await sharp(piece.buf, { limitInputPixels: MAX_SHARP_INPUT_PIXELS })
          .resize({
            width: targetW,
            height: targetH,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .png()
          .toBuffer({ resolveWithObject: true });
        if (info.width > 0 && info.height > 0) {
          scaled.push({ buf: data, width: info.width, height: info.height });
        }
      }
      if (scaled.length === 0) return null;
      finalPieces = scaled;
    }

    const totalWidth = Math.min(
      Math.min(maxWidth, MAX_SLICE_TOTAL_HEIGHT),
      Math.max(...finalPieces.map((p) => p.width)),
    );
    const totalHeight =
      finalPieces.reduce((sum, p) => sum + p.height, 0) +
      SLICE_SEPARATOR_PX * (finalPieces.length - 1);
    const separatorBar = await sharp({
      create: {
        width: totalWidth,
        height: SLICE_SEPARATOR_PX,
        channels: 4,
        background: SLICE_SEPARATOR_BG,
      },
    })
      .png()
      .toBuffer();

    const composites: sharp.OverlayOptions[] = [];
    let yOffset = 0;
    for (let i = 0; i < finalPieces.length; i++) {
      composites.push({ input: finalPieces[i].buf, left: 0, top: yOffset });
      yOffset += finalPieces[i].height;
      if (i < finalPieces.length - 1) {
        composites.push({ input: separatorBar, left: 0, top: yOffset });
        yOffset += SLICE_SEPARATOR_PX;
      }
    }

    return await sharp({
      create: {
        width: totalWidth,
        height: totalHeight,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .composite(composites)
      .webp({ quality })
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
