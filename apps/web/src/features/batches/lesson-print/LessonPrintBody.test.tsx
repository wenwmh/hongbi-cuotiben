import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { paperQuestion, questionResult, type PartResult } from '@hongbi/schema';
import { buildLessonPrintModel, type LessonSource } from './lessonModel';
import { LessonPrintBody } from './LessonPrintBody';
import { paperCorners, projection } from './scan';

const time = '2026-12-28T00:00:00Z';
const svg = '<svg viewBox="0 0 100 90"><path d="M2 2L80 2L2 60Z" fill="none" stroke="black"/></svg>';
const paper = paperQuestion.parse({
  id: 'q1', paperId: 'p1', ownerId: 'author', orderIndex: 1, no: '25',
  createdAt: time, updatedAt: time, stemLatex: '如图，求三角形的面积。', figureSvg: svg,
  knowledgePoints: ['面积'],
  parts: [
    { id: 'a', partNo: '1', maxScore: 2, stemLatex: '求底边。', answerLatex: '$a=3$' },
    { id: 'b', partNo: '2', maxScore: 3, stemLatex: '求面积。', answerLatex: '$S=6$',
      analysisLatex: '底乘高再除以二。', figureSvg: svg },
  ],
});
const row: PartResult = {
  partNo: '2', partId: 'b', verdict: 'partial', score: 1, maxScore: 3,
  comment: '缺少依据。', studentAnswerLatex: '12', studentSteps: [], errorTag: 'concept',
  stepScores: [{ score: 1, maxScore: 1, step: '找高', note: '' }],
};
const result = questionResult.parse({
  id: 'r1', submissionId: 's1', questionNo: '25', orderIndex: 1, page: 1,
  score: 3, maxScore: 5, status: 'ok', verdict: 'partial', updatedAt: time,
  partResults: [row, { ...row, partNo: '(1)', partId: undefined, score: 2, maxScore: 2, verdict: 'correct' }],
});
const source: LessonSource = {
  batch: '出门考', student: '示例', result: { ...result, paperQuestion: paper }, pageCount: 1, page: 1,
  practice: { createdAt: time, stemLatex: '若高不变，底边加倍呢？', answerLatex: '面积加倍', analysisLatex: '' },
};

function print(input: LessonSource, moveAnswer = false) {
  const model = buildLessonPrintModel(input);
  const { container } = render(<LessonPrintBody model={model} moveAnswer={moveAnswer} />);
  const pages = [...container.querySelectorAll('.lp-page')];
  expect(pages.map(page => page.getAttribute('aria-label'))).toEqual(['原卷批注', '逐问讲评', '解法精讲', '独立重做']);
  expect(container.textContent).not.toMatch(/undefined|null|NaN/);
  return { model, pages };
}

