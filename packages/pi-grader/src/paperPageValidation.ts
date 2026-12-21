import { z } from '@hongbi/schema';
import type { FigureBbox } from '@hongbi/schema';

/** Sentinel used in post-ask lenient parsing to distinguish malformed page input from omitted page. */
export const INVALID_EXTRACTED_PAGE = -1;

const NUMERIC_PAGE_STR_RE = /^\s*([1-9]\d{0,2})\s*$/;

export function coerceOptionalPageNumber(raw: unknown): number | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 1 && raw <= 200) return raw;
    return 'invalid';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 'invalid';
    const match = trimmed.match(NUMERIC_PAGE_STR_RE);
    if (!match) return 'invalid';
    const parsed = Number(match[1]);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 200 ? parsed : 'invalid';
  }
  return 'invalid';
}

/**
 * Strict page schema used for JSON Schema export (`z.toJSONSchema`) and `submit_result` validation:
 * - Exports clean integer 1..200 schema with description
 * - Safely coerces numeric strings like "2" -> 2
 * - Rejects 0, negative numbers, floats, or garbage strings like "第2页" so the model self-corrects
 */
export function strictExtractedPageField(description: string) {
  return z
    .preprocess(
      (val) => {
        if (typeof val === 'string') {
          const match = val.match(NUMERIC_PAGE_STR_RE);
          if (match) {
            const parsed = Number(match[1]);
            if (parsed >= 1 && parsed <= 200) return parsed;
          }
        }
        return val;
      },
      z.number().int().min(1).max(200).nullish(),
    )
    .describe(description);
}

/**
 * Post-ask fallback page parser (never uses `.catch(0)`):
 * - Coerces valid numeric strings ("2" -> 2)
 * - Preserves `null` / `undefined` as `null` (omitted)
 * - Maps malformed non-nullish values to `INVALID_EXTRACTED_PAGE` (-1) so single-page fallback
 *   never misattributes a malformed page value to page 1.
 */
export const lenientExtractedPageField = z
  .unknown()
  .optional()
  .transform((val): number | null => {
    const parsed = coerceOptionalPageNumber(val);
    if (parsed === 'invalid') return INVALID_EXTRACTED_PAGE;
    return parsed;
  });

export function pickFirstDefinedPage(
  ...candidates: ReadonlyArray<number | null | undefined>
): number | null {
  let sawInvalid = false;
  for (const c of candidates) {
    if (typeof c === 'number') {
      if (c === INVALID_EXTRACTED_PAGE) {
        sawInvalid = true;
        continue;
      }
      if (Number.isInteger(c) && c >= 1 && c <= 200) {
        return c;
      }
    }
  }
  return sawInvalid ? INVALID_EXTRACTED_PAGE : null;
}

export interface WindowQuestionValidationItem {
  no?: string;
  page?: number | null;
  stem_page?: number | null;
  stemPage?: number | null;
  figure_page?: number | null;
  figurePage?: number | null;
  figure_bbox?: FigureBbox | null;
  figureBbox?: FigureBbox | null;
  structuredOptions?: ReadonlyArray<{
    key?: string;
    figure_page?: number | null;
    figurePage?: number | null;
    figure_bbox?: FigureBbox | null;
    figureBbox?: FigureBbox | null;
  }>;
  parts?: ReadonlyArray<{
    partNo?: string;
    figure_page?: number | null;
    figurePage?: number | null;
    figure_bbox?: FigureBbox | null;
    figureBbox?: FigureBbox | null;
    structuredOptions?: ReadonlyArray<{
      key?: string;
      figure_page?: number | null;
      figurePage?: number | null;
      figure_bbox?: FigureBbox | null;
      figureBbox?: FigureBbox | null;
    }>;
  }>;
}

/**
 * Validates page fields during `submit_result` so out-of-window, inverted, or missing multi-page
 * figure pages immediately produce actionable Chinese self-correction messages for the model.
 */
export function validateExtractedWindowPages(
  questions: readonly WindowQuestionValidationItem[],
  allowedPages: ReadonlySet<number>,
): void {
  const allowedList = [...allowedPages].sort((a, b) => a - b);
  const allowedText = `[${allowedList.join(', ')}]`;
  const multiPage = allowedPages.size > 1;
  const errors: string[] = [];

  for (const q of questions) {
    const label = q.no ? `第 ${q.no} 题` : '某题';
    const stemPage = pickFirstDefinedPage(q.page, q.stem_page, q.stemPage);
    if (stemPage !== null && !allowedPages.has(stemPage)) {
      errors.push(`${label} 的题干页码 page=${stemPage} 不在当前窗口允许页码 ${allowedText} 内`);
    }

    const figBbox = q.figure_bbox ?? q.figureBbox ?? null;
    const explicitFigPage = pickFirstDefinedPage(q.figure_page, q.figurePage);
    if (explicitFigPage !== null && !allowedPages.has(explicitFigPage)) {
      errors.push(
        `${label} 的配图页码 figure_page=${explicitFigPage} 不在当前窗口允许页码 ${allowedText} 内`,
      );
    }
    if (figBbox && multiPage && explicitFigPage === null && stemPage === null) {
      errors.push(`${label} 提供了 figure_bbox，但在多页窗口中必须明确填写配图所在的系统页码 figure_page`);
    }
    if (
      figBbox &&
      stemPage !== null &&
      explicitFigPage !== null &&
      allowedPages.has(stemPage) &&
      allowedPages.has(explicitFigPage) &&
      explicitFigPage < stemPage
    ) {
      errors.push(
        `${label} 的配图页码 figure_page=${explicitFigPage} 早于题干起始页 page=${stemPage}，请核对配图实际所在的系统图像页`,
      );
    }

    const checkOptions = (
      opts: WindowQuestionValidationItem['structuredOptions'],
      prefix: string,
      fallbackPage: number | null,
    ) => {
      for (const opt of opts ?? []) {
        const optBbox = opt.figure_bbox ?? opt.figureBbox ?? null;
        const optPage = pickFirstDefinedPage(opt.figure_page, opt.figurePage);
        if (optPage !== null && !allowedPages.has(optPage)) {
          errors.push(
            `${prefix}选项 ${opt.key ?? '?'} 的 figure_page=${optPage} 不在当前窗口允许页码 ${allowedText} 内`,
          );
        }
        if (optBbox && multiPage && optPage === null && fallbackPage === null) {
          errors.push(`${prefix}选项 ${opt.key ?? '?'} 提供了 figure_bbox，必须填写系统页码 figure_page`);
        }
      }
    };

    const qFallbackPage = explicitFigPage ?? stemPage;
    checkOptions(q.structuredOptions, label, qFallbackPage);

    for (const part of q.parts ?? []) {
      const partLabel = `${label}${part.partNo ?? ''}`;
      const partBbox = part.figure_bbox ?? part.figureBbox ?? null;
      const partPage = pickFirstDefinedPage(part.figure_page, part.figurePage);
      if (partPage !== null && !allowedPages.has(partPage)) {
        errors.push(`${partLabel} 的 figure_page=${partPage} 不在当前窗口允许页码 ${allowedText} 内`);
      }
      if (partBbox && multiPage && partPage === null && qFallbackPage === null) {
        errors.push(`${partLabel} 提供了 figure_bbox，必须填写系统页码 figure_page`);
      }
      checkOptions(part.structuredOptions, partLabel, partPage ?? qFallbackPage);
    }

    if (errors.length >= 8) break;
  }

  if (errors.length > 0) {
    throw new Error(`页码校验失败，请核对每张图像的绝对系统页码后重新提交：\n- ${errors.join('\n- ')}`);
  }
}
