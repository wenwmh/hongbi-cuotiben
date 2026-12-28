import { z } from 'zod';
import { count, id, safeTrimmed } from './fields.js';

const text = safeTrimmed(1, 4000);
export const searchRequest = z.strictObject({
  scope: z.enum(['pool', 'occurrences', 'ownMistakes']),
  intent: z.enum(['find', 'original', 'duplicate', 'variant', 'practice']),
  q: text.optional(),
  input: z.strictObject({
    text: text.optional(), latex: text.optional(),
    questionId: id.optional(), mistakeId: id.optional(),
  }).optional(),
  classId: id.optional(), paperId: id.optional(), excludePaperId: id.optional(),
  exclude: z.array(id).max(200).optional(),
  limit: z.int().min(1).max(100).optional(), offset: count.max(10000).optional(),
}).refine(({ q, input }) => q !== undefined
  ? input === undefined
  : Object.values(input ?? {}).filter(Boolean).length === 1)
  .refine(r => r.scope !== 'ownMistakes' || !(r.paperId || r.excludePaperId || r.input?.questionId));

export const mistakeMatchMeta = z.object({
  score: z.number().min(0).max(100),
  tier: z.enum(['exact', 'high', 'medium', 'low']),
  label: z.string().max(40),
  channels: z.array(z.enum(['keyword', 'lexical_hash', 'semantic', 'ai_rerank', 'image'])).default([]),
  matchedTerms: z.array(z.string().max(60)).max(8).default([]),
  reason: z.string().max(300).optional(),
});
export type MistakeMatchMeta = z.output<typeof mistakeMatchMeta>;

export const occurrence = z.object({ paperId: id, itemId: id, title: z.string(), no: z.string() });
export const searchHit = z.object({
  id, stemLatex: z.string(), occurrences: z.array(occurrence),
  evidence: z.array(z.string()), channels: z.array(z.enum(['math', 'fts', 'trigram', 'hash', 'vector'])),
});
export const searchPage = z.object({
  queryId: id, scope: z.enum(['pool', 'occurrences', 'ownMistakes']),
  items: z.array(searchHit), total: count, hasMore: z.boolean(), degraded: z.boolean(), reason: z.string(),
});

const corpus = z.enum(['questions', 'mistakes']);
export const generationCoverage = z.object({
  ownerId: id, corpus, role: z.enum(['none', 'active', 'building', 'previous']),
  generationId: z.string(), space: z.string(), total: count, ready: count, missing: count,
  failed: count, reason: z.string(),
});
export const generationReport = z.array(generationCoverage);
export const generationCommand = z.strictObject({
  action: z.enum(['build', 'activate', 'rollback', 'retire', 'reconcile']),
  ownerId: id, corpus, generationId: id.optional(), profile: z.enum(['configured', 'hash']).optional(),
}).refine(r => r.action === 'build' || !!r.generationId);
export const replaceQuestion = z.strictObject({
  expectedQuestionId: id, questionId: id, undoToken: id.optional(),
}).refine(r => r.expectedQuestionId !== r.questionId);
export const replaceResult = z.object({ previousQuestionId: id, questionId: id, undoToken: id });

export type SearchRequest = z.input<typeof searchRequest>;
export type SearchPage = z.output<typeof searchPage>;
export type GenerationCoverage = z.output<typeof generationCoverage>;
export type GenerationCommand = z.input<typeof generationCommand>;
export type ReplaceQuestion = z.input<typeof replaceQuestion>;
export type ReplaceResult = z.output<typeof replaceResult>;