describe('单题四页讲评', () => {
  it('uses saved totals, aligns historical part numbers and keeps both clean figures on the redo sheet', () => {
    const { model, pages } = print(source);
    expect(model.main.score).toBe(3);
    expect(model.review.cards.map(c => c.answer)).toEqual(['$a=3$', '$S=6$']);
    expect(model.evidence.focus.label).toBe('(2)');
    expect(pages[1]).toHaveTextContent('找高');
    expect(pages[1].querySelector('.lp-check')).toHaveTextContent('面积加倍');
    expect(pages[2].querySelectorAll('figure')).toHaveLength(2);
    expect(pages[3].querySelectorAll('figure')).toHaveLength(2);
    expect(pages[3].querySelector('.lp-stem')).not.toHaveTextContent('底乘高');
    expect(pages[3].querySelectorAll('.lp-rules > div')).toHaveLength(13);
    expect(pages[3]).toHaveTextContent('老师复核');
  });

  it('preserves a long stem including the final condition', () => {
    const stem = '已知两个动点在同一条直线上。'.repeat(40) + '终点不重合。';
    const { pages } = print({ ...source, result: { ...result, paperQuestion: { ...paper, stemLatex: stem } } });
    expect(pages[3]).toHaveTextContent(stem);
  });

  it('renders nested fractions and can move the transfer answer to page four', () => {
    const stemLatex = '$\\dfrac{1}{1+\\dfrac{2}{3}}$';
    const { pages } = print({ ...source, result: { ...result, paperQuestion: { ...paper, stemLatex } } }, true);
    expect(pages[3].querySelector('.mfrac .mfrac')).toBeTruthy();
    expect(pages[1]).not.toHaveTextContent('面积加倍');
    expect(pages[3].querySelector('.lp-check')).toHaveTextContent('面积加倍');
  });

  it('handles a missing diagram and strips unsafe markup', () => {
    const q = { ...paper, figureSvg: '<html>broken', figureKind: 'geometry' as const };
    expect(print({ ...source, result: { ...result, paperQuestion: q } }).pages[2]).toHaveTextContent('请对照原卷');
    const unsafe = { ...q, figureSvg: svg.replace('</svg>', '<script>alert(1)</script></svg>') };
    expect(print({ ...source, result: { ...result, paperQuestion: unsafe } }).pages[2].querySelector('script')).toBeNull();
  });

  it('provides reflection space when there is no transfer question', () => {
    const { pages } = print({ ...source, practice: undefined });
    expect(pages[1]).toHaveTextContent('同类巩固');
    expect(pages[1].querySelector('.lp-check')).toBeNull();
  });

  it('falls back to a direct-grading draft and the saved response without a scan', () => {
    const draftQuestion = { no: '25', maxScore: 5, stemLatex: '试证明', answerLatex: '', keySteps: ['作高'], rubric: [] };
    const { model, pages } = print({ ...source, pageCount: 0, result: { ...result, paperQuestion: null, draftQuestion } });
    expect(model.evidence.pageUrl).toBeUndefined();
    expect(pages[0]).toHaveTextContent('试证明');
    expect(pages[0]).toHaveTextContent('作答记录');
    expect(pages[2]).toHaveTextContent('作高');
    expect(print({ ...source, result: { ...result, paperQuestion: null } }).pages[3]).toHaveTextContent('请对照原卷题干');
  });

  it.each([
    ['correct', 5, '满分'], ['wrong', 0, '失分'], ['blank', 0, '未作答'], ['review', null, '待核对'],
  ] as const)('keeps %s distinct, including zero and pending', (verdict, score, label) => {
    const { model, pages } = print({ ...source, result: { ...result, paperQuestion: null, verdict, score, partResults: [] } });
    expect(model.main.score).toBe(score);
    expect(pages[1]).toHaveTextContent(label);
  });

  it('does not associate conflicting part IDs or ambiguous numbers with an answer', () => {
    const parts = [{ ...row, partId: 'other' }, { ...row, partId: undefined }];
    const model = buildLessonPrintModel({ ...source, result: { ...source.result, partResults: parts } });
    expect(model.review.cards.every(card => !card.answer)).toBe(true);
  });

  it('selects one page and uses only confirmed boxes on that page', () => {
    const model = buildLessonPrintModel({ ...source, pageCount: 2, page: 2, result: {
      ...source.result, pages: [1, 2], answerSliceKey: 'old',
      answerRegions: [
        { page: 1, kind: 'work', source: 'teacher', bbox: [0,0,10,10] },
        { page: 2, kind: 'work', source: 'anchor_fallback', bbox: [0,0,50,50] },
        { page: 2, kind: 'work', source: 'teacher', bbox: [10,10,30,30] },
      ],
    } });
    expect(model.evidence.slice).toBeUndefined();
    expect(model.evidence.boxes).toEqual([[10,10,30,30]]);
  });

  it('maps an oblique document back to a rectangle and preserves uncertain borders', () => {
    const { inverse } = projection([[0.1,0.08],[0.9,0.04],[0.98,0.95],[0.04,0.92]]);
    expect(inverse(0.98, 0.95)[0]).toBeCloseTo(1);
    expect(inverse(0.04, 0.92)[1]).toBeCloseTo(1);
    const dark = { data: new Uint8ClampedArray(64), width: 4, height: 4 } as ImageData;
    expect(paperCorners(dark)).toEqual([[0,0],[1,0],[1,1],[0,1]]);
  });
});
