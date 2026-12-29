import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { GradeScoreInput } from './GradeScoreInput';
import { useGradeActions } from './useGradeActions';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeEvidence } from './useGradeEvidence';
import type { GradeWrites } from './useGradeWrites';

// @regression HB-REG-REAL-E2E-20261229
it('核分台 C/P/W 及点击提交掌握度，文本输入期间保留快捷键', () => {
  const mutate = vi.fn();
  const card = { selected: true, item: { id: 'r', submissionId: 's', status: 'needs_review', maxScore: 0,
    score: null, verdict: 'review', updatedAt: 'v1' } } as GradeCardProps;
  const draft = { saveOnBlur: { current: false }, review: { differences: [] } } as unknown as GradeDraft;
  const writes = { patchMutation: { mutate } } as unknown as GradeWrites;
  const evidence = { questionTitle: '第一题' } as GradeEvidence;
  function Row() {
    const actions = useGradeActions(card, draft, writes, evidence);
    return <article aria-current="true" data-result-id="r">
      <GradeScoreInput {...{ card, draft, writes, evidence, actions }} />
      <textarea aria-label="评语" />
    </article>;
  }
  render(<AppProviders><Row /></AppProviders>);
  fireEvent.keyDown(screen.getByLabelText('评语'), { key: 'c' });
  expect(mutate).not.toHaveBeenCalled();
  for (const key of ['c', 'p', 'w']) fireEvent.keyDown(window, { key });
  fireEvent.click(screen.getByRole('button', { name: /半对/ }));
  expect(mutate.mock.calls.map(([write]) => write.body.verdict)).toEqual(['correct', 'partial', 'wrong', 'partial']);
  expect(mutate.mock.calls[0][0].body).toMatchObject({ score: 0, expectedUpdatedAt: 'v1' });
});
