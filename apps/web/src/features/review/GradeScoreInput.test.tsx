import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { CompactPartResultsBar } from '../batches/CompactReviewEvidence';
import { GradeScoreInput } from './GradeScoreInput';
import { useGradeActions } from './useGradeActions';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeEvidence } from './useGradeEvidence';
import type { GradeWrites } from './useGradeWrites';

// @regression HB-REG-REAL-E2E-20261229
it('核分台点击提交掌握度，保留判定版本号', () => {
  const mutate = vi.fn();
  const card = { selected: true, item: { id: 'r', submissionId: 's', status: 'needs_review', maxScore: 0,
    score: null, verdict: 'review', updatedAt: 'v1' } } as GradeCardProps;
  const draft = { saveOnBlur: { current: false }, review: { differences: [] } } as unknown as GradeDraft;
  const writes = { patchMutation: { mutate } } as unknown as GradeWrites;
  const evidence = { questionTitle: '第一题' } as GradeEvidence;
  function Row() {
    const actions = useGradeActions(card, draft, writes, evidence);
    return <GradeScoreInput {...{ card, draft, writes, evidence, actions }} />;
  }
  render(<AppProviders><Row /></AppProviders>);
  for (const label of ['✓ 正确', '△ 半对', '✕ 错误', '未作答']) {
    fireEvent.click(screen.getByRole('button', { name: label }));
  }
  expect(mutate.mock.calls.map(([write]) => write.body.verdict)).toEqual(['correct', 'partial', 'wrong', 'blank']);
  expect(mutate.mock.calls[0][0].body).toMatchObject({ score: 0, expectedUpdatedAt: 'v1' });
});

// @regression HB-REG-REAL-E2E-20261229
it('无分值小问折叠和展开均显示掌握度', async () => {
  const { container } = render(<CompactPartResultsBar partResults={[{
    partNo: '①', score: 0, maxScore: 0, verdict: 'partial', studentAnswerLatex: '',
    comment: '漏了第二种情况', stepScores: [], studentSteps: [], errorTag: null,
  }]} />);
  const toggle = screen.getByRole('button', { name: /分小问判分明细/ });
  expect(toggle).toHaveTextContent('△ 半对');
  fireEvent.click(toggle);
  expect(await screen.findByRole('listitem')).toHaveTextContent('△ 半对');
  expect(container).not.toHaveTextContent(/0\s*\/\s*0|部分分/);
});
