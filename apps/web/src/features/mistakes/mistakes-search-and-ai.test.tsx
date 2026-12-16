import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeView, StudentMistakeView } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { MistakesPage, clusterMistakes } from '@/features/mistakes/MistakesPage';
import { StudentMistakesPage } from '@/features/student/StudentMistakesPage';
import {
  formatDeduplicatedMistakeSource,
  getReviewReminder,
  splitHighlightSegments,
} from '@/lib/mistakesApi';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  mistakeOverview: vi.fn().mockResolvedValue({ total: 0, highFrequency: 0, students: [] }),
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

describe('教师端班级高频错题池：共性归集、单一混合搜索、焦点重置、班级学生联动与拍照搜题', () => {
  const mCoordStu2: MistakeView = {
    ...mCoord,
    id: 'm-coord-2',
    questionResultId: 'qr-1b',
    paperQuestionId: 'pq-coord',
    studentWrongLatex: '写成 $4$',
    createdAt: recentIso,
    updatedAt: recentIso,
    source: {
      batchId: 'b1',
      batchTitle: '期中数学检测',
      submissionId: 's2',
      submissionLabel: '周明远',
      questionResultId: 'qr-1b',
      questionNo: '12',
      page: 1,
      classId: 'cls-1',
      className: '八年级 3 班',
      studentId: 'stu-zhou',
    },
  };
  const mCoordStu1: MistakeView = {
    ...mCoord,
    paperQuestionId: 'pq-coord',
    source: {
      ...mCoord.source!,
      batchTitle: '期中数学检测',
      submissionLabel: '林知夏',
      classId: 'cls-1',
      className: '八年级 3 班',
      studentId: 'stu-lin',
    },
  };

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
    mockApi.listClasses.mockResolvedValue([
      { id: 'cls-1', ownerId: 'u1', name: '八年级 3 班', code: '382914', createdAt: oldIso },
    ]);
    mockApi.listClassStudents.mockResolvedValue([
      { id: 'stu-lin', username: '林知夏', role: 'student', disabled: false, prefs: {}, createdAt: oldIso },
      { id: 'stu-zhou', username: '周明远', role: 'student', disabled: false, prefs: {}, createdAt: oldIso },
    ]);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([mCoordStu1, mCoordStu2, mQuad]);
    mockApi.updateMistake.mockResolvedValue({ ...mCoordStu1, favorite: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('自动归集同题共性失分学生、移除学生个人刷题/工程模式控件，并支持 ?id= 深链一次性消费', async () => {
    const clusters = clusterMistakes([mCoordStu1, mCoordStu2, mQuad], 'freq');
    expect(clusters).toHaveLength(2);
    expect(clusters[0].errorCount).toBe(2);
    expect(clusters[0].studentNames).toEqual(['林知夏', '周明远']);

    renderPage('/mistakes?id=m-quad');

    // ?id=m-quad 深链首次命中 mQuad
    expect(await screen.findByRole('heading', { name: mQuad.title })).toBeInTheDocument();

    // 已彻底移除模仿学生刷题的分段控件、主流程标为已掌握与工程三档搜索模式
    expect(screen.queryByRole('button', { name: '全部状态' })).toBeNull();
    expect(screen.queryByRole('button', { name: '待攻克' })).toBeNull();
    expect(screen.queryByRole('button', { name: '已掌握' })).toBeNull();
    expect(screen.queryByRole('button', { name: '标为已掌握' })).toBeNull();
    expect(screen.queryByRole('button', { name: /智能语义/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /AI 精排/ })).toBeNull();
    expect(screen.queryByText(/本地免配置向量/)).toBeNull();

    // 头部总览展示共性错题与高频统计，列表中清晰展示「共 2 人失分：林知夏、周明远」
    expect(screen.getByText(/共 2 道共性错题 · 高频共错 1 道/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: '错题列表' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText('共 2 人失分：林知夏、周明远')).toBeInTheDocument();

    // 切换排序至「最新归集」时严格重置焦点到新列表第 1 项，不残留旧深链焦点
    fireEvent.click(screen.getByRole('button', { name: '最新归集' }));
    expect(await screen.findByRole('heading', { name: mCoordStu1.title })).toBeInTheDocument();
    expect(screen.getByText('典型学生错解抽样')).toBeInTheDocument();
  });

  it('单一混合搜索框直连 hybrid 检索、展示命中程度与高亮、每次新搜索严格重置焦点，并支持 URL ?classId=&studentId= 穿透与拍照搜题', async () => {
    const searchResult: MistakeView = {
      ...mCoordStu1,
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

    renderPage('/mistakes?classId=cls-1&studentId=stu-lin');
    await waitFor(() => expect(mockApi.mistakeOverview).toHaveBeenCalledWith('cls-1'));
    expect(mockApi.listMistakes).not.toHaveBeenCalledWith({});
    expect(await screen.findByRole('heading', { name: mCoordStu1.title })).toBeInTheDocument();
    expect(screen.getByText(/正在查看学生/)).toBeInTheDocument();
    await waitFor(() => {
      expect(mockApi.listMistakes).toHaveBeenCalledWith(
        expect.objectContaining({ classId: 'cls-1', studentId: 'stu-lin' }),
      );
    });

    // 先手动选中第 2 条
    const list = screen.getByRole('list', { name: '错题列表' });
    fireEvent.click(within(list).getByRole('button', { name: mQuad.title }));
    expect(await screen.findByRole('heading', { name: mQuad.title })).toBeInTheDocument();

    // 直接在单一搜索框提交搜索 -> 自动走 hybrid 检索、重置焦点回第 1 条、渲染命中程度与 <mark> 高亮
    fireEvent.change(screen.getByPlaceholderText('搜索题干、公式片段或考点…'), {
      target: { value: '坐标系' },
    });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));

    await waitFor(() => {
      expect(mockApi.searchMistakes).toHaveBeenCalledWith(
        expect.objectContaining({
          q: '坐标系',
          mode: 'hybrid',
          classId: 'cls-1',
          studentId: 'stu-lin',
        }),
      );
    });
    expect(await screen.findByRole('heading', { name: mCoordStu1.title })).toBeInTheDocument();
    expect(screen.getAllByText('精准命中 96%').length).toBeGreaterThanOrEqual(1);
    const listAfter = screen.getByRole('list', { name: '错题列表' });
    expect(listAfter.querySelectorAll('mark').length).toBeGreaterThan(0);

    // 拍照搜题 -> 透传当前班级/学生筛选、显示识别横幅并命中同类错题
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'q.png', {
      type: 'image/png',
    });
    fireEvent.change(screen.getByLabelText('上传拍照搜题图片'), { target: { files: [pngFile] } });
    expect(await screen.findByText(/平面直角坐标系两点距离公式/)).toBeInTheDocument();
    expect(screen.getByText(/命中 1 道同类错题/)).toBeInTheDocument();
    expect(mockMistakesApi.searchMistakesByImage).toHaveBeenCalledWith(
      expect.objectContaining({
        classId: 'cls-1',
        studentId: 'stu-lin',
      }),
    );
  });

  it('共性错题簇内收藏、专题标签、绑定原题与删除同步作用于全簇全部成员，绝不拆碎簇', async () => {
    mockApi.listTopics.mockResolvedValue([
      { id: 't1', ownerId: 'u1', title: '解析几何', createdAt: oldIso },
    ]);
    mockApi.bulkMistakes.mockResolvedValue({ updated: 2 });
    mockApi.indexMistake.mockResolvedValueOnce({
      mistake: mCoordStu1,
      candidates: [
        {
          id: 'pq-bound-9',
          paperId: 'paper-1',
          ownerId: 'u1',
          orderIndex: 0,
          no: '9',
          kind: 'written',
          maxScore: 8,
          stemLatex: '在平面直角坐标系中，求 $A(1,2)$ 与 $B(4,6)$ 两点间距离。',
          optionsJson: [],
          answerLatex: '5',
          analysisLatex: '两点间距离公式',
          figureSvg: null,
          figureTikz: null,
          figureCaption: null,
          figureImageKey: null,
          figureMode: 'auto',
          knowledgePoints: ['解析几何'],
          rubric: [],
          normalizedText: '',
          embedding: null,
          embeddingSpace: '',
          createdAt: oldIso,
          updatedAt: oldIso,
        },
      ],
    });
    mockApi.updateMistake.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
      ...(id === mCoordStu2.id ? mCoordStu2 : mCoordStu1),
      ...patch,
    }));

    renderPage('/mistakes');
    expect(await screen.findByRole('heading', { name: mCoordStu1.title })).toBeInTheDocument();

    // 1. 取消收藏全簇（mCoord 初始 favorite: true）-> 走 bulkMistakes 作用于全簇成员
    fireEvent.click(screen.getByRole('button', { name: '已收藏' }));
    await waitFor(() => {
      expect(mockApi.bulkMistakes).toHaveBeenCalledWith({
        ids: ['m-coord', 'm-coord-2'],
        action: 'unfavorite',
      });
    });

    // 2. 详情区打专题标签 -> 走 bulkMistakes add_topic 作用于全簇
    const detailPane = document.querySelector('[data-slot="mistakes-detail-pane"]') as HTMLElement;
    fireEvent.click(await within(detailPane).findByRole('button', { name: '解析几何' }));
    await waitFor(() => {
      expect(mockApi.bulkMistakes).toHaveBeenCalledWith({
        ids: ['m-coord', 'm-coord-2'],
        action: 'add_topic',
        topicId: 't1',
      });
    });

    // 3. 绑定题库原题 -> 对簇内全部成员同步 updateMistake({ paperQuestionId })
    fireEvent.click(screen.getByRole('button', { name: /查相似题库原题/ }));
    expect(await screen.findByText(/相似 #1/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '归并绑定' }));
    await waitFor(() => {
      expect(mockApi.updateMistake).toHaveBeenCalledWith('m-coord', { paperQuestionId: 'pq-bound-9' });
      expect(mockApi.updateMistake).toHaveBeenCalledWith('m-coord-2', { paperQuestionId: 'pq-bound-9' });
    });

    // 4. 删除共性簇 -> 弹窗明示全部 2 条学生错题记录并调用 bulkMistakes delete
    fireEvent.click(screen.getByRole('button', { name: '删除错题' }));
    const alert = await screen.findByRole('alertdialog');
    expect(within(alert).getByText(/全部 2 条学生错题记录/)).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(mockApi.bulkMistakes).toHaveBeenCalledWith({
        ids: ['m-coord', 'm-coord-2'],
        action: 'delete',
      });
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
