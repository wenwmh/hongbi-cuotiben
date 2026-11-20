import { expect, it } from 'vitest';
import {
  batchSummary,
  entities,
  normalizeQuestionNo,
  resultPatch,
  submissionStatus,
  resultStatus,
  paperStatus,
  toolInputs,
  providerPatch,
} from './index.js';
it('exposes the v3 entity, status and tool vocabulary', () => {
  expect(Object.keys(entities)).toHaveLength(12);
  expect(submissionStatus.options).toEqual(['queued', 'grading', 'done', 'failed']);
  expect(resultStatus.options).toHaveLength(3);
  expect(paperStatus.options).toHaveLength(4);
  expect(Object.keys(toolInputs)).toEqual(['crop_and_zoom', 'verify_math', 'run_python_math']);
  expect(normalizeQuestionNo('１９ （１）')).toBe('19(1)');
  expect(
    batchSummary.shape.counts.parse({ total: 0, running: 0, done: 0, failed: 0, needsReview: 0 }).total,
  ).toBe(0);
});
it('supports one-field overrides without evidence or millipoint restrictions', () => {
  expect(resultPatch.parse({ score: 0.0001 })).toEqual({ score: 0.0001 });
  expect(resultPatch.safeParse({ status: 'regrading' }).success).toBe(false);
  expect(resultPatch.safeParse({}).success).toBe(false);
  expect(providerPatch.parse({ embeddingModel: null })).toEqual({ embeddingModel: null });
});
