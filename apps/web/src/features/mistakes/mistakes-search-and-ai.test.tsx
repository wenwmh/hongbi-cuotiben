import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeView, StudentMistakeView } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { StudentMistakesPage } from '@/features/student/StudentMistakesPage';
import {
  formatDeduplicatedMistakeSource,
  getReviewReminder,
  splitHighlightSegments,
} from '@/lib/mistakesApi';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  updateMistake: vi.fn(),
  bulkMistakes: vi.fn(),
  indexMistake: vi.fn(),
  addMistakeCorrection: vi.fn(),
  getMistakeHint: vi.fn(),
  generateSimilarPractice: vi.fn(),
  deleteMistake: vi.fn(),
  createMistake: vi.fn(),
  createTopic: vi.fn(),
  updateTopic: vi.fn(),
  deleteTopic: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyMistakes: vi.fn(),
  patchMyMistake: vi.fn(),
  addMyMistakeCorrection: vi.fn(),
  myCorrectionImageUrl: (id: string, idx: number) => `/api/student/mistakes/${id}/corrections/${idx}/image`,
}));

const mockMistakesApi = vi.hoisted(() => ({
  addTeacherCorrectionWithImage: vi.fn(),
  teacherCorrectionImageUrl: (id: string, idx: number) => `/api/mistakes/${id}/corrections/${idx}/image`,
  checkMistakeCorrection: vi.fn(),
  searchMistakesByImage: vi.fn(),
  checkStudentMistakeCorrection: vi.fn(),
  searchStudentMistakesByImage: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: { ...actual.studentApi, ...mockStudentApi },
  };
});

vi.mock('@/lib/mistakesApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mistakesApi')>();
  return {
    ...actual,
    mistakesApi: { ...actual.mistakesApi, ...mockMistakesApi },
  };
});

const oldIso = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString();
const recentIso = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();

const mCoord: MistakeView = {
  id: 'm-coord',
  ownerId: 'u1',
  questionResultId: 'qr-1',
  paperQuestionId: null,
  title: '平面直角坐标系两点距离',
  stemLatex: '在平面直角坐标系中，求点 $A(2,3)$ 与 $B(-1,7)$ 的距离。',
  studentWrongLatex: '写成 $3$',
  analysisLatex: '距离公式 $\\sqrt{(2+1)^2+(3-7)^2} = 5$。',
  figureSvg: null,
  figureImageKey: null,
  figureMode: 'auto',
  topicIds: [],
  favorite: true,
  mastered: false,
  corrections: [
    {
      createdAt: oldIso,
      answer: '代入距离公式得 $\\sqrt{9+16} = 5$',
    },
  ],
  similarItems: [],
  normalizedText: '在平面直角坐标系中求两点距离',
  embedding: null,
  embeddingSpace: '',
  createdAt: oldIso,
  updatedAt: oldIso,
  source: {
    batchId: 'b1',
    batchTitle: '整卷批改 · 12-09 22:58',
    submissionId: 's1',
    submissionLabel: '整卷批改 · 12-09 22:58',
    questionResultId: 'qr-1',
    questionNo: '12',
    page: 1,
  },
};

const mQuad: MistakeView = {
  ...mCoord,
  id: 'm-quad',
  questionResultId: null,
  title: '二次函数顶点配方',
  stemLatex: '已知抛物线 $y = x^2 - 2x + 3$，求顶点坐标。',
  favorite: false,
  mastered: true,
  corrections: [],
  createdAt: recentIso,
  updatedAt: recentIso,
  source: null,
};

const studentMistake: StudentMistakeView = {
  id: 'sm-1',
  title: '含参一元二次方程根的讨论',
  stemLatex: '关于 $x$ 的一元二次方程 $mx^2 + 2x - 1 = 0$ 有两个不等实根，求 $m$ 范围。',
  studentWrongLatex: '$m > -1$',
  analysisLatex: '需满足 $m \\ne 0$ 且 $\\Delta = 4 + 4m > 0$。',
  figureSvg: null,
  favorite: false,
  mastered: false,
  correctionCount: 1,
  corrected: true,
  corrections: [
    {
      index: 0,
      createdAt: oldIso,
      answer: '$m > -1$ 且 $m \\ne 0$',
      hasImage: false,
      imageMime: null,
    },
  ],
  source: {
    classId: 'c1',
    className: '八年级（1）班',
    assignmentId: 'a1',
    assignmentTitle: '周测一',
    questionResultId: 'qr-s1',
    questionNo: '14',
    page: 1,
    showAnswers: true,
  },
  createdAt: oldIso,
  updatedAt: oldIso,
};

