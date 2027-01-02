import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const page = z.number().int().min(1).max(200);
export const count = z.number().int().nonnegative();
export const score = z.number().nonnegative().max(100000);
export const noNul = (s: string) => !s.includes('\u0000');
export const safeText = (max: number) => z.string().max(max).refine(noNul, '不允许包含 NUL 字符');
export const safeTrimmed = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(noNul, '不允许包含 NUL 字符');
export const title = safeTrimmed(1, 200);
export const safeLatex = safeText(100000);
export const latex = safeLatex;
export const empty = latex.default('');
export const optionalId = id.nullable().default(null);
export const questionNo = safeTrimmed(1, 64);
export const date = z.iso.datetime();
