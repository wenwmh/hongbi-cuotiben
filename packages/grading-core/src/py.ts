import {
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
import type { Box } from '@hongbi/schema';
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
export class PyToolsClient {
  constructor(readonly url: string) {}
  async call<T>(path: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(path.startsWith('/math') ? 6000 : 90000);
    const res = await fetch(new URL(path, this.url), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!res.ok) {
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
  equivalence(input: z.infer<typeof mathInput>, signal?: AbortSignal) {
    return this.call('/math/verify', mathInput.parse(input), mathOutput, signal);
  }
  stepChain(input: z.infer<typeof stepChainInput>, signal?: AbortSignal) {
    return this.call('/math/step-chain', stepChainInput.parse(input), stepChainOutput, signal);
  }
  sympy(script: string, signal?: AbortSignal) {
    return this.call('/math/script', toolInputs.run_python_math.parse({ script }), scriptOutput, signal);
  }
  async pageCount(input: Buffer, mime: string) {
    return (
      await this.call('/pdf/info', { data: input.toString('base64'), mime }, z.object({ page_count: page }))
    ).page_count;
  }
  render(input: Buffer, mime: string, signal?: AbortSignal) {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    return this.call('/pdf/render', { data: input.toString('base64'), mime }, rendered, signal);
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
}
