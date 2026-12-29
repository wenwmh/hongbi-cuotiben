import { readdirSync, readFileSync } from 'node:fs';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentClassView,
  StudentMistakeView,
  User,
} from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { StudentShell } from './StudentShell';
import { StudentAssignmentsPage } from './StudentAssignmentsPage';
import { StudentAssignmentDetailPage } from './StudentAssignmentDetailPage';
import {
  classifyStudentAssignmentBucket,
  formatSelectedFilesSummary,
} from './studentUi';
import {
  clearAllStudentDrafts,
  setStudentAssignmentDraft,
} from './studentDraftCache';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  logout: vi.fn(),
  scanImage: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyClasses: vi.fn(),
  joinClass: vi.fn(),
  leaveClass: vi.fn(),
  listMyAssignments: vi.fn(),
  getMyAssignment: vi.fn(),
  submitMyAssignment: vi.fn(),
  listMyMistakes: vi.fn(),
  downloadMyAssignmentPdf: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      ...mockApi,
    },
  };
});

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: {
      ...actual.studentApi,
      ...mockStudentApi,
    },
  };
});

vi.mock('@/lib/files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/files')>();
  return {
    ...actual,
    prepareImageForScan: vi.fn(async () => 'ZmFrZS1pbWFnZQ=='),
  };
});

vi.mock('@/lib/multipartUpload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/multipartUpload')>();
  return {
    ...actual,
    prepareMultipartFiles: vi.fn(async (files: File[]) =>
      files.map((f) => ({
        name: f.name,
        mime: f.type || 'image/jpeg',
        file: f,
      })),
    ),
  };
});

const defaultPrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: false,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const sampleStudent: User = {
  id: 'stu-ux1',
  username: 'lin_zhixia',
  role: 'student',
  disabled: false,
  prefs: defaultPrefs,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const sampleClasses: StudentClassView[] = [
  {
    id: 'cls-math',
    name: '九（3）数学',
    code: '123456',
    teacherUsername: 'teacher_chen',
    joinedAt: '2026-04-01T00:00:00.000Z',
  },
  {
    id: 'cls-phys',
    name: '九（3）物理',
    code: '654321',
    teacherUsername: 'teacher_zhou',
    joinedAt: '2026-04-02T00:00:00.000Z',
  },
];

function makeAssignmentItem(
  id: string,
  title: string,
  overrides: Partial<StudentAssignmentListItem> = {},
): StudentAssignmentListItem {
  return {
    id,
    classId: 'cls-math',
    className: '九（3）数学',
    title,
    description: '',
    dueAt: null,
    allowResubmit: true,
    status: 'open',
    attachmentCount: 0,
    createdAt: '2026-04-10T08:00:00.000Z',
    state: 'not_submitted',
    revision: 0,
    fileCount: 0,
    submittedAt: null,
    totalScore: null,
    maxScore: null,
    returnedAt: null,
    teacherNote: null,
    allowLate: true,
    isLate: false,
    ...overrides,
  };
}

function makeOpenDetail(
  overrides: Partial<StudentAssignmentDetailView> = {},
): StudentAssignmentDetailView {
  return {
    id: 'asgn-open-1',
    classId: 'cls-math',
    className: '九（3）数学',
    title: '第 14 周 · 圆的切线与相似周测',
    description: '请保持辅助线清晰，逐题拍照提交。',
    dueAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
    allowResubmit: true,
    status: 'open',
    createdAt: '2026-04-10T08:00:00.000Z',
    updatedAt: '2026-04-10T08:00:00.000Z',
    attachments: [],
    state: 'not_submitted',
    canSubmit: true,
    allowLate: true,
    submission: null,
    feedback: null,
    ...overrides,
  };
}

function make25QuestionScorecardDetail(options?: {
  showAnswers?: boolean;
  allFullMarks?: boolean;
}): StudentAssignmentDetailView {
  const showAnswers = options?.showAnswers ?? false;
  const allFullMarks = options?.allFullMarks ?? false;
  const results: NonNullable<StudentAssignmentDetailView['feedback']>['results'] = Array.from(
    { length: 25 },
    (_, idx) => {
      const no = idx + 1;
      const isQ18 = !allFullMarks && no === 18;
      const isQ25 = !allFullMarks && no === 25;
      if (isQ18) {
        return {
          id: 'qr-18',
          questionNo: '18',
          page: 2,
          pages: [2],
          anchorY: 320,
          verdict: 'partial',
          score: 3,
          maxScore: 8,
          studentAnswerLatex: '连 $OD$ 得切线垂直',
          comment: '漏证 $OD \\perp CD$ 的半径切点定理前提',
          stepScores: [
            { step: '连接圆心与切点', score: 3, maxScore: 4, note: '辅助线正确' },
            { step: '证明相似比例', score: 0, maxScore: 4, note: '缺少直角条件' },
          ],
          errorTag: 'strategy',
          stemLatex: '如图，$AB$ 为 $\\odot O$ 直径，$CD$ 切 $\\odot O$ 于点 $D$，求 $CD$。',
          optionsJson: [],
          figureSvg: null,
          answerLatex: showAnswers ? '$CD = 4$' : '',
          analysisLatex: showAnswers ? '连 $OD$ 证直角梯形中位线与勾股定理。' : '',
          rubric: [],
        };
      }
      if (isQ25) {
        return {
          id: 'qr-25',
          questionNo: '25',
          page: 3,
          pages: [3],
          anchorY: 540,
          verdict: 'wrong',
          score: 0,
          maxScore: 12,
          studentAnswerLatex: '$k = 2$',
          comment: '动点临界位置漏掉了右侧相切分支',
          stepScores: [],
          errorTag: 'case_miss',
          stemLatex: '抛物线压轴：求动圆与直线相切时参数 $k$ 的全部取值。',
          optionsJson: [],
          figureSvg: null,
          answerLatex: showAnswers ? '$k = 2$ 或 $k = -6$' : '',
          analysisLatex: showAnswers ? '需分左右两侧相切讨论圆心到直线距离。' : '',
          rubric: [],
        };
      }
      return {
        id: `qr-${no}`,
        questionNo: String(no),
        page: 1,
        pages: [1],
        anchorY: 80 + no * 15,
        verdict: 'correct',
        score: 4,
        maxScore: 4,
        studentAnswerLatex: '$A$',
        comment: '',
        stepScores: [],
        errorTag: null,
        stemLatex: `第 ${no} 题基础题干`,
        optionsJson: [],
        figureSvg: null,
        answerLatex: showAnswers ? '$A$' : '',
        analysisLatex: showAnswers ? '直接代入可得。' : '',
        rubric: [],
      };
    },
  );

  return {
    id: 'asgn-score-25',
    classId: 'cls-math',
    className: '九（3）数学',
    title: '九年级模拟统测（共 25 题）',
    description: '独立限时 100 分钟完成',
    dueAt: '2026-04-10T12:00:00.000Z',
    allowResubmit: false,
    status: 'closed',
    createdAt: '2026-04-08T08:00:00.000Z',
    updatedAt: '2026-04-11T08:00:00.000Z',
    attachments: [{ index: 0, name: '考试说明.pdf', mime: 'application/pdf', bytes: 88_000 }],
    state: 'returned',
    canSubmit: false,
    submission: {
      id: 'sub-25',
      revision: 1,
      state: 'returned',
      note: '',
      submittedAt: '2026-04-10T10:00:00.000Z',
      files: [{ index: 0, name: 'sheet-1.jpg', mime: 'image/jpeg', bytes: 180_000 }],
    },
    feedback: {
      totalScore: allFullMarks ? 100 : 83,
      maxScore: 100,
      teacherNote: '基础题非常扎实，重点攻克第 18、25 题的几何证明与分类讨论！',
      returnedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      pageCount: 3,
      showAnswers,
      results,
    },
  };
}

function renderStudentRoute(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      {
        path: '/student',
        element: <StudentShell />,
        children: [
          { path: 'assignments', element: <StudentAssignmentsPage /> },
          { path: 'assignments/:assignmentId', element: <StudentAssignmentDetailPage /> },
          { path: 'mistakes', element: <div data-testid="mistakes-route-stub">错题本队列承接页</div> },
          { path: 'profile', element: <div>个人页</div> },
        ],
      },
    ],
    { initialEntries: [initialEntry] },
  );
  const view = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router, client };
}

