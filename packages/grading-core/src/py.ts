import {
  detectCornersOutput,
  documentCorners,
  embedding,
  mathInput,
  mathOutput,
  page,
  scriptOutput,
  stepChainInput,
  stepChainOutput,
  toolInputs,
  z,
} from '@hongbi/schema';
import type { Box, DetectCornersOutput, DocumentCorners, ScanImageMode, ScanImageOutput } from '@hongbi/schema';
export const PDF_BYTES = 64_000_000;
export const DOCUMENT_BYTES = 21_000_000;
const bytes = z.base64().min(4);
const rendered = z.object({
  page_count: page,
  pages: z
    .array(
      z.object({
        page,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        rotation: z.number(),
        matrix: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
        full: bytes,
        preview: bytes,
      }),
    )
    .min(1)
    .max(200),
});
export interface Annotation {
  page: number;
  bbox?: Box;
  anchorY?: number;
  text: string;
}
const docxImageSchema = z.object({
  id: z.string(),
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: bytes,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  filename: z.string(),
});
const docxStatsSchema = z.object({
  mathCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  skippedUnsupportedImages: z.number().int().nonnegative(),
});
export const docxExtractResultSchema = z.object({
  text: z.string(),
  paragraphs: z.number().int().nonnegative(),
  images: z.array(docxImageSchema).default([]),
  stats: docxStatsSchema.optional(),
});
export type DocxExtractResult = z.output<typeof docxExtractResultSchema>;
export type DocxExtractedImage = z.output<typeof docxImageSchema>;
export const diagramRenderOutputSchema = z.object({
  svg: z.string().min(1),
  tikz: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type DiagramRenderOutput = z.output<typeof diagramRenderOutputSchema>;
const cleanIllustrationCropRawSchema = z.object({
  data: bytes,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  trimmed_edges: z.boolean().optional().default(false),
  cleaned_background: z.boolean().optional().default(false),
});
export interface CleanIllustrationCropOutput {
  data: string;
  width: number;
  height: number;
  trimmedEdges: boolean;
  cleanedBackground: boolean;
}
const splitOptionStripRawSchema = z.object({
  splittable: z.boolean(),
  items: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        data: bytes,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      }),
    )
    .default([]),
});
export interface SplitOptionStripOutput {
  splittable: boolean;
  items: Array<{
    index: number;
    data: string;
    width: number;
    height: number;
  }>;
}
export const PY_RETRY_503_DELAYS_MS = [400, 1000, 2200] as const;
const PY_RENDER_BATCH_PAGES = 15;
const PDF_PRECHECK_BYTES = 4_000_000;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRenderBudgetOverflowError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = (err as { status?: number }).status;
  return (
    (status === 422 && err.message.includes('render output exceeds limit')) ||
    err.message.includes('result exceeds byte budget')
  );
}

export function pyToolsTimeoutMs(path: string): number {
  if (path.startsWith('/math')) return 6000;
  if (path.startsWith('/diagram')) return 8000;
  if (path === '/image/clean-illustration-crop' || path === '/image/split-option-strip') return 20000;
  return 90000;
}

