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
export interface SummaryStep {
  step: string;
  score: number;
  maxScore: number;
  note?: string;
}
export interface SummaryItem {
  questionNo: string;
  page?: number;
  verdict: 'correct' | 'partial' | 'wrong' | 'blank' | 'review';
  scoreText: string;
  errorTag?: string;
  comment?: string;
  lostSteps?: SummaryStep[];
}
export interface SummarySheet {
  title: string;
  subtitle?: string;
  totalText: string;
  statsText?: string;
  items: SummaryItem[];
}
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
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error('py-tools ' + path + ' HTTP ' + res.status), { status: res.status });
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
  async annotate(
    input: Buffer,
    mime: string,
    annotations: Annotation[],
    header?: string,
    summarySheet?: SummarySheet,
  ) {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    return Buffer.from(
      (
        await this.call(
          '/pdf/annotate',
          {
            data: input.toString('base64'),
            mime,
            annotations,
            header,
            ...(summarySheet ? { summarySheet } : {}),
          },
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
  async textToPdf(title: string, body: string, subtitle?: string, signal?: AbortSignal) {
    return Buffer.from(
      (
        await this.call(
          '/pdf/from-text',
          { title, body, ...(subtitle ? { subtitle } : {}) },
          z.object({ pdf: bytes }),
          signal,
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
  async extractDocx(input: Buffer, signal?: AbortSignal) {
    if (input.length > 15_000_000) throw new Error('Word 文件超过 15 MB 限制');
    return this.call(
      '/docx/extract',
      { data: input.toString('base64') },
      z.object({ text: z.string(), paragraphs: z.number().int().nonnegative() }),
      signal,
    );
  }
  async cropImage(
    input: Buffer,
    bbox: Box,
    opts?: { removeRed?: boolean; whitenBg?: boolean },
    signal?: AbortSignal,
  ) {
    if (input.length > DOCUMENT_BYTES) throw new Error('Source too large');
    const res = await this.call(
      '/image/crop',
      {
        data: input.toString('base64'),
        bbox,
        remove_red: Boolean(opts?.removeRed),
        whiten_bg: Boolean(opts?.whitenBg),
      },
      z.object({
        data: bytes,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      }),
      signal,
    );
    return {
      buffer: Buffer.from(res.data, 'base64'),
      width: res.width,
      height: res.height,
    };
  }
}