function assertStudentPaperStyle(container: HTMLElement) {
  const html = container.innerHTML;
  expect(html).not.toMatch(/\brounded-(?:xl|2xl|3xl)\b/);
  expect(html).not.toMatch(/#(?:FAF7F0|FBF9F4|FDFBF7|FFFDF7)/i);
}

it('学生页面统一使用石白纸面令牌，避免恢复旧色值和过小字号', () => {
  const dir = 'src/features/student';
  const components = readdirSync(dir).filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'));
  expect(components).toContain('StudentShell.tsx');
  for (const file of components) {
    const source = readFileSync(`${dir}/${file}`, 'utf8');
    expect(source, file).not.toMatch(/#(?:16324F|0F253B|F6F8FB|F7F9FC|EAF0F7|F3F5F8|FFFFFF|E2E8F0|12161F)\b/i);
    expect(source, file).not.toMatch(/text-\[(?:[0-9]|1[01])(?:\.\d+)?px\]/);
  }
});

describe('Wave UX-1 Track UX1-B 验收测试（#129 作业首页 + #132 阶段式拍照交卷 + #133 成绩单聚焦失分）', () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;

  beforeEach(() => {
    vi.resetAllMocks();
    clearAllStudentDrafts();
    blobSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:ux1-preview-${++blobSeq}`);
    URL.revokeObjectURL = vi.fn();
    mockApi.me.mockResolvedValue(sampleStudent);
    mockStudentApi.listMyClasses.mockResolvedValue(sampleClasses);
    mockStudentApi.listMyMistakes.mockResolvedValue([]);
  });

  afterEach(() => {
    clearAllStudentDrafts();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  describe('#129 学生作业首页：纯函数分桶、四层结构、多班切换条与三套诚实空态', () => {
    it('classifyStudentAssignmentBucket 严格切分真实可交作业与已关闭/逾期禁交历史归档', () => {
      const now = new Date(2026, 11, 25, 10, 0, 0).getTime();
      const todayDue = new Date(2026, 11, 25, 20, 0, 0).toISOString();
      const tomorrowDue = new Date(2026, 11, 26, 18, 0, 0).toISOString();
      const pastDue = new Date(2026, 11, 20, 12, 0, 0).toISOString();
      const recentRet = new Date(2026, 11, 25, 9, 30, 0).toISOString();
      const oldRet = new Date(2026, 9, 1, 9, 0, 0).toISOString();

      expect(
        classifyStudentAssignmentBucket(
          { state: 'not_submitted', status: 'open', dueAt: todayDue, allowLate: true, returnedAt: null },
          now,
        ),
      ).toBe('due_today');

      expect(
        classifyStudentAssignmentBucket(
          { state: 'not_submitted', status: 'open', dueAt: tomorrowDue, allowLate: false, returnedAt: null },
          now,
        ),
      ).toBe('open_upcoming');

      expect(
        classifyStudentAssignmentBucket(
          { state: 'not_submitted', status: 'open', dueAt: pastDue, allowLate: true, returnedAt: null },
          now,
        ),
      ).toBe('open_makeup');

      // 已关闭 或 allowLate=false 且已过期的未交作业必须全部归入 archived
      expect(
        classifyStudentAssignmentBucket(
          { state: 'not_submitted', status: 'closed', dueAt: tomorrowDue, allowLate: true, returnedAt: null },
          now,
        ),
      ).toBe('archived');
      expect(
        classifyStudentAssignmentBucket(
          { state: 'not_submitted', status: 'open', dueAt: pastDue, allowLate: false, returnedAt: null },
          now,
        ),
      ).toBe('archived');

      expect(
        classifyStudentAssignmentBucket(
          { state: 'returned', status: 'closed', dueAt: pastDue, allowLate: false, returnedAt: recentRet },
          now,
        ),
      ).toBe('recent_feedback');
      expect(
        classifyStudentAssignmentBucket(
          { state: 'returned', status: 'closed', dueAt: pastDue, allowLate: false, returnedAt: oldRet },
          now,
        ),
      ).toBe('archived');
    });

    it('今日 1 + 明日 1 + 历史关闭未交 3 + 新发还 1 → 待交严格显示 2，四层呈现准确且历史归档默认折叠', async () => {
      const now = new Date();
      // 确保 todayDue 与当前处于同一本地日历日（哪怕测试在 23:55 运行，+1 分钟仍在当天；否则 +2 小时）
      const endOfToday = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        23,
        59,
        0,
      ).getTime();
      const todayDueIso = new Date(
        Math.min(now.getTime() + 2 * 3600_000, Math.max(now.getTime() + 60_000, endOfToday)),
      ).toISOString();
      const tomorrowDueIso = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        19,
        0,
        0,
      ).toISOString();
      const pastDueIso = '2026-01-15T10:00:00.000Z';

      const items: StudentAssignmentListItem[] = [
        makeAssignmentItem('a-today', '今日圆的切线限时练', {
          classId: 'cls-math',
          className: '九（3）数学',
          dueAt: todayDueIso,
          status: 'open',
          state: 'not_submitted',
        }),
        makeAssignmentItem('a-tomorrow', '明日欧姆定律课后卷', {
          classId: 'cls-phys',
          className: '九（3）物理',
          dueAt: tomorrowDueIso,
          status: 'open',
          state: 'not_submitted',
        }),
        makeAssignmentItem('a-closed-1', '上月已关闭未交作业 A', {
          status: 'closed',
          dueAt: pastDueIso,
          state: 'not_submitted',
        }),
        makeAssignmentItem('a-closed-2', '上月已关闭未交作业 B', {
          status: 'closed',
          dueAt: null,
          state: 'not_submitted',
        }),
        makeAssignmentItem('a-expired-no-late', '逾期禁迟交未交作业 C', {
          status: 'open',
          allowLate: false,
          dueAt: pastDueIso,
          state: 'not_submitted',
        }),
        makeAssignmentItem('a-recent-returned', '第 13 周相似三角形周测', {
          status: 'closed',
          state: 'returned',
          totalScore: 92,
          maxScore: 100,
          returnedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
          teacherNote: '辅助线添加准确！',
        }),
      ];

      mockStudentApi.listMyAssignments.mockResolvedValue(items);
      mockStudentApi.joinClass.mockResolvedValueOnce({
        joined: true,
        alreadyMember: false,
        class: { id: 'cls-chem', name: '九（3）化学', code: '889900' },
      });

      const view = renderStudentRoute('/student/assignments');

      // 1. 待交计数严格为 2（绝不被 3 份历史关闭未交污染为 5）
      const todoCountEl = await screen.findByText('今日圆的切线限时练');
      expect(todoCountEl).toBeInTheDocument();
      expect(document.querySelector('[data-slot="tab-count-todo"]')).toHaveTextContent('2');

      // 2. 首屏单主任务卡聚焦最紧迫的今日作业，提供唯一主 CTA「去拍照交卷」
      const primaryCard = document.querySelector('[data-slot="primary-todo-card"]') as HTMLElement;
      expect(primaryCard).not.toBeNull();
      expect(within(primaryCard).getByText('今日圆的切线限时练')).toBeInTheDocument();
      expect(within(primaryCard).getByRole('link', { name: /去拍照交卷/ })).toHaveAttribute(
        'href',
        '/student/assignments/a-today',
      );

      // 3. 次级开放区展示明日作业
      const secondarySection = document.querySelector(
        '[data-slot="secondary-open-assignments"]',
      ) as HTMLElement;
      expect(within(secondarySection).getByText('明日欧姆定律课后卷')).toBeInTheDocument();

      // 4. 近期收到老师反馈：客观时间提示「刚刚发还」，总分与「查看成绩与订正 →」可见
      const recentSection = document.querySelector(
        '[data-slot="recent-feedback-section"]',
      ) as HTMLElement;
      expect(within(recentSection).getByText('刚刚发还')).toBeInTheDocument();
      expect(within(recentSection).getByText('第 13 周相似三角形周测')).toBeInTheDocument();
      expect(within(recentSection).getByText('92')).toBeInTheDocument();
      expect(within(recentSection).getByText(/查看成绩与订正/)).toBeInTheDocument();

      // 5. 历史已归档作业（3）默认折叠隐藏，点击后展开回看
      const archiveToggle = screen.getByRole('button', { name: /历史已归档作业（3）/ });
      const archivePanel = document.querySelector(
        '[data-slot="archived-assignments-panel"]',
      ) as HTMLElement;
      expect(archiveToggle).toHaveAttribute('aria-expanded', 'false');
      expect(archivePanel).toHaveAttribute('hidden');
      expect(screen.getByText('上月已关闭未交作业 A')).not.toBeVisible();
      expect(screen.getByText('逾期禁迟交未交作业 C')).not.toBeVisible();

      fireEvent.click(archiveToggle);
      expect(archiveToggle).toHaveAttribute('aria-expanded', 'true');
      expect(archivePanel).not.toHaveAttribute('hidden');
      await waitFor(() => {
        expect(screen.getByText('上月已关闭未交作业 A')).toBeVisible();
        expect(screen.getByText('上月已关闭未交作业 B')).toBeVisible();
        expect(screen.getByText('逾期禁迟交未交作业 C')).toBeVisible();
      });

      // 6. 常驻多班切换条过滤与「+ 班级码」轻量入班
      const classBar = document.querySelector(
        '[data-slot="student-class-filter-bar"]',
      ) as HTMLElement;
      expect(classBar).not.toBeNull();
      expect(within(classBar).getByRole('button', { name: /^全部/ })).toHaveAttribute('aria-pressed', 'true');
      expect(within(classBar).getByRole('button', { name: '九（3）数学' })).toBeInTheDocument();
      fireEvent.click(within(classBar).getByRole('button', { name: '九（3）物理' }));
      expect(document.querySelector('[data-slot="tab-count-todo"]')).toHaveTextContent('1');
      expect(screen.getByText('明日欧姆定律课后卷')).toBeInTheDocument();
      expect(screen.queryByText('今日圆的切线限时练')).toBeNull();

      fireEvent.click(within(classBar).getByRole('button', { name: '班级码' }));
      const joinDrawer = document.querySelector(
        '[data-slot="inline-class-code-drawer"]',
      ) as HTMLElement;
      expect(joinDrawer).not.toBeNull();
      fireEvent.change(within(joinDrawer).getByPlaceholderText('输入 6 位数字班级码'), {
        target: { value: '889900' },
      });
      fireEvent.click(within(joinDrawer).getByRole('button', { name: '加入班级' }));
      await waitFor(() => {
        expect(mockStudentApi.joinClass).toHaveBeenCalledWith('889900');
      });

      assertStudentPaperStyle(view.container);
    });

    it('单班仅保留班级码入口，加入第二个班后显示班级筛选', async () => {
      mockStudentApi.listMyClasses.mockResolvedValueOnce([sampleClasses[0]]);
      mockStudentApi.listMyAssignments.mockResolvedValue([makeAssignmentItem('a1', '数学练习')]);
      mockStudentApi.joinClass.mockResolvedValueOnce({ class: sampleClasses[1], alreadyMember: false });
      renderStudentRoute('/student/assignments');

      const join = await screen.findByRole('button', { name: '加入其他班级（班级码）' });
      expect(document.querySelector('[data-slot="student-class-filter-bar"]')).toBeNull();
      expect(screen.queryByRole('button', { name: /^全部|九（3）数学/ })).toBeNull();
      expect(screen.getByRole('heading', { name: '我的作业' })).toHaveClass('font-display');
      expect(screen.getByText('先提交作业，再看老师的最新批阅反馈')).toBeInTheDocument();
      expect(screen.queryByText(/自动折叠归档/)).toBeNull();
      expect(document.querySelector('[data-slot="primary-todo-card"]')).toHaveClass(
        'rounded-[var(--radius-card)]', 'bg-[var(--bg-surface)]', 'shadow-[var(--shadow-card)]',
      );

      fireEvent.click(join);
      fireEvent.change(screen.getByLabelText('6 位数字班级码'), { target: { value: '654321' } });
      fireEvent.click(screen.getByRole('button', { name: '加入班级' }));
      expect(await screen.findByRole('button', { name: '九（3）物理' })).toBeInTheDocument();
      expect(mockStudentApi.joinClass).toHaveBeenCalledWith('654321');
      expect(screen.getByRole('button', { name: /^全部/ })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByLabelText('6 位数字班级码')).toBeNull();
    });

    it('班级缓存只有一个班时，仍可切换到作业列表中出现的第二个班', async () => {
      const [math, physics] = sampleClasses;
      mockStudentApi.listMyClasses.mockResolvedValue([math]);
      mockStudentApi.listMyAssignments.mockResolvedValue([
        makeAssignmentItem('a1', '数学练习'),
        makeAssignmentItem('a2', '物理练习', { classId: physics.id, className: physics.name }),
      ]);
      renderStudentRoute('/student/assignments');

      const bar = await screen.findByRole('region', { name: '班级筛选与快速入班' });
      expect(within(bar).getByRole('button', { name: math.name })).toBeInTheDocument();
      fireEvent.click(within(bar).getByRole('button', { name: physics.name }));
      expect(screen.getByText('物理练习')).toBeInTheDocument();
      expect(screen.queryByText('数学练习')).toBeNull();
      fireEvent.click(within(bar).getByRole('button', { name: /^全部/ }));
      expect(screen.getByText('数学练习')).toBeInTheDocument();
    });

    it('多份可补交作业按截止时间从早到晚排列', async () => {
      mockStudentApi.listMyAssignments.mockResolvedValue([
        makeAssignmentItem('later', '第二次补交', { dueAt: '2020-01-02T12:00:00Z' }),
        makeAssignmentItem('earlier', '第一次补交', { dueAt: '2020-01-01T12:00:00Z' }),
      ]);
      renderStudentRoute('/student/assignments');
      const links = await screen.findAllByRole('link', { name: /第[一二]次补交/ });
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        '/student/assignments/earlier',
        '/student/assignments/later',
      ]);
    });

    it('三套诚实空态精准区分：① 未入班 ② 已入班但老师尚未发布作业 ③ 当前开放作业已全部提交', async () => {
      // ① 未加入任何班级
      mockStudentApi.listMyClasses.mockResolvedValueOnce([]);
      mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
      const emptyNoClass = renderStudentRoute('/student/assignments');
      expect(await screen.findByText('你还没有加入任何班级')).toBeInTheDocument();
      expect(document.querySelector('[data-slot="student-class-filter-bar"]')).toBeNull();
      expect(screen.getByPlaceholderText('输入 6 位数字班级码')).toBeInTheDocument();
      emptyNoClass.unmount();

      // ② 已加入班级但老师尚未发布任何作业（严禁误报“已全部提交”）
      mockStudentApi.listMyClasses.mockResolvedValueOnce(sampleClasses);
      mockStudentApi.listMyAssignments.mockResolvedValueOnce([]);
      const emptyNoPublished = renderStudentRoute('/student/assignments');
      expect(await screen.findByText('任课老师暂未发布作业')).toBeInTheDocument();
      expect(screen.queryByText(/已全部提交/)).toBeNull();
      emptyNoPublished.unmount();

      // ③ 已发布作业且开放作业均已交完
      mockStudentApi.listMyClasses.mockResolvedValueOnce(sampleClasses);
      mockStudentApi.listMyAssignments.mockResolvedValueOnce([
        makeAssignmentItem('a-sub', '已交周测', {
          state: 'submitted',
          fileCount: 2,
          submittedAt: '2026-04-10T10:00:00.000Z',
        }),
      ]);
      const emptyAllSubmitted = renderStudentRoute('/student/assignments');
      expect(await screen.findByText('当前开放作业已全部提交')).toBeInTheDocument();
      expect(document.querySelector('[data-slot="tab-count-todo"]')).toHaveTextContent('0');
      emptyAllSubmitted.unmount();
    });
  });

  describe('#132 拍照交卷阶段式行动栏、图片+PDF 精确计数、不裁边全页核对与软键盘退让', () => {
    it('选 0 / 1 / 5 / 20 个文件阶段切换准确，4 图 + 1 PDF 计数绝不误标 PDF 页数，缩略图统一 object-contain', async () => {
      expect(
        formatSelectedFilesSummary([
          new File(['1'], '1.jpg', { type: 'image/jpeg' }),
          new File(['2'], '2.jpg', { type: 'image/jpeg' }),
          new File(['3'], '3.jpg', { type: 'image/jpeg' }),
          new File(['4'], '4.jpg', { type: 'image/jpeg' }),
          new File(['%PDF'], 'multi.pdf', { type: 'application/pdf' }),
        ]).text,
      ).toBe('已备 4 张图 + 1 个 PDF');

      mockStudentApi.getMyAssignment.mockResolvedValue(makeOpenDetail());
      const view = renderStudentRoute('/student/assignments/asgn-open-1');

      // 阶段 0（0 个文件）：突出「拍照添加答卷」，无底部阶段栏，可选留言默认单行折叠
      expect(await screen.findByRole('button', { name: '拍照添加答卷' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: '拍照交作业' })).toHaveClass('font-display');
      const assertUploadHint = () => {
        expect(screen.getByText('PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB')).toBeVisible();
        expect(view.container.textContent?.match(/≤ 50 MB/g)).toHaveLength(1);
      };
      assertUploadHint();
      expect(document.querySelector('[data-slot="student-submit-stage-bar"]')).toBeNull();
      expect(screen.getByRole('button', { name: '给老师留言（选填）' })).toBeInTheDocument();

      const cameraInput = screen.getByLabelText('拍照上传文件选择');
      const pdfInput = screen.getByLabelText('上传PDF文件选择');

      // 选择 1 张图 -> 阶段 1 固定行动栏立即出现
      const img1 = new File(['img1'], 'sheet-1.jpg', { type: 'image/jpeg' });
      fireEvent.change(cameraInput, { target: { files: [img1] } });
      const stageBar1 = document.querySelector(
        '[data-slot="student-submit-stage-bar"]',
      ) as HTMLElement;
      expect(stageBar1).not.toBeNull();
      assertUploadHint();
      expect(stageBar1).toHaveClass('bottom-[calc(63px+env(safe-area-inset-bottom))]', 'border-y');
      expect(within(stageBar1).getByText('已备 1 张图')).toBeInTheDocument();
      expect(within(stageBar1).getByRole('button', { name: '继续拍照' })).toBeInTheDocument();
      expect(within(stageBar1).getByRole('button', { name: '提交作业' })).toBeInTheDocument();

      // 补齐到 4 张图 + 1 个多页 PDF（共 5 个文件）
      const moreImgs = [2, 3, 4].map(
        (n) => new File([`img${n}`], `sheet-${n}.jpg`, { type: 'image/jpeg' }),
      );
      fireEvent.change(cameraInput, { target: { files: moreImgs } });
      fireEvent.change(pdfInput, {
        target: { files: [new File(['%PDF-1.7'], 'appendix.pdf', { type: 'application/pdf' })] },
      });

      expect(within(stageBar1).getByText('已备 4 张图 + 1 个 PDF')).toBeInTheDocument();
      const badges = Array.from(
        document.querySelectorAll('[data-slot="upload-thumb-badge"]'),
      ).map((el) => el.textContent?.trim());
      // 多页 PDF 严禁误标为「第 5 页」，图片亦按张计数
      expect(badges).toEqual(['第 1 张图', '第 2 张图', '第 3 张图', '第 4 张图', 'PDF 文档']);

      // 全部图片缩略图统一采用 object-contain（零 object-cover 裁边）
      const thumbImgs = Array.from(
        document.querySelectorAll('[data-slot="upload-thumb-card"] img'),
      );
      expect(thumbImgs.length).toBeGreaterThan(0);
      for (const img of thumbImgs) {
        expect(img.className).toContain('object-contain');
        expect(img.className).not.toContain('object-cover');
      }

      // 继续补满到 20 个文件（再加 15 张图），底部固定行动栏依然常驻可见
      const extra15 = Array.from(
        { length: 15 },
        (_, i) => new File([`x${i}`], `extra-${i + 1}.jpg`, { type: 'image/jpeg' }),
      );
      fireEvent.change(cameraInput, { target: { files: extra15 } });
      expect(within(stageBar1).getByText('已备 19 张图 + 1 个 PDF')).toBeInTheDocument();
      expect(within(stageBar1).getByRole('button', { name: '提交作业' })).toBeVisible();

      assertStudentPaperStyle(view.container);
    });

    it('全页核对预览支持缩放、模态内直接左移/右移调序与删除重拍，留言展开与软键盘弹出自动退让固定栏，上传失败保图一键重试', async () => {
      // 预先写入含留言的会话草稿：验证已有留言草稿时默认展开
      const p1 = new File(['p1'], 'first.jpg', { type: 'image/jpeg' });
      const p2 = new File(['p2'], 'second.jpg', { type: 'image/jpeg' });
      const p3 = new File(['p3'], 'third.jpg', { type: 'image/jpeg' });
      setStudentAssignmentDraft(sampleStudent.id, 'asgn-open-1', {
        files: [p1, p2, p3],
        note: '草稿已有留言自动展开',
        scannedOriginals: new Map(),
        failedScans: new Map(),
        resubmitExpanded: false,
      });

      mockStudentApi.getMyAssignment.mockResolvedValue(makeOpenDetail());
      mockStudentApi.submitMyAssignment
        .mockRejectedValueOnce(new Error('移动网络波动中断'))
        .mockResolvedValueOnce({
          id: 'sub-ok',
          assignmentId: 'asgn-open-1',
          revision: 1,
          state: 'submitted',
          note: '草稿已有留言自动展开',
          submittedAt: '2026-04-11T10:00:00.000Z',
          files: [],
        });

      const firstView = renderStudentRoute('/student/assignments/asgn-open-1');

      // 草稿已有留言时默认展开（不显示折叠单行触发器）
      const noteInput = await screen.findByLabelText('给老师留言（选填）');
      expect(noteInput).toHaveValue('草稿已有留言自动展开');
      expect(document.querySelector('[data-slot="expand-submit-note"]')).toBeNull();

      // 聚焦留言输入框或软键盘弹出时，阶段固定栏自动退让（data-keyboard-retreated="true"，脱离 fixed）
      const stageBar = document.querySelector(
        '[data-slot="student-submit-stage-bar"]',
      ) as HTMLElement;
      expect(stageBar).toHaveAttribute('data-keyboard-retreated', 'false');
      expect(stageBar.className).toContain('fixed');

      fireEvent.focus(noteInput);
      expect(stageBar).toHaveAttribute('data-keyboard-retreated', 'true');
      expect(stageBar.className).not.toContain('fixed');

      // 按下图标也要阻止按钮抢焦，文本选区和操作栏空白处仍可正常响应。
      const camera = within(stageBar).getByRole('button', { name: '继续拍照' });
      const submit = within(stageBar).getByRole('button', { name: '提交作业' });
      expect(fireEvent.mouseDown(camera.querySelector('svg')!)).toBe(false);
      expect(fireEvent.mouseDown(submit)).toBe(false);
      expect(fireEvent.mouseDown(noteInput)).toBe(true);
      expect(fireEvent.mouseDown(stageBar)).toBe(true);
      fireEvent.blur(noteInput);
      expect(stageBar).toHaveAttribute('data-keyboard-retreated', 'false');
      expect(fireEvent.mouseDown(submit)).toBe(true);

      // 点击第 1 张缩略图打开全页核对预览模态：测试缩放、模态内右移调序与删除重拍
      fireEvent.click(screen.getByRole('button', { name: '全页核对预览：first.jpg' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('1 / 3 · 2 B')).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: '放大图片' }));
      expect(within(dialog).getByText('150%')).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: '还原缩放' }));
      expect(within(dialog).getByText('100%')).toBeInTheDocument();

      expect(within(dialog).getByRole('button', { name: '左移调序' }).querySelector('svg'))
        .toHaveClass('lucide-arrow-left');
      expect(within(dialog).getByRole('button', { name: '右移调序' }).querySelector('svg'))
        .toHaveClass('lucide-arrow-right');

      // 在模态内将 first.jpg 右移到第 2 顺位（顺序变为 second.jpg, first.jpg, third.jpg）
      fireEvent.click(within(dialog).getByRole('button', { name: '右移调序' }));
      expect(within(dialog).getByText('2 / 3 · 2 B')).toBeInTheDocument();

      // 切换到下一张（third.jpg，顺位 3/3）并在模态内直接删除重拍
      fireEvent.click(within(dialog).getByRole('button', { name: '下一张' }));
      expect(within(dialog).getByText(/third\.jpg/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: '删除重拍' }));

      // 关闭模态后核对缩略图：仅剩 [second.jpg, first.jpg]
      fireEvent.click(within(dialog).getByRole('button', { name: '关闭大图预览' }));
      const remainingCards = Array.from(
        document.querySelectorAll('[data-slot="upload-thumb-card"]'),
      );
      expect(remainingCards).toHaveLength(2);
      expect(remainingCards[0]).toHaveTextContent('second.jpg');
      expect(remainingCards[1]).toHaveTextContent('first.jpg');

      // 首次点击提交失败：呈现可恢复错误卡，保留全部 2 张图与留言，支持一键重试
      fireEvent.click(screen.getByRole('button', { name: '提交作业' }));
      const errCard = await screen.findByRole('alert');
      expect(errCard).toHaveAttribute('data-slot', 'recoverable-error-card');
      expect(errCard).toHaveTextContent('移动网络波动中断');
      expect(document.querySelectorAll('[data-slot="upload-thumb-card"]')).toHaveLength(2);

      // 点击「一键重试提交」成功按调序后顺序上传
      fireEvent.click(within(errCard).getByRole('button', { name: '一键重试提交' }));
      await waitFor(() => {
        expect(mockStudentApi.submitMyAssignment).toHaveBeenCalledTimes(2);
      });
      const [, secondCallPayload] = mockStudentApi.submitMyAssignment.mock.calls[1];
      expect(secondCallPayload.files.map((f: { name: string }) => f.name)).toEqual([
        'second.jpg',
        'first.jpg',
      ]);
      expect(secondCallPayload.note).toBe('草稿已有留言自动展开');
      firstView.unmount();

      // 独立模拟移动端 visualViewport 软键盘弹出高度缩减（>120px）与收起恢复
      const vvListeners: Array<() => void> = [];
      const origVisualViewport = window.visualViewport;
      const origInnerHeight = window.innerHeight;
      const mockVv = {
        height: 760,
        addEventListener: (_evt: string, cb: () => void) => vvListeners.push(cb),
        removeEventListener: (_evt: string, cb: () => void) => {
          const i = vvListeners.indexOf(cb);
          if (i >= 0) vvListeners.splice(i, 1);
        },
      };
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 780 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVv });
      try {
        setStudentAssignmentDraft(sampleStudent.id, 'asgn-open-1', {
          files: [p1, p2],
          note: '',
          scannedOriginals: new Map(),
          failedScans: new Map(),
          resubmitExpanded: false,
        });
        const vvView = renderStudentRoute('/student/assignments/asgn-open-1');
        expect((await screen.findAllByText('已备 2 张图')).length).toBeGreaterThan(0);
        const activeVvBar = document.querySelector(
          '[data-slot="student-submit-stage-bar"]',
        ) as HTMLElement;
        expect(activeVvBar).toHaveAttribute('data-keyboard-retreated', 'false');
        act(() => {
          mockVv.height = 440;
          for (const fn of vvListeners) fn();
        });
        expect(activeVvBar).toHaveAttribute('data-keyboard-retreated', 'true');
        act(() => {
          mockVv.height = 760;
          for (const fn of vvListeners) fn();
        });
        expect(activeVvBar).toHaveAttribute('data-keyboard-retreated', 'false');
        vvView.unmount();
      } finally {
        Object.defineProperty(window, 'visualViewport', {
          configurable: true,
          value: origVisualViewport,
        });
        Object.defineProperty(window, 'innerHeight', {
          configurable: true,
          value: origInnerHeight,
        });
      }
    });
  });

  it('交卷前直接读取题面快照，显示小问与选项，忽略意外返回的答案字段', async () => {
    mockStudentApi.getMyAssignment.mockResolvedValue({
      ...makeOpenDetail(),
      questionSnapshot: [{
        index: 0, orderIndex: 1, no: '7', stemLatex: '观察图形', optionsJson: ['A. 正方形', 'B. 长方形'],
        answerLatex: '保密答案', figureImageUrl: '/api/student/assignments/a/snapshot-figures/0',
        parts: [{
          id: 'a', no: '(1)', stemLatex: '说明理由', analysisLatex: '保密解析',
          figureImageUrl: '/api/student/assignments/a/snapshot-figures/0?partId=a',
          structuredOptions: [{
            key: 'A', text: '平行四边形', figureImageUrl: '/api/student/assignments/a/snapshot-figures/0?optionKey=A&partId=a',
          }],
        }],
      }],
    });
    renderStudentRoute('/student/assignments/asgn-open-1');
    const sheet = await screen.findByRole('region', { name: '在线题面' });
    expect(sheet).toHaveTextContent('观察图形');
    expect(sheet).toHaveTextContent('正方形');
    expect(sheet).toHaveTextContent('说明理由');
    expect(sheet).not.toHaveTextContent('保密');
    expect(sheet).toHaveTextContent('平行四边形');
    expect(Array.from(sheet.querySelectorAll('img'), (img) => img.getAttribute('src'))).toEqual([
      '/api/student/assignments/a/snapshot-figures/0',
      '/api/student/assignments/a/snapshot-figures/0?partId=a',
      '/api/student/assignments/a/snapshot-figures/0?optionKey=A&partId=a',
    ]);
  });

  it('未公开答案时匿名回顾、复制和打印共用公开字段，班级须主动选择', async () => {
    const detail = make25QuestionScorecardDetail({ showAnswers: false });
    Object.assign(detail.feedback!.results[17], {
      answerLatex: '保密答案', analysisLatex: '保密解析', comment: '保密讲评', studentAnswerLatex: '保密作答',
    });
    mockStudentApi.getMyAssignment.mockResolvedValue({ ...detail, studentName: '保密姓名' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    try {
      renderStudentRoute('/student/assignments/asgn-score-25');
      fireEvent.click(await screen.findByRole('button', { name: '生成 1 页学习回顾' }));
      const modal = await screen.findByRole('dialog', { name: '1 页学习回顾' });
      expect(modal).toHaveTextContent('本次需订正 2 题');
      expect(modal).toHaveTextContent('分类讨论漏解');
      expect(modal).not.toHaveTextContent(/保密|九（3）数学/);
      fireEvent.click(screen.getByText('复制文字回顾'));
      await screen.findByText('已复制文字回顾');
      expect(writeText.mock.calls[0][0]).not.toMatch(/保密|九（3）数学/);
      expect(writeText.mock.calls[0][0]).toContain('83 / 100');
      for (const label of ['复制文字回顾', '打印 / 存为 1 页 PDF']) {
        expect(screen.getByRole('button', { name: label })).toHaveClass('max-sm:min-h-[44px]');
      }
      fireEvent.click(screen.getByText('打印 / 存为 1 页 PDF'));
      expect(print).toHaveBeenCalledOnce();
      const printable = document.querySelector('.student-review-print')!;
      expect(printable).not.toHaveTextContent(/保密|九（3）数学/);
      expect(printable.querySelector('img')).toBeNull();
      fireEvent.click(screen.getByRole('checkbox', { name: '显示班级名称' }));
      expect(printable).toHaveTextContent(detail.className);
    } finally {
      print.mockRestore();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  describe('#133 学生成绩单首页聚焦失分理解与开始本次订正（弱化 PDF，守住 #136/#110 红线）', () => {
    it('25 题仅错第 18、25 题时默认聚焦失分题、首屏唯一主 CTA 指向本作业错题队列、PDF 下沉次级且 showAnswers=false 温和锁态零泄密', async () => {
      mockStudentApi.getMyAssignment.mockResolvedValue(
        make25QuestionScorecardDetail({ showAnswers: false }),
      );
      mockStudentApi.listMyMistakes.mockResolvedValue([]);

      const view = renderStudentRoute('/student/assignments/asgn-score-25');

      // 1. 顶部深墨大号分数 + 失分概览条
      expect(await screen.findByText('83')).toBeInTheDocument();
      const lossOverview = document.querySelector(
        '[data-slot="scorecard-loss-overview"]',
      ) as HTMLElement;
      expect(lossOverview).not.toBeNull();
      expect(lossOverview).toHaveTextContent('共 25 题');
      expect(lossOverview).toHaveTextContent('满分 23 题');
      expect(lossOverview).toHaveTextContent('需理解与订正 2 题：第 18、25 题');

      // 2. 默认选中 questionFilter = 'wrong'：首屏直接可见第 18、25 题，无需滚过前 17 道满分题
      expect(screen.getByRole('button', { name: '仅错题与扣分 (2)' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByText('第 18 题')).toBeInTheDocument();
      expect(screen.getByText('第 25 题')).toBeInTheDocument();
      expect(screen.queryByText('第 1 题')).toBeNull();
      expect(screen.queryByText('第 17 题')).toBeNull();

      // 点击「查看全部（25 题）」次级切签可查看全部 25 题
      fireEvent.click(screen.getByRole('button', { name: '查看全部（25 题）' }));
      expect(screen.getByText('第 1 题')).toBeInTheDocument();
      expect(screen.getByText('第 17 题')).toBeInTheDocument();
      expect(screen.getByText('第 25 题')).toBeInTheDocument();

      // 3. showAnswers=false：锁态说明块 + 简版 PDF 文案一致 + 零标准答案泄露
      const lockNotice = document.querySelector(
        '[data-slot="answers-locked-gentle-notice"]',
      ) as HTMLElement;
      expect(lockNotice).not.toBeNull();
      expect(lockNotice).toHaveTextContent(
        '老师暂未公开标准解析，不影响先独立重做与获取分步启发。',
      );
      expect(screen.queryByText(/含讲评版/)).toBeNull();
      expect(screen.queryByRole('button', { name: /查看参考答案/ })).toBeNull();

      // PDF 下载下沉至次级工具栏且采用纯白底次级样式（不再用 primary/brand 抢首屏）
      const secondaryTools = document.querySelector(
        '[data-slot="scorecard-secondary-tools"]',
      ) as HTMLElement;
      expect(secondaryTools).not.toBeNull();
      const compactPdfBtn = within(secondaryTools).getByRole('button', {
        name: /下载简版成绩单（仅含题号、得分与判定，教师未开放详细答案解析）/,
      });
      expect(compactPdfBtn.className).toContain('bg-[var(--bg-surface)]');
      expect(compactPdfBtn.className).not.toContain('bg-[var(--action-primary)]');

      // 4. 首屏唯一主 CTA「开始本次订正（2 题）」携带 ?assignmentId=...&queue=qr-18,qr-25 跳转
      const primaryCta = screen.getByRole('link', { name: '开始本次订正（2 题）' });
      expect(primaryCta).toHaveAttribute(
        'href',
        '/student/mistakes?assignmentId=asgn-score-25&queue=qr-18%2Cqr-25',
      );
      fireEvent.click(primaryCta);
      await waitFor(() => {
        expect(view.router.state.location.pathname).toBe('/student/mistakes');
        expect(view.router.state.location.search).toBe(
          '?assignmentId=asgn-score-25&queue=qr-18%2Cqr-25',
        );
      });

      assertStudentPaperStyle(view.container);
    });

    it('当本作业失分题均已订正完成时切换为「回顾本次订正」，全卷满分时展示克制绿标祝贺态', async () => {
      const doneMistakes: StudentMistakeView[] = [
        {
          id: 'm-18',
          title: '切线证明',
          stemLatex: '',
          studentWrongLatex: '',
          analysisLatex: '',
          figureSvg: null,
          favorite: false,
          mastered: false,
          correctionCount: 1,
          corrected: true,
          corrections: [
            {
              index: 0,
              createdAt: '2026-04-11T09:00:00.000Z',
              answer: '完整证明',
              hasImage: false,
              imageMime: null,
              aiReview: {
                verdict: 'correct',
                summary: '证明严密',
                missingPoints: [],
                suggestMastered: true,
                model: 'v1',
                checkedAt: '2026-04-11T09:01:00.000Z',
              },
            },
          ],
          source: {
            classId: 'cls-math',
            className: '九（3）数学',
            assignmentId: 'asgn-score-25',
            assignmentTitle: '九年级模拟统测（共 25 题）',
            questionResultId: 'qr-18',
            questionNo: '18',
            page: 2,
            showAnswers: false,
          },
          createdAt: '2026-04-11T08:00:00.000Z',
          updatedAt: '2026-04-11T09:01:00.000Z',
        },
        {
          id: 'm-25',
          title: '动圆压轴',
          stemLatex: '',
          studentWrongLatex: '',
          analysisLatex: '',
          figureSvg: null,
          favorite: false,
          mastered: true,
          correctionCount: 1,
          corrected: true,
          corrections: [],
          source: {
            classId: 'cls-math',
            className: '九（3）数学',
            assignmentId: 'asgn-score-25',
            assignmentTitle: '九年级模拟统测（共 25 题）',
            questionResultId: 'qr-25',
            questionNo: '25',
            page: 3,
            showAnswers: false,
          },
          createdAt: '2026-04-11T08:00:00.000Z',
          updatedAt: '2026-04-11T09:05:00.000Z',
        },
      ];

      mockStudentApi.getMyAssignment.mockResolvedValueOnce(
        make25QuestionScorecardDetail({ showAnswers: true }),
      );
      mockStudentApi.listMyMistakes.mockResolvedValueOnce(doneMistakes);

      const reviewedView = renderStudentRoute('/student/assignments/asgn-score-25');
      const reviewCta = await screen.findByRole('link', { name: '回顾本次订正' });
      expect(reviewCta).toHaveAttribute(
        'href',
        '/student/mistakes?assignmentId=asgn-score-25&queue=qr-18%2Cqr-25',
      );
      await act(async () => {});
      reviewedView.unmount();

      // 全卷满分：展示克制绿标满分祝贺态且不渲染多余订正催促按钮
      mockStudentApi.getMyAssignment.mockResolvedValueOnce(
        make25QuestionScorecardDetail({ showAnswers: true, allFullMarks: true }),
      );
      renderStudentRoute('/student/assignments/asgn-score-25');
      expect(await screen.findByText(/共 25 题 · 全卷满分/)).toBeInTheDocument();
      expect(document.querySelector('[data-slot="start-assignment-correction-cta"]')).toBeNull();
    });
  });
});