export class PyToolsClient {
  constructor(
    readonly url: string,
    private readonly retry503DelaysMs: readonly number[] = PY_RETRY_503_DELAYS_MS,
  ) {}
  async call<T>(path: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const payload = JSON.stringify(body);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(pyToolsTimeoutMs(path));
      const res = await fetch(new URL(path, this.url), {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (!res.ok) {
        if (res.status === 503 && attempt < this.retry503DelaysMs.length && !signal?.aborted) {
          await res.body?.cancel().catch(() => {});
          await sleepWithAbort(this.retry503DelaysMs[attempt], signal);
          continue;
        }
        let detail = '';
        const errReader = res.body?.getReader();
        if (errReader) {
          const errChunks: Uint8Array[] = [];
          let errSize = 0;
          let overflow = false;
          try {
            for (;;) {
              const { value, done } = await errReader.read();
              if (done) break;
              errSize += value.length;
              if (errSize > 1024) {
                overflow = true;
                break;
              }
              errChunks.push(value);
            }
            if (!overflow && errSize > 0) {
              const parsed: unknown = JSON.parse(Buffer.concat(errChunks, errSize).toString('utf8'));
              if (
                parsed &&
                typeof parsed === 'object' &&
                'detail' in parsed &&
                typeof (parsed as { detail?: unknown }).detail === 'string'
              ) {
                const trimmed = (parsed as { detail: string }).detail.trim();
                const hasControl = [...trimmed].some((ch) => {
                  const code = ch.charCodeAt(0);
                  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
                });
                if (trimmed.length >= 1 && trimmed.length <= 200 && !hasControl) {
                  detail = trimmed;
                }
              }
            }
          } catch {
            // Ignore unreadable or non-JSON error responses
          } finally {
            await errReader.cancel().catch(() => {});
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
        const message = detail
          ? `py-tools ${path} HTTP ${res.status}: ${detail}`
          : `py-tools ${path} HTTP ${res.status}`;
        throw Object.assign(new Error(message), { status: res.status });
      }
      const limit =
        path === '/pdf/render' || path === '/pdf/annotate' || path === '/pdf/merge'
          ? 90_000_000
          : 44_000_000;
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = res.body?.getReader();
      if (!reader) throw new Error('Missing py-tools body');
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > limit) throw new Error('py-tools result exceeds byte budget');
          chunks.push(value);
        }
        return schema.parse(JSON.parse(Buffer.concat(chunks, size).toString()));
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
  }
  equivalence(input: z.infer<typeof mathInput>, signal?: AbortSignal) {
    return this.call('/math/verify', mathInput.parse(input), mathOutput, signal);
  }
  stepChain(input: z.infer<typeof stepChainInput>, signal?: AbortSignal) {
    return this.call('/math/step-chain', stepChainInput.parse(input), stepChainOutput, signal);
  }
  sympy(script: string, signal?: AbortSignal) {
    return this.call('/math/script', toolInputs.run_python_math.parse({ script }), scriptOutput, signal);
  }
  async pageCount(input: Buffer, mime: string, signal?: AbortSignal) {
    return (
      await this.call(
        '/pdf/info',
        { data: input.toString('base64'), mime },
        z.object({ page_count: page }),
        signal,
      )
    ).page_count;
  }
  private async renderPdfInChunks(
    data: string,
    totalPages: number,
    signal?: AbortSignal,
    initialChunkSize = PY_RENDER_BATCH_PAGES,
  ): Promise<z.infer<typeof rendered>> {
    const pages: z.infer<typeof rendered>['pages'] = [];
    let start = 1;
    let chunkSize = Math.max(1, initialChunkSize);
    while (start <= totalPages) {
      const end = Math.min(totalPages, start + chunkSize - 1);
      try {
        const chunk = await this.call(
          '/pdf/render',
          { data, mime: 'application/pdf', start_page: start, end_page: end },
          rendered,
          signal,
        );
        pages.push(...chunk.pages);
        start = end + 1;
      } catch (err) {
        if (chunkSize > 1 && isRenderBudgetOverflowError(err)) {
          chunkSize = Math.max(1, Math.floor(chunkSize / 2));
          continue;
        }
        throw err;
      }
    }
    pages.sort((a, b) => a.page - b.page);
    return { page_count: totalPages, pages };
  }
  async renderSinglePage(
    input: Buffer,
    mime: string,
    pageNum: number,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof rendered>['pages'][number] | undefined> {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 200) return undefined;
    const data = input.toString('base64');
    const targetPage = mime === 'application/pdf' ? pageNum : 1;
    const out = await this.call(
      '/pdf/render',
      { data, mime, start_page: targetPage, end_page: targetPage },
      rendered,
      signal,
    );
    return out.pages.find((p) => p.page === targetPage) ?? out.pages[0];
  }
  async render(input: Buffer, mime: string, signal?: AbortSignal) {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    const data = input.toString('base64');
    if (mime === 'application/pdf' && input.length > PDF_PRECHECK_BYTES) {
      const totalPages = (
        await this.call('/pdf/info', { data, mime }, z.object({ page_count: page }), signal)
      ).page_count;
      if (totalPages > PY_RENDER_BATCH_PAGES) {
        return this.renderPdfInChunks(data, totalPages, signal);
      }
    }
    try {
      return await this.call('/pdf/render', { data, mime }, rendered, signal);
    } catch (err) {
      if (mime === 'application/pdf' && isRenderBudgetOverflowError(err)) {
        const totalPages = (
          await this.call('/pdf/info', { data, mime }, z.object({ page_count: page }), signal)
        ).page_count;
        if (totalPages > 1) {
          return this.renderPdfInChunks(data, totalPages, signal);
        }
      }
      throw err;
    }
  }
  async annotate(input: Buffer, mime: string, annotations: Annotation[], header?: string) {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    return Buffer.from(
      (
        await this.call(
          '/pdf/annotate',
          { data: input.toString('base64'), mime, annotations, header },
          z.object({ pdf: bytes }),
        )
      ).pdf,
      'base64',
    );
  }
  async merge(documents: Buffer[]) {
    if (documents.reduce((s, d) => s + d.length, 0) > PDF_BYTES)
      throw new Error('PDF merge byte budget exceeded');
    return Buffer.from(
      (
        await this.call(
          '/pdf/merge',
          { documents: documents.map((d) => d.toString('base64')) },
          z.object({ pdf: bytes }),
        )
      ).pdf,
      'base64',
    );
  }
  async localEmbed(text: string, signal?: AbortSignal) {
    return this.call(
      '/embed/local',
      { text: text.slice(0, 40_000) },
      z.object({ embedding, engine: z.string() }),
      signal,
    );
  }
  async extractDocx(input: Buffer, signal?: AbortSignal): Promise<DocxExtractResult> {
    if (input.length > 15_000_000) throw new Error('Word 文件超过 15 MB 限制');
    return this.call('/docx/extract', { data: input.toString('base64') }, docxExtractResultSchema, signal);
  }
  async detectDocumentCorners(input: Buffer, signal?: AbortSignal): Promise<DetectCornersOutput> {
    if (input.length === 0 || input.length > 15_000_000) {
      throw new Error('扫描图片不能为空且不能超过 15 MB');
    }
    return this.call(
      '/image/detect-corners',
      { data: input.toString('base64') },
      detectCornersOutput,
      signal,
    );
  }
  async scanDocumentImage(
    input: Buffer,
    options?: {
      mode?: ScanImageMode;
      corners?: DocumentCorners | null;
      rotationDeg?: 0 | 90 | 180 | 270;
      deskew?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ScanImageOutput> {
    if (input.length === 0 || input.length > 15_000_000) {
      throw new Error('扫描图片不能为空且不能超过 15 MB');
    }
    const raw = await this.call(
      '/image/scan',
      {
        data: input.toString('base64'),
        mode: options?.mode ?? 'shadow_clean',
        ...(options?.corners ? { corners: options.corners } : {}),
        rotation_deg: options?.rotationDeg ?? 0,
        deskew: options?.deskew ?? true,
      },
      z.object({
        data: bytes,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        applied_warp: z.boolean(),
        confident: z.boolean(),
        corners: documentCorners,
      }),
      signal,
    );
    return {
      data: raw.data,
      width: raw.width,
      height: raw.height,
      appliedWarp: raw.applied_warp,
      confident: raw.confident,
      corners: raw.corners,
    };
  }
  async renderDiagram(
    spec: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DiagramRenderOutput> {
    return this.call('/diagram/render', { spec }, diagramRenderOutputSchema, signal);
  }
  async cleanIllustrationCrop(
    input: Buffer,
    signalOrOptions?:
      | AbortSignal
      | { mode?: 'default' | 'option'; stripStrayEdges?: boolean; signal?: AbortSignal },
  ): Promise<CleanIllustrationCropOutput> {
    if (input.length === 0 || input.length > 15_000_000) {
      throw new Error('插图裁剪图片不能为空且不能超过 15 MB');
    }
    const isSignal = signalOrOptions instanceof AbortSignal;
    const signal = isSignal ? signalOrOptions : signalOrOptions?.signal;
    const mode = isSignal ? undefined : signalOrOptions?.mode;
    const stripStrayEdges = isSignal ? undefined : signalOrOptions?.stripStrayEdges;
    const raw = await this.call(
      '/image/clean-illustration-crop',
      {
        data: input.toString('base64'),
        ...(mode ? { mode } : {}),
        ...(stripStrayEdges !== undefined ? { strip_stray_edges: stripStrayEdges } : {}),
      },
      cleanIllustrationCropRawSchema,
      signal,
    );
    return {
      data: raw.data,
      width: raw.width,
      height: raw.height,
      trimmedEdges: raw.trimmed_edges,
      cleanedBackground: raw.cleaned_background,
    };
  }
  async splitOptionStrip(
    input: Buffer,
    options?: { expectedCount?: number; signal?: AbortSignal },
  ): Promise<SplitOptionStripOutput> {
    if (input.length === 0 || input.length > 15_000_000) {
      throw new Error('选项拼图不能为空且不能超过 15 MB');
    }
    const raw = await this.call(
      '/image/split-option-strip',
      {
        data: input.toString('base64'),
        expected_count: options?.expectedCount ?? 4,
      },
      splitOptionStripRawSchema,
      options?.signal,
    );
    return {
      splittable: raw.splittable,
      items: raw.items,
    };
  }
}
