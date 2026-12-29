import { paperQuestion, questionPart } from '@hongbi/schema';
import { QueryClient } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { useQuestionForm } from './useQuestionForm';

type Request = NonNullable<Parameters<typeof useQuestionForm>[0]['recropRequest']>;

function openFromPreflight(figureKind: 'geometry' | 'illustration', target: Request['target']) {
  const client = new QueryClient();
  const part = questionPart.parse({
    id: 'p1', partNo: '(1)', kind: 'choice', figureKind: 'geometry', stemLatex: '选一项', maxScore: 3,
  });
  const question = paperQuestion.parse({
    id: 'item', questionId: 'pool', paperId: 'paper', ownerId: 'owner', orderIndex: 0,
    no: '1', stemLatex: '如图', maxScore: 3, figureKind, parts: [part],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z',
  });
  const onConsumeRecropRequest = vi.fn();
  const { result } = renderHook(() => useQuestionForm({
    question, nextQuestion: null, paperId: question.paperId, pageCount: 2, currentPage: 1, focusLayout: false,
    redraws: { pending: [], start: vi.fn() },
    recropRequest: {
      paperQuestionId: question.id, seq: 1, target,
      partId: target === 'part_option' ? part.id : undefined,
      optionKey: target === 'stem' ? undefined : 'A',
    },
    onConsumeRecropRequest, onDeleted: vi.fn(), onStaleReload: vi.fn(), onSelectQuestion: vi.fn(), onRequestMerge: vi.fn(),
  }), { wrapper: ({ children }) => <AppProviders client={client}>{children}</AppProviders> });
  expect(onConsumeRecropRequest).toHaveBeenCalledExactlyOnceWith(1);
  return result.current;
}

// @regression HB-REG-REAL-E2E-20261229
it('预检定位数理题干时打开重绘，数理选项及小问选项仅定位', () => {
  expect(openFromPreflight('geometry', 'stem')).toMatchObject({ redrawOpen: true, recropOpen: false });
  expect(openFromPreflight('geometry', 'option')).toMatchObject({ redrawOpen: false, recropOptionTarget: null });
  expect(openFromPreflight('illustration', 'part_option')).toMatchObject({
    highlightedPartId: 'p1', redrawOpen: false, recropOptionTarget: null,
  });
  expect(openFromPreflight('illustration', 'stem')).toMatchObject({ redrawOpen: false, recropOpen: true });
  expect(openFromPreflight('illustration', 'option').recropOptionTarget?.optionKey).toBe('A');
});
