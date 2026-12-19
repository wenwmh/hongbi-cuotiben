import { expect, it } from 'vitest';
import { extractPaper, gradeSubmission } from './index.js';

const pages = [6, 7].map((page) => ({ page, data: 'aW1n' }));
const bbox = [800, 600, 950, 740];

it('主页面只采信同页锚点，缺页作答框不能继承越窗的主页面', async () => {
  const row = { page: 6, verdict: 'wrong', score: 0, max_score: 1, answer_regions: [{ page: 7, bbox }] };
  const rows = await gradeSubmission({
    pages,
    ask: async () => ({ results: [
      { ...row, question_no: '1' },
      { ...row, question_no: '2', anchor_y: 233 },
      { ...row, question_no: '3', answer_regions: [...row.answer_regions, { bbox }] },
      { ...row, question_no: '4', page: 99, anchor_y: 233, answer_regions: [{ bbox }, ...row.answer_regions] },
      { ...row, question_no: '5', figure_bbox: bbox, figure_page: 99 },
      { ...row, question_no: '6', anchor_y: 670 },
      { ...row, question_no: '7', anchor_y: 669 },
    ] }),
  });
  expect(rows[0]).toMatchObject({ page: 6, pages: [6, 7], anchorY: null, answerRegions: [{ page: 7, bbox }] });
  expect(rows[1].anchorY).toBe(233);
  expect(rows[2].anchorY).toBe(670);
  expect(rows[3]).toMatchObject({ anchorY: null, status: 'needs_review', answerRegions: [{ page: 7, bbox }] });
  expect(rows[4].figureBbox).toBeUndefined();
  expect(rows[5]).toMatchObject({ page: 6, anchorY: 670, answerRegions: [{ page: 7, bbox }] });
  expect(rows[6]).toMatchObject({ page: 6, anchorY: 669, answerRegions: [{ page: 7, bbox }] });
});

it('省略主页面时，多页不把无页码框挂到 P1，单页保留合法取图', async () => {
  const row = {
    question_no: '1', verdict: 'wrong', score: 0, max_score: 1,
    anchor_y: 120, answer_regions: [{ bbox }], figure_bbox: bbox,
  };
  const ask = async () => ({ results: [row] });
  const [multi] = await gradeSubmission({ pages: [{ page: 1, data: 'aW1n' }, ...pages], ask });
  expect(multi).toMatchObject({ anchorY: null, answerRegions: [], status: 'ok' });
  expect(multi.figureBbox).toBeUndefined();
  const [single] = await gradeSubmission({ pages: pages.slice(1), ask });
  expect(single).toMatchObject({ anchorY: 120, answerRegions: [{ page: 7, bbox }], figurePage: 7 });
});

it('提卷只在有确切页码时传递配图框，单页允许省略页码，显式越界和格式错误仍保留题目', async () => {
  const question = { kind: 'written', stemLatex: '求解', maxScore: 1, figure_bbox: bbox };
  for (const window of [pages, pages.slice(1)]) {
    const rows = await extractPaper({
      pages: window,
      ask: async () => ({ questions: [
        { ...question, no: '1', figure_page: 7 },
        { ...question, no: '2' },
        { ...question, no: '3', figure_page: 99 },
        { ...question, no: '4', figure_page: 'bad' },
      ] }),
    });
    expect(rows.map((r) => r.no)).toEqual(['1', '2', '3', '4']);
    expect(rows[0]).toMatchObject({ figurePage: 7, figureBbox: bbox });
    if (window.length === 1) expect(rows[1]).toMatchObject({ figurePage: 7, figureBbox: bbox });
    for (const r of rows.slice(window.length === 1 ? 2 : 1)) {
      expect(r.figureBbox).toBeUndefined();
      expect(r.figurePage).toBeUndefined();
    }
  }
});

it('同页串联填空题出现重叠或逆序时附加定位待确认告警，且不篡改原评分', async () => {
  const rows = await gradeSubmission({
    pages: [{ page: 3, data: 'aW1n' }],
    ask: async () => ({
      results: [
        {
          question_no: '12',
          page: 3,
          answer_regions: [{ page: 3, bbox: [60, 420, 920, 500], kind: 'work' }],
          verdict: 'correct',
          score: 3,
          max_score: 3,
          student_answer_latex: '100^\\circ',
          comment: '正确',
        },
        {
          question_no: '13',
          page: 3,
          answer_regions: [{ page: 3, bbox: [60, 300, 920, 380], kind: 'work' }],
          verdict: 'correct',
          score: 3,
          max_score: 3,
          student_answer_latex: '12',
          comment: '正确',
        },
      ],
    }),
  });
  expect(rows[0].positionWarning).toContain('纵向倒序');
  expect(rows[1].positionWarning).toContain('纵向倒序');
  expect(rows[0].score).toBe(3);
  expect(rows[0].status).toBe('ok');
  expect(rows[1].score).toBe(3);
  expect(rows[1].status).toBe('ok');
});