function renderPage(initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/mistakes" element={<MistakesPage />} />
          <Route path="/student/mistakes" element={<StudentMistakesPage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

describe('错题本纯工具函数', () => {
  it('来源去重、艾宾浩斯复习提醒与命中高亮切分正确工作', () => {
    expect(
      formatDeduplicatedMistakeSource({
        batchId: 'b1',
        batchTitle: '整卷批改 · 12-09 22:58',
        submissionId: 's1',
        submissionLabel: '整卷批改 · 12-09 22:58',
        questionResultId: null,
        questionNo: '',
        page: 1,
      }),
    ).toBe('整卷批改 · 12-09 22:58');

    expect(
      formatDeduplicatedMistakeSource({
        batchId: 'b1',
        batchTitle: '期中数学卷',
        submissionId: 's1',
        submissionLabel: '张三',
        questionResultId: null,
        questionNo: '',
        page: 1,
      }),
    ).toBe('期中数学卷 · 张三');

    const nowMs = Date.parse('2026-12-10T00:00:00Z');
    expect(
      getReviewReminder({ mastered: true, createdAt: '2026-12-01T00:00:00Z', corrections: [] }, nowMs),
    ).toBeNull();
    expect(
      getReviewReminder({ mastered: false, createdAt: '2026-12-08T00:00:00Z', corrections: [] }, nowMs),
    ).toBeNull();
    expect(
      getReviewReminder({ mastered: false, createdAt: '2026-12-05T00:00:00Z', corrections: [] }, nowMs),
    ).toEqual({ due: true, days: 5, label: '待复盘 · 5 天未练' });

    const segs = splitHighlightSegments('在平面直角坐标系中求距离', ['坐标系', '距离']);
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(['坐标系', '距离']);
  });
});

describe('教师端错题本：命中程度、焦点重置、来源去重、拍照搜题与 AI 订正复批', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({
      id: 'u1',
      username: 'teacher_a',
      role: 'teacher',
      disabled: false,
      prefs: {},
      createdAt: oldIso,
    });
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([mCoord, mQuad]);
    mockApi.updateMistake.mockResolvedValue({ ...mCoord, mastered: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('展示真实总览计数（切智能语义不归零）、来源去重、待复盘提醒与 ?id= 深链', async () => {
    renderPage('/mistakes?id=m-quad');

    // ?id=m-quad 深链直接聚焦 mQuad
    expect(await screen.findByRole('heading', { name: mQuad.title })).toBeInTheDocument();

    // 真实总览计数：共 2 题 · 待攻克 1 · 已掌握 1
    expect(screen.getByText(/共 2 题 · 待攻克 1 · 已掌握 1/)).toBeInTheDocument();

    // 来源去重：不出现重复两份「整卷批改 · 12-09 22:58」
    const list = screen.getByRole('list', { name: '错题列表' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0]).getByText('来源：整卷批改 · 12-09 22:58 · P1')).toBeInTheDocument();
    expect(within(items[0]).getByText(/待复盘 · \d+ 天未练/)).toBeInTheDocument();

    // 切到「智能语义」未搜时，头部依然保留真实总览统计，绝不归零
    fireEvent.click(screen.getByRole('button', { name: /智能语义/ }));
    expect(screen.getByText(/共 2 题 · 待攻克 1 · 已掌握 1/)).toBeInTheDocument();
  });

  it('搜索后自动重置焦点至第 1 条结果、渲染命中程度徽标与高亮，并支持拍照搜题与 AI 复批闭环', async () => {
    const searchResult: MistakeView = {
      ...mCoord,
      matchMeta: {
        score: 96,
        tier: 'exact',
        label: '精准命中',
        channels: ['keyword', 'semantic'],
        matchedTerms: ['坐标系'],
      },
    };
    mockApi.searchMistakes.mockResolvedValueOnce([searchResult, mQuad]);
    mockMistakesApi.searchMistakesByImage.mockResolvedValueOnce({
      extractedQuery: '坐标系 两点距离',
      extractedSummary: '平面直角坐标系两点距离公式',
      items: [
        {
          ...searchResult,
          matchMeta: { ...searchResult.matchMeta!, channels: ['keyword', 'image'] },
        },
      ],
    });
    mockMistakesApi.checkMistakeCorrection.mockResolvedValueOnce({
      review: {
        verdict: 'correct',
        summary: '距离公式代入完全正确，结果 $5$ 无误。',
        missingPoints: [],
        suggestMastered: true,
        model: 'mock-v1',
        checkedAt: recentIso,
      },
      mistake: {
        ...mCoord,
        corrections: [
          {
            ...mCoord.corrections[0],
            aiReview: {
              verdict: 'correct',
              summary: '距离公式代入完全正确，结果 $5$ 无误。',
              missingPoints: [],
              suggestMastered: true,
              model: 'mock-v1',
              checkedAt: recentIso,
            },
          },
        ],
      },
    });

    renderPage('/mistakes');
    expect(await screen.findByRole('heading', { name: mCoord.title })).toBeInTheDocument();

    // 先手动选中第 2 条
    const list = screen.getByRole('list', { name: '错题列表' });
    fireEvent.click(within(list).getByRole('button', { name: mQuad.title }));
    expect(await screen.findByRole('heading', { name: mQuad.title })).toBeInTheDocument();

    // 切智能语义并搜索 -> 焦点自动重置回第 1 条 mCoord，展示命中程度徽标与 <mark> 高亮
    fireEvent.click(screen.getByRole('button', { name: /智能语义/ }));
    fireEvent.change(screen.getByPlaceholderText(/本地免配置向量/), { target: { value: '坐标系' } });
    fireEvent.click(screen.getByRole('button', { name: '查' }));

    expect(await screen.findByRole('heading', { name: mCoord.title })).toBeInTheDocument();
    expect(screen.getByText('精准命中 96%')).toBeInTheDocument();
    const listAfter = screen.getByRole('list', { name: '错题列表' });
    expect(listAfter.querySelectorAll('mark').length).toBeGreaterThan(0);

    // 拍照搜题 -> 显示横幅
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'q.png', {
      type: 'image/png',
    });
    fireEvent.change(screen.getByLabelText('上传拍照搜题图片'), { target: { files: [pngFile] } });
    expect(await screen.findByText(/平面直角坐标系两点距离公式/)).toBeInTheDocument();
    expect(screen.getByText(/命中 1 道同类错题/)).toBeInTheDocument();

    // 点击已有订正记录的「AI 复批」 -> 展示复批卡 + 1 键标为已掌握
    fireEvent.click(screen.getByRole('button', { name: 'AI 复批' }));
    expect(await screen.findByText('✓ 订正正确')).toBeInTheDocument();
    expect(screen.getByText(/距离公式代入完全正确/)).toBeInTheDocument();
    // 复批卡片里的「标为已掌握」快捷按钮可用
    const masterBtns = screen.getAllByRole('button', { name: '标为已掌握' });
    expect(masterBtns.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(masterBtns[masterBtns.length - 1]);
    await waitFor(() => {
      expect(mockApi.updateMistake).toHaveBeenCalledWith('m-coord', { mastered: true });
    });
  });
});

describe('学生端错题本：命中程度、拍照找同类错题、待复盘提醒与 AI 订正复批', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStudentApi.listMyMistakes.mockResolvedValue([
      {
        ...studentMistake,
        matchMeta: {
          score: 91,
          tier: 'exact',
          label: '精准命中',
          channels: ['keyword'],
          matchedTerms: ['一元二次方程'],
        },
      },
    ]);
    mockStudentApi.patchMyMistake.mockResolvedValue({ ...studentMistake, mastered: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('展示命中程度徽标与待复盘提醒，支持拍照搜题与 AI 检查订正后一键标为已掌握', async () => {
    mockMistakesApi.searchStudentMistakesByImage.mockResolvedValueOnce({
      extractedQuery: '一元二次方程 判别式',
      extractedSummary: '含参一元二次方程根的讨论',
      items: [
        {
          ...studentMistake,
          matchMeta: {
            score: 88,
            tier: 'exact',
            label: '精准命中',
            channels: ['keyword', 'image'],
            matchedTerms: ['一元二次方程'],
          },
        },
      ],
    });
    mockMistakesApi.checkStudentMistakeCorrection.mockResolvedValueOnce({
      review: {
        verdict: 'correct',
        summary: '同时满足 $m \\ne 0$ 与 $\\Delta > 0$，订正完全正确！',
        missingPoints: [],
        suggestMastered: true,
        model: 'mock-shared',
        checkedAt: recentIso,
      },
      mistake: {
        ...studentMistake,
        correctionCount: 2,
        corrections: [
          ...studentMistake.corrections,
          {
            index: 1,
            createdAt: recentIso,
            answer: '$m > -1$ 且 $m \\ne 0$',
            hasImage: false,
            imageMime: null,
            aiReview: {
              verdict: 'correct',
              summary: '同时满足 $m \\ne 0$ 与 $\\Delta > 0$，订正完全正确！',
              missingPoints: [],
              suggestMastered: true,
              model: 'mock-shared',
              checkedAt: recentIso,
            },
          },
        ],
      },
    });

    renderPage('/student/mistakes');
    expect(await screen.findByRole('heading', { name: studentMistake.title })).toBeInTheDocument();
    expect(screen.getByText('精准命中 91%')).toBeInTheDocument();
    expect(screen.getByText(/待复盘 · \d+ 天未练/)).toBeInTheDocument();

    // 拍照找同类错题
    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'photo.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByLabelText('拍照找同类错题文件选择'), { target: { files: [photo] } });
    expect(await screen.findByText(/命中 1 道同类错题/)).toBeInTheDocument();
    expect(screen.getByText('精准命中 88%')).toBeInTheDocument();

    // 输入订正并点「AI 检查订正」
    fireEvent.change(screen.getByLabelText('订正答案与解题思路'), {
      target: { value: '$m > -1$ 且 $m \\ne 0$' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'AI 检查订正' }));

    expect(await screen.findByText('✓ 订正正确')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '一键标为已掌握' }));
    await waitFor(() => {
      expect(mockStudentApi.patchMyMistake).toHaveBeenCalledWith('sm-1', { mastered: true });
    });
  });
});
