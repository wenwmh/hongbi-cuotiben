import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { paperQuestion, questionResult, type PartResult } from '@hongbi/schema';
import { buildLessonPrintModel, type LessonSource } from './lessonModel';
import { LessonPrintBody } from './LessonPrintBody';
import { clipToSheet, loadScan, paperCorners, projection } from './scan';
import { LessonFigures } from './LessonFigures';

vi.mock('@/lib/brand', () => ({ useBrand: () => ({ name: '示例学校' }) }));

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
const [first, second] = paper.parts!;
const row: PartResult = {
  partNo: '2', partId: 'b', verdict: 'partial', score: 1, maxScore: 3,
  comment: '缺少依据。', studentAnswerLatex: '12', studentSteps: [], errorTag: 'concept',
  stepScores: [{ score: 1, maxScore: 1, step: '找高', note: '' }],
};
const result = questionResult.parse({
  id: 'r1', submissionId: 's1', questionNo: '25', orderIndex: 1, page: 1,
  score: 3, maxScore: 5, status: 'ok', verdict: 'partial', updatedAt: time,
  partResults: [row, { ...row, partNo: '(1)', partId: 'a', score: 2, maxScore: 2, verdict: 'correct' }],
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
  // @regression HB-REG-REAL-E2E-20261229
  it('无分值讲评以裁决和品牌排印，二刷与迁移答案均倒置', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync('src/features/batches/lesson-print/sections.css', 'utf8');
    document.head.append(style);
    try {
      const { pages } = print({ ...source, result: { ...source.result, maxScore: 0, score: 0, verdict: 'correct',
        partResults: [{ ...row, score: 0, maxScore: 0, verdict: 'wrong' }, { ...row, partId: 'a', score: 0, maxScore: 0 }] } });
      for (const page of pages) {
        expect(page).toHaveTextContent('示例学校');
        expect(page).not.toHaveTextContent(/0 *\/ *0|目标 *0/);
      }
      expect(pages[0]).toHaveTextContent('✓ 掌握');
      expect(pages[1]).toHaveTextContent('△ 半对');
      expect(pages[1]).toHaveTextContent('✕ 待巩固');
      for (const index of [1, 3]) {
        expect(getComputedStyle(pages[index].querySelector('.lp-check')!).transform).toBe('rotate(180deg)');
      }
    } finally {
      style.remove();
    }
  });

  it('uses saved totals, aligns part IDs and keeps both clean figures on the redo sheet', () => {
    const { model, pages } = print(source);
    expect(model.main.score).toBe(3);
    expect(model.review.cards.map(c => c.answer)).toEqual(['$a=3$', '$S=6$']);
    expect(model.evidence.focus.label).toBe('(2)');
    expect(pages[1]).toHaveTextContent('找高');
    expect(pages[1].querySelector('.lp-card[data-grade="full"]')).toHaveTextContent('核对结论');
    expect(pages[1].querySelector('.lp-card[data-grade="partial"]')).toHaveTextContent('失分处');
    expect(pages[1].querySelector('.lp-check')).toHaveTextContent('面积加倍');
    expect(pages[2].querySelectorAll('figure')).toHaveLength(2);
    expect(pages[3].querySelectorAll('figure')).toHaveLength(2);
    expect(pages[3].querySelector('.lp-stem')).not.toHaveTextContent('底乘高');
    expect(pages[3].querySelectorAll('.lp-rules > div')).toHaveLength(13);
    expect(pages[3]).toHaveTextContent('老师复核');
  });

  it('constrains long headers, names, three topics and footers to a single ellipsized line', () => {
    const knowledgePoints = ['面积', '相似', '全等'].map(topic => topic.repeat(80));
    const { pages } = print({
      ...source, batch: '期末试卷'.repeat(50), student: '学生'.repeat(60),
      result: { ...result, paperQuestion: { ...paper, knowledgePoints } },
    });
    const style = document.createElement('style');
    style.textContent = readFileSync('src/features/batches/lesson-print/paper.css', 'utf8');
    document.head.append(style);
    try {
      expect(pages[2].querySelector('.lp-heading > span')).toHaveTextContent(knowledgePoints.join(' · '));
      for (const page of pages) {
        for (const selector of ['header span', 'header strong', 'footer span', '.lp-heading > span']) {
          const css = getComputedStyle(page.querySelector(selector)!);
          expect(css.minWidth).toMatch(/^0(px)?$/);
          expect(css.whiteSpace).toBe('nowrap');
          expect(css.overflow).toBe('hidden');
          expect(css.textOverflow).toBe('ellipsis');
        }
      }
    } finally {
      style.remove();
    }
  });

  it.each([
    ['25', '求证两三角形全等。'], ['25（证明题）', '说明两三角形全等的理由。'],
  ])('marks a standalone proof in %s %s and hides the conclusion on page four', (questionNo, stemLatex) => {
    const q = { ...paper, parts: [], stemLatex, analysisLatex: '利用边角边。', answerLatex: '两三角形全等' };
    const { pages } = print({ ...source, result: { ...result, questionNo, paperQuestion: q, partResults: [] } });
    expect(pages[2].querySelector('.lp-step')).toHaveTextContent('□');
    expect(pages[3].querySelector('.lp-check')).toHaveTextContent('见第 3 页');
    expect(pages[3].querySelector('.lp-check')).not.toHaveTextContent(q.answerLatex);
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

  it('retries a replaced image and isolates texture IDs from the original diagram', () => {
    const { container, rerender } = render(<LessonFigures items={[{ image: 'broken', label: '图' }]} />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('[data-missing]')).toBeTruthy();
    rerender(<LessonFigures items={[{ image: 'new', label: '图' }]} />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'new');
    const shaded = '<svg xmlns="http://www.w3.org/2000/svg"><rect id="lines" fill="#dce7f2"/><rect id="lp-dots" fill="#f6e2e0"/></svg>';
    rerender(<LessonFigures explain items={Array(4).fill({ svg: shaded, label: '图' })} />);
    expect(container.querySelectorAll('figure')).toHaveLength(4);
    expect(container.querySelector('.lp-figures')).toHaveStyle('--figure-rows: 2');
    const ids = [...container.querySelectorAll('[id]')].map(el => el.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const figure of container.querySelectorAll('figure')) {
      const patterns = figure.querySelectorAll('pattern');
      expect(patterns).toHaveLength(2);
      const regions = figure.querySelectorAll('.lp-vector rect');
      expect(regions).toHaveLength(2);
      regions.forEach((rect, i) => {
        expect(patterns[i].id).toMatch(/-lp-(dots|lines)$/);
        expect(rect).toHaveAttribute('fill', 'url(#' + patterns[i].id + ')');
      });
    }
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

  it('缺号小问按展示顺序标注，仅有效 ID 可将缺号作答与原题关联', () => {
    const parts = [{ ...first, id: '', partNo: '  ' }, { ...second, partNo: undefined }] as typeof paper.parts;
    const partResults = [{ ...row, partId: undefined, partNo: undefined }, { ...row, partNo: '  ' }] as PartResult[];
    const { model, pages } = print({ ...source, result: { ...result, paperQuestion: { ...paper, parts }, partResults } });
    expect(model.review.unmatched).toBe(1);
    expect(model.review.cards.map(card => card.answer)).toEqual(['$S=6$', undefined]);
    expect(model.review.cards[0].label).toBe('未编号小问 2');
    expect(pages[1]).toHaveTextContent('未编号小问 1（未匹配）');
    for (const page of pages.slice(2)) {
      expect(page).toHaveTextContent('未编号小问 1');
      expect(page).toHaveTextContent('未编号小问 2');
    }
  });

  it('仅当两侧均无 ID 且规范化编号在各自列表中唯一时才回退匹配', () => {
    const part = { ...second, id: '', partNo: '②' };
    const legacy = { ...row, partId: undefined, partNo: ' （２） ' };
    function answers(parts: typeof paper.parts, partResults: PartResult[]) {
      const model = buildLessonPrintModel({ ...source, result: { ...result, paperQuestion: { ...paper, parts }, partResults } });
      return model.review.cards.map(card => card.answer);
    }
    expect(answers([part], [legacy])).toEqual(['$S=6$']);
    const withoutId = { ...part, id: undefined } as unknown as typeof part;
    expect(answers([withoutId], [{ ...legacy, partNo: '1' }])).toEqual([undefined]);
    expect(answers([{ ...withoutId, partNo: ' ' }], [{ ...legacy, partNo: ' ' }])).toEqual([undefined]);
    expect(answers([part], [{ ...legacy, partNo: '1' }])).toEqual([undefined]);
    expect(answers([second], [legacy])).toEqual([undefined]);
    expect(answers([part], [row])).toEqual([undefined]);
    expect(answers([second], [{ ...row, partId: 'other' }])).toEqual([undefined]);
    expect(answers([part, { ...part, partNo: '2' }], [legacy])).toEqual([undefined]);
    expect(answers([part], [legacy, { ...legacy, partNo: '2' }])).toEqual([undefined, undefined]);
    expect(answers([part], [{ ...legacy, partNo: ' ' }])).toEqual([undefined]);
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

  it('prefers the marked original with an answerSliceKey and still tries the crop if loading fails', async () => {
    const { evidence } = buildLessonPrintModel({ ...source, result: {
      ...source.result, answerSliceKey: 'crop.webp',
      answerRegions: [{ page: 1, kind: 'work', source: 'teacher', bbox: [10,20,70,80] }],
    } });
    expect(evidence.slice).toContain('v=crop.webp');
    expect(evidence.pageUrl).toContain('/pages/1');
    const requests: string[] = [];
    vi.stubGlobal('Image', class {
      src = '';
      async decode() { requests.push(this.src); throw new Error('missing'); }
    });
    try {
      const { signal } = new AbortController();
      await loadScan(evidence, signal);
      expect(requests).toEqual([evidence.pageUrl, evidence.slice]);
      requests.length = 0;
      await loadScan({ ...evidence, boxes: [] }, signal);
      expect(requests).toEqual([evidence.slice, evidence.pageUrl]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clips projected boxes at sheet edges and drops invalid, outside and collapsed ones', () => {
    expect(clipToSheet([[-0.01,0.2],[0.8,0.2],[0.8,1.1],[-0.01,1.1]]))
      .toEqual([[0,1],[0,0.2],[0.8,0.2],[0.8,1]]);
    for (const x of [NaN, Infinity, -Infinity]) {
      expect(clipToSheet([[x,0],[1,0],[1,1],[0,1]])).toEqual([]);
    }
    expect(clipToSheet([[-2,0],[-1,0],[-1,1],[-2,1]])).toEqual([]);
    expect(clipToSheet([[0,0],[0,0],[0,1],[0,1]])).toEqual([]);
  });

  it('maps an oblique document back to a rectangle and preserves uncertain borders', () => {
    const { inverse } = projection([[0.1,0.08],[0.9,0.04],[0.98,0.95],[0.04,0.92]]);
    expect(inverse(0.98, 0.95)[0]).toBeCloseTo(1);
    expect(inverse(0.04, 0.92)[1]).toBeCloseTo(1);
    const dark = { data: new Uint8ClampedArray(64), width: 4, height: 4 } as ImageData;
    expect(paperCorners(dark)).toEqual([[0,0],[1,0],[1,1],[0,1]]);
  });
});
