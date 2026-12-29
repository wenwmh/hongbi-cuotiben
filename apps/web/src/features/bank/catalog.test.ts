import { expect, it, vi } from 'vitest';
import type { PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { difficulty, evidencePanels, hasCatalogSvg, listQuestions, loadCatalog, needsVector, type BankQuestion } from './catalog';
import { alternatives, groupQuestions, move, numbered, total } from '../paper-builder/structure';

const q = {
  id: 'one',
  poolStatus: 'verified',
  kind: 'written',
  stemLatex: '求面积',
  defaultMaxScore: 6,
  parts: [],
  knowledgePoints: ['圆'],
} as unknown as PoolQuestionView;
it('跨七页加载 317 道题，保留混合排序和末页', async () => {
  const items = Array.from({ length: 317 }, (_, i) => ({ ...q, id: String(i) }));
  const list = vi
    .spyOn(api, 'listPoolQuestions')
    .mockImplementation(async ({ offset = 0, limit = 50 } = {}) => ({
      items: items.slice(offset, offset + limit),
      total: 317,
    }));
  try {
    const result = await loadCatalog({ q: '面积', mode: 'hybrid' }, new AbortController().signal);
    expect(result.items).toEqual(items);
    expect(list).toHaveBeenLastCalledWith({ q: '面积', mode: 'hybrid', offset: 300, limit: 50 });
  } finally {
    list.mockRestore();
  }
});
it('调整大题顺序后连续编号，小问随分值比例变化', () => {
  const fill = { ...q, kind: 'fill' as const, id: 'two', defaultMaxScore: 3 };
  const multi = {
    ...q,
    parts: [
      { id: 'a', maxScore: 4 },
      { id: 'b', maxScore: 2 },
    ],
  } as PoolQuestionView;
  const groups = move(groupQuestions([multi, fill]), 1, -1);
  const items = groups.flatMap((g) => g.items);
  items[0].score = 9;
  expect(total(items)).toBe(12);
  expect(numbered(items)).toEqual([
    { no: '1', questionId: 'one', maxScore: 9, partScoresOverride: { a: 6, b: 3 } },
    { no: '2', questionId: 'two', maxScore: 3 },
  ]);
});
it('排除已选题、难度不符和无交集考点，缺图不能导出', () => {
  const candidate = { ...q, id: 'alt' };
  expect(
    alternatives(
      q,
      [
        q,
        candidate,
        { ...q, id: 'hard', defaultMaxScore: 12 },
        { ...q, id: 'other', knowledgePoints: ['概率'] },
      ],
      new Set(['one']),
    ),
  ).toEqual([candidate]);
  expect(needsVector({ ...q, figureKind: 'geometry', figureSvg: null })).toBe(true);
  expect(
    needsVector({
      ...q,
      figureKind: 'none',
      parts: [{ figureKind: 'geometry', figureImageKey: 'original.png' }],
    } as PoolQuestionView),
  ).toBe(true);
  expect(
    needsVector({
      ...q,
      figureKind: 'geometry',
      figureSvg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
    }),
  ).toBe(false);
});

// @regression HB-REG-REAL-E2E-20261229
it('无分值题优先读取标注，缺少难度时显示未标注', () => {
  const unscored = { ...q, defaultMaxScore: 0 };
  expect(difficulty(unscored)).toBe('未标注');
  expect(difficulty({ ...unscored, knowledgePoints: ['压轴'] })).toBe('压轴');
  expect(difficulty({ ...unscored, difficulty: 'medium' })).toBe('中等');
});

// @regression HB-REG-REAL-E2E-20261229
it('目录请求保留全部状态与显式候选筛选', async () => {
  const list = vi.spyOn(api, 'listPoolQuestions').mockResolvedValue({ items: [], total: 0 });
  try {
    const signal = new AbortController().signal;
    await loadCatalog({ poolStatus: 'all' }, signal);
    expect(list).toHaveBeenLastCalledWith({ poolStatus: 'all', offset: 0, limit: 50 });
    await listQuestions({ poolStatus: 'candidate' }, signal);
    expect(list).toHaveBeenLastCalledWith({ poolStatus: 'candidate' });
  } finally {
    list.mockRestore();
  }
});

// @regression HB-REG-REAL-E2E-20261229
it('目录识别嵌套选项的矢量图，按证据文件合并面板标签', () => {
  const nested = {
    ...q,
    parts: [{ id: 'p', partNo: '2', structuredOptions: [{ key: 'A', hasFigureSvg: true }] }],
    evidenceImageKey: 'a.png',
    panelEvidence: { 'part/p': 'a.png', 'part/p/option/A': 'b.png' },
  } as unknown as BankQuestion;
  expect(hasCatalogSvg(nested)).toBe(true);
  expect(evidencePanels(nested)).toEqual([
    { key: 'a.png', label: '题干、小问 2' },
    { key: 'b.png', label: '小问 2 · 选项 A' },
  ]);
});
