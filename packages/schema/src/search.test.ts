import { expect, it } from 'vitest';
import { generationCommand, generationReport, replaceQuestion, searchPage, searchRequest } from './search.js';

it('requires a single input and restricts the mistake scope', () => {
  const req = { intent: 'find', scope: 'ownMistakes' };
  expect(searchRequest.safeParse({ ...req, input: { latex: 'x²' } }).success).toBe(true);
  for (const fields of [{}, { q: 'x', ownerId: 'other' }, { input: { questionId: 'q' } },
    { q: 'x', input: { text: 'x' } }, { q: 'x', input: {} }, { q: 'x', limit: 101 }, { q: 'x', limit: 0 },
    { q: 'x', paperId: 'p' }, { q: 'x', exclude: ['bad id'] }]) {
    expect(searchRequest.safeParse({ ...req, ...fields }).success).toBe(false);
  }
});
it('requires explicit generation and slot targets', () => {
  const cmd = { ownerId: 't', corpus: 'questions', action: 'rollback' };
  expect(generationCommand.safeParse(cmd).success).toBe(false);
  expect(generationCommand.safeParse({ ...cmd, generationId: 'a' }).success).toBe(true);
  expect(replaceQuestion.safeParse({ expectedQuestionId: 'a', questionId: 'a' }).success).toBe(false);
});

it('accepts evidence and generation reports without returning model internals or solution fields', () => {
  const page = searchPage.parse({
    queryId: 'trace', scope: 'ownMistakes', total: 1, hasMore: false, degraded: true, reason: '仅题面',
    items: [{ id: 'mine', stemLatex: 'x²', occurrences: [], channels: ['math'], evidence: ['公式'],
      analysisLatex: 'hidden', embedding: [1] }],
  });
  expect(page.items[0]).toEqual({ id: 'mine', stemLatex: 'x²', occurrences: [], channels: ['math'], evidence: ['公式'] });
  const row = { ownerId: 'owner', corpus: 'questions', role: 'building', generationId: 'g',
    space: 'lexical_hash:v3:1536', total: 3, ready: 1, missing: 1, failed: 1, reason: '暂不可用' };
  expect(generationReport.parse([row])).toEqual([row]);
  expect(generationReport.safeParse([{ ...row, missing: -1 }]).success).toBe(false);
});
