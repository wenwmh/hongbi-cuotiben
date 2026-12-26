import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { PaperDetail, QuestionResult, SubmissionDetail } from '@hongbi/schema';
import type { PromptScope, PromptTemplateView } from '@/lib/api';
import { ERROR_TAG_META, ERROR_TAG_OPTIONS } from '@/lib/format';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listProviders: vi.fn(),
  listPromptTemplates: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  downloadBatchExport: vi.fn(),
  listClasses: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  updatePaperQuestion: vi.fn(),
  mergePaperQuestions: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(),
  undoResult: vi.fn(),
  downloadSubmissionPdf: vi.fn(),
  fetchSubmissionPdfBlob: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

import { api } from '@/lib/api';

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_wang',
  role: 'teacher' as const,
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto' as const,
    defaultHighRes: false,
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const BUILTIN_TEMPLATES: PromptTemplateView[] = [
  {
    id: 'builtin-grade-strict',
    ownerId: null,
    scope: 'grade',
    name: '中高考严格过程版',
    description: '',
    body: '严格核查过程。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-extract-fidelity',
    ownerId: null,
    scope: 'extract_paper',
    name: '高保真试卷提取版',
    description: '',
    body: '高保真转录。',
    builtin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const samplePaperDetail: PaperDetail = {
  id: 'p1',
  ownerId: 'u1',
  title: '九年级二次函数压轴专练',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: 'builtin-extract-fidelity',
  sourceFiles: [{ key: 'p1/orig.pdf', mime: 'application/pdf', name: 'paper.pdf', bytes: 2048 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '\\section*{九年级二次函数压轴专练}',
  pageCount: 2,
  progressText: '',
  error: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
  questions: [
    {
      id: 'pq-written',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 0,
      no: '22',
      kind: 'written',
      maxScore: 8,
      stemLatex: '已知二次函数 $y = ax^2 + bx + c$，求最值并证明存在性。',
      optionsJson: [],
      answerLatex: '$y_{\\min} = -4$',
      analysisLatex: '先配方再分类讨论。',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['二次函数'],
      rubric: [
        { id: 'r-1', step: '正确求得解析式', points: 3, rule: '系数正确即可得满分' },
        { id: 'r-2', step: '分类讨论顶点与区间位置', points: 5, rule: '漏掉边界情况扣 2 分' },
      ],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
    {
      id: 'pq-choice',
      paperId: 'p1',
      ownerId: 'u1',
      orderIndex: 1,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '下列方程有实根的是？',
      optionsJson: ['A. $x^2 + 1 = 0$', 'B. $x^2 - 1 = 0$'],
      answerLatex: 'B',
      analysisLatex: '',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: [],
      rubric: [],
      normalizedText: '',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
  ],
};

const sampleBatchDetail = {
  id: 'b1',
  ownerId: 'u1',
  title: '初三数学一模批改',
  classId: null,
  paperId: 'p1',
  providerId: null,
  promptTemplateId: 'builtin-grade-strict',
  highRes: false,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  paper: { id: 'p1', title: '九年级二次函数压轴专练', subject: '数学', status: 'done' as const },
  submissions: [
    {
      id: 's1',
      batchId: 'b1',
      studentId: null,
      label: '李明',
      sourceFiles: [{ key: 's1/a.pdf', mime: 'application/pdf' as const, name: 'liming.pdf', bytes: 4096 }],
      pageCount: 4,
      status: 'done' as const,
      progressText: '',
      error: null,
      totalScore: 5,
      maxScore: 16,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    },
  ],
};

function makeSubmissionDetail(overrides?: Partial<QuestionResult>): SubmissionDetail {
  const baseResult1: SubmissionDetail['results'][number] = {
    id: 'res-1',
    submissionId: 's1',
    paperQuestionId: 'pq-written',
    orderIndex: 0,
    questionNo: '22',
    page: 3,
    pages: [3, 4],
    anchorY: 280,
    verdict: 'partial',
    score: 5,
    maxScore: 8,
    status: 'needs_review',
    studentAnswerLatex: '$y = x^2 - 2x - 3$',
    studentSteps: ['由题意代入点 $(0,-3)$ 得 $c=-3$', '配方得 $y=(x-1)^2-4$', '当 $x=1$ 时取最小值 $-4$'],
    stepScores: [
      { stepId: 'r-1', step: '正确求得解析式', score: 3, maxScore: 3, note: '代入无误' },
      { stepId: 'r-2', step: '分类讨论顶点与区间位置', score: 2, maxScore: 5, note: '漏掉区间右侧情形' },
    ],
    stepScoresOverridden: false,
    errorTag: 'case_miss',
    comment: '分类讨论漏解',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: '2026-04-01T00:00:00.000Z',
    paperQuestion: samplePaperDetail.questions[0],
    ...overrides,
  };

  const baseResult2: SubmissionDetail['results'][number] = {
    id: 'res-2',
    submissionId: 's1',
    paperQuestionId: 'pq-written',
    orderIndex: 1,
    questionNo: '23',
    page: 4,
    pages: [4],
    anchorY: 500,
    verdict: 'wrong',
    score: 0,
    maxScore: 8,
    status: 'ok',
    studentAnswerLatex: '',
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
    comment: '',
    wrongExcerptLatex: null,
    teacherOverridden: false,
    aiMeta: null,
    recheck: null,
    updatedAt: '2026-04-01T00:00:00.000Z',
    paperQuestion: samplePaperDetail.questions[0],
  };

  return {
    ...sampleBatchDetail.submissions[0],
    results: [baseResult1, baseResult2],
  };
}

describe('PR #3B Rubric 采分点、先抄后评步骤、跨页跳转、错因标签与讲评导出', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listBatches.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([]);
    mockApi.getPaper.mockResolvedValue(samplePaperDetail);
    mockApi.getBatch.mockResolvedValue(sampleBatchDetail);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(makeSubmissionDetail());
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockApi.downloadBatchExport.mockResolvedValue(undefined);
    mockApi.downloadSubmissionPdf.mockResolvedValue(undefined);
    mockApi.fetchSubmissionPdfBlob.mockResolvedValue(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
    mockApi.listPromptTemplates.mockImplementation(async (scope?: PromptScope) =>
      scope ? BUILTIN_TEMPLATES.filter((t) => t.scope === scope) : BUILTIN_TEMPLATES,
    );
  });

  it('format.ts 与 api.ts 工具函数契约：ERROR_TAG 映射、submissionPdfUrl 与 batchExportUrl', () => {
    expect(ERROR_TAG_OPTIONS).toHaveLength(7);
    expect(ERROR_TAG_META.calculation.label).toBe('计算/符号笔误');
    expect(ERROR_TAG_META.concept.label).toBe('公式/概念错误');
    expect(ERROR_TAG_META.reading.label).toBe('审题/漏条件');
    expect(ERROR_TAG_META.case_miss.label).toBe('分类讨论漏解');
    expect(ERROR_TAG_META.strategy.label).toBe('思路/辅助线缺失');
    expect(ERROR_TAG_META.blank.label).toBe('空白未作答');
    expect(ERROR_TAG_META.other.label).toBe('其他错因');

    expect(api.submissionPdfUrl('sub-1')).toBe('/api/submissions/sub-1/export.pdf');
    expect(api.submissionPdfUrl('sub-1', 'compact')).toBe('/api/submissions/sub-1/export.pdf');
    expect(api.submissionPdfUrl('sub-1', 'detailed')).toBe(
      '/api/submissions/sub-1/export.pdf?mode=detailed',
    );

    expect(api.batchExportUrl('b1', 'csv')).toBe('/api/batches/b1/export/csv');
    expect(api.batchExportUrl('b1', 'csv', 'detailed')).toBe('/api/batches/b1/export/csv');
    expect(api.batchExportUrl('b1', 'zip')).toBe('/api/batches/b1/export/zip');
    expect(api.batchExportUrl('b1', 'zip', 'compact')).toBe('/api/batches/b1/export/zip');
    expect(api.batchExportUrl('b1', 'zip', 'detailed')).toBe(
      '/api/batches/b1/export/zip?mode=detailed',
    );
  });
});
