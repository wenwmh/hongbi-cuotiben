import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import type { BatchDetail, StudentClassView, SubmissionDetail, User } from '@hongbi/schema';
import type { AssignmentDetailView, AssignmentSummaryView } from '@/lib/assignmentsApi';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listBatches: vi.fn(),
  getBatch: vi.fn(),
  getBatchStats: vi.fn(),
  listClasses: vi.fn(),
  listClassStudents: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  listProviders: vi.fn(),
  getSubmission: vi.fn(),
  patchResult: vi.fn(),
  getLastUndoToken: vi.fn(() => null),
  submissionPageUrl: (id: string, page: number) => `/api/submissions/${id}/pages/${page}`,
  paperPageUrl: (id: string, page: number) => `/api/papers/${id}/pages/${page}`,
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  listMyClasses: vi.fn(),
  listMyAssignments: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return {
    ...actual,
    assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi },
  };
});

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return {
    ...actual,
    studentApi: { ...actual.studentApi, ...mockStudentApi },
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderAt(path: string, client?: QueryClient) {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter([path]);
  return {
    client: qc,
    ...render(
      <AppProviders client={qc}>
        <RouterProvider router={router} />
      </AppProviders>,
    ),
  };
}

const basePrefs: User['prefs'] = {
  locale: 'zh-CN',
  embeddingMode: 'auto',
  defaultHighRes: false,
  defaultSolveBeforeGrade: false,
  defaultRecheckMode: 'off',
};

const sampleTeacher: User = {
  id: 'u-teacher',
  username: 'teacher_local',
  role: 'teacher',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-06-01T00:00:00.000Z',
};

const sampleStudent: User = {
  id: 'u-student',
  username: 'student_local',
  role: 'student',
  disabled: false,
  prefs: basePrefs,
  createdAt: '2026-06-01T00:00:00.000Z',
};

const onlineBatch: BatchDetail = {
  id: 'b1',
  ownerId: 'u-teacher',
  title: '周三课堂练习',
  classId: 'c1',
  paperId: 'p1',
  providerId: null,
  promptTemplateId: null,
  highRes: false,
  solveBeforeGrade: false,
  recheckMode: 'off',
  draftStandard: null,
  referenceText: '',
  referenceFiles: [],
  instructions: '',
  published: false,
  showAnswers: false,
  aiSummary: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  paper: { id: 'p1', title: '几何与圆', subject: '数学', status: 'done' },
  submissions: [],
};

const assignmentSummary: AssignmentSummaryView = {
  id: 'a1',
  ownerId: 'u-teacher',
  batchId: 'b1',
  classId: 'c1',
  className: '星辰数学班',
  title: '周三课堂练习',
  description: '作业说明',
  attachments: [],
  allowResubmit: true,
  dueAt: null,
  status: 'open',
  paperId: 'p1',
  showAnswers: false,
  counts: {
    studentCount: 1,
    submittedCount: 0,
    gradingCount: 0,
    gradedCount: 0,
    needsReviewCount: 0,
    returnedCount: 0,
  },
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
};

const assignmentDetailView: AssignmentDetailView = {
  id: 'a1',
  ownerId: 'u-teacher',
  batchId: 'b1',
  classId: 'c1',
  className: '星辰数学班',
  title: '周三课堂练习',
  description: '作业说明',
  attachments: [],
  allowResubmit: true,
  dueAt: null,
  status: 'open',
  showAnswers: false,
  batch: {
    id: 'b1',
    title: '周三课堂练习',
    paperId: 'p1',
    providerId: null,
    promptTemplateId: null,
    highRes: false,
    solveBeforeGrade: false,
    recheckMode: 'off',
    published: false,
    showAnswers: false,
    referenceText: '',
    instructions: '',
  },
  counts: assignmentSummary.counts,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  roster: [
    {
      studentId: 'u-student',
      username: 'student_local',
      state: 'not_submitted',
      revision: 0,
      fileCount: 0,
      note: '',
      submittedAt: null,
      returnedAt: null,
      teacherNote: '',
      submissionId: null,
      submissionStatus: null,
      totalScore: null,
      maxScore: null,
      needsReviewCount: 0,
      submissionError: null,
    },
  ],
};

const gradeBatch: BatchDetail = {
  ...onlineBatch,
  id: 'b2',
  title: '午间练习',
  paperId: null,
  paper: null,
  submissions: [
    {
      id: 's1',
      batchId: 'b2',
      studentId: 'u-student',
      label: '回放答卷',
      sourceFiles: [{ key: 'k1', mime: 'application/pdf', name: 's1.pdf', bytes: 512 }],
      status: 'done',
      pageCount: 1,
      totalScore: 2,
      maxScore: 5,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: '未检测到原题题干',
      progressText: '批改完成',
      error: null,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    },
    {
      id: 's2',
      batchId: 'b2',
      studentId: 'u-student-2',
      label: '第二份答卷',
      sourceFiles: [{ key: 'k2', mime: 'application/pdf', name: 's2.pdf', bytes: 512 }],
      status: 'done',
      pageCount: 1,
      totalScore: 4,
      maxScore: 5,
      needsReviewCount: 1,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    },
  ],
};

const gradeSubmission: SubmissionDetail = {
  ...gradeBatch.submissions[0],
  results: [
    {
      id: 'r1',
      submissionId: 's1',
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      pages: [1],
      anchorY: 160,
      verdict: 'wrong',
      score: 2,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: 'x=2',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '回放批注',
      wrongExcerptLatex: null,
      teacherOverridden: true,
      aiMeta: null,
      recheck: null,
      updatedAt: '2026-06-01T00:00:00.000Z',
      paperQuestion: null,
    },
  ],
};

const studentClasses: StudentClassView[] = [
  {
    id: 'c1',
    name: '星辰数学班',
    code: '123456',
    teacherUsername: 'teacher_local',
    joinedAt: '2026-06-01T00:00:00.000Z',
  },
];

describe('相邻连续操作卡点修复回归（批次详情、审卷页、学生资料页）', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.getBatch.mockResolvedValue(onlineBatch);
    mockApi.getBatchStats.mockResolvedValue([]);
    mockApi.listClasses.mockResolvedValue([]);
    mockApi.listClassStudents.mockResolvedValue([]);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listProviders.mockResolvedValue([]);
    mockApi.getSubmission.mockResolvedValue(gradeSubmission);
    mockApi.getLastUndoToken.mockReturnValue(null);
    mockAssignmentsApi.listAssignments.mockResolvedValue([assignmentSummary]);
    mockAssignmentsApi.getAssignment.mockResolvedValue(assignmentDetailView);
    mockStudentApi.listMyClasses.mockResolvedValue(studentClasses);
    mockStudentApi.listMyAssignments.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('批次详情：在线作业归属与名册慢到达期间绝不误判为班级传卷/暂无答卷，到达后再切入在线作业视图', async () => {
    const listDefer = deferred<AssignmentSummaryView[]>();
    const detailDefer = deferred<AssignmentDetailView>();
    mockAssignmentsApi.listAssignments.mockReturnValueOnce(listDefer.promise);
    mockAssignmentsApi.getAssignment.mockReturnValueOnce(detailDefer.promise);

    renderAt('/batches/b1');

    expect(await screen.findByText('周三课堂练习')).toBeInTheDocument();
    expect(screen.getByText('正在确认作业类型…')).toBeInTheDocument();
    expect(screen.getByText('正在同步在线作业收发状态…')).toBeInTheDocument();
    expect(screen.queryByText('班级传卷批改')).toBeNull();
    expect(screen.queryByText(/暂无答卷/)).toBeNull();
    expect(screen.queryByRole('button', { name: /上传 1 份多页整卷/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /教师代传 \/ 补传答卷/ })).toBeNull();
    const openMore = () => fireEvent.keyDown(screen.getByRole('button', { name: '更多批次操作' }), { key: 'Enter' });
    openMore();
    expect(await screen.findByRole('menuitem', { name: '删除整个阅卷任务' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(document.activeElement ?? window, { key: 'Escape' });

    // 归属未确定前，全局粘贴不得打开上传确认弹窗
    const pasteFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'p.jpg', { type: 'image/jpeg' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: { items: [{ kind: 'file', getAsFile: () => pasteFile }] },
    });
    window.dispatchEvent(pasteEv);
    expect(screen.queryByRole('button', { name: /确认上传并自动批改/ })).toBeNull();

    // /assignments 到达但 /assignments/a1 仍在途：应显示在线作业类型，仍不显示传卷或暂无答卷
    await act(async () => listDefer.resolve([assignmentSummary]));
    expect(await screen.findByText('星辰数学班 · 在线收卷与阅卷')).toBeInTheDocument();
    expect(screen.getByText('正在同步在线作业收发状态…')).toBeInTheDocument();
    expect(screen.queryByText('班级传卷批改')).toBeNull();
    expect(screen.queryByText(/暂无答卷/)).toBeNull();
    expect(screen.queryByRole('button', { name: /上传 1 份多页整卷/ })).toBeNull();

    // /assignments/a1 到达：切入完整在线作业视图（花名册、发还/收交状态与折叠补传条）
    await act(async () => detailDefer.resolve(assignmentDetailView));
    expect(await screen.findByText('student_local')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /教师代传 \/ 补传答卷/ })).toBeInTheDocument();
    expect(screen.queryByText('正在同步在线作业收发状态…')).toBeNull();
    openMore();
    expect(await screen.findByRole('menuitem', { name: '删除整个阅卷任务' })).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(document.activeElement ?? window, { key: 'Escape' });
  });

  it('批次详情：作业归属列表或详情 503 时绝不误显示传卷入口，且重试同步仅重发失败接口', async () => {
    mockAssignmentsApi.listAssignments
      .mockRejectedValueOnce(new Error('作业归属 503'))
      .mockResolvedValueOnce([assignmentSummary]);
    mockAssignmentsApi.getAssignment
      .mockRejectedValueOnce(new Error('作业详情 503'))
      .mockResolvedValueOnce(assignmentDetailView);

    renderAt('/batches/b1');

    expect(await screen.findByText('周三课堂练习')).toBeInTheDocument();
    expect(await screen.findByText(/在线作业收发状态同步失败：作业归属 503/)).toBeInTheDocument();
    expect(screen.getByText('作业类型待确认')).toBeInTheDocument();
    expect(screen.queryByText('班级传卷批改')).toBeNull();
    expect(screen.queryByText(/暂无答卷/)).toBeNull();
    expect(screen.queryByRole('button', { name: /上传 1 份多页整卷/ })).toBeNull();
    expect(mockApi.getBatch).toHaveBeenCalledTimes(1);

    // 第一次重试仅重发 listAssignments，不重发 getBatch
    fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
    expect(await screen.findByText(/在线作业收发状态同步失败：作业详情 503/)).toBeInTheDocument();
    expect(screen.getByText('星辰数学班 · 在线收卷与阅卷')).toBeInTheDocument();
    expect(screen.queryByText('班级传卷批改')).toBeNull();
    expect(mockApi.getBatch).toHaveBeenCalledTimes(1);
    expect(mockAssignmentsApi.listAssignments).toHaveBeenCalledTimes(2);
    expect(mockAssignmentsApi.getAssignment).toHaveBeenCalledTimes(1);

    // 第二次重试仅重发 getAssignment，不重发 listAssignments 或 getBatch
    fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
    expect(await screen.findByText('student_local')).toBeInTheDocument();
    expect(mockApi.getBatch).toHaveBeenCalledTimes(1);
    expect(mockAssignmentsApi.listAssignments).toHaveBeenCalledTimes(2);
    expect(mockAssignmentsApi.getAssignment).toHaveBeenCalledTimes(2);
  });

  it('批次详情：确认属于班级传卷后，后台刷新作业列表不会导致传卷区闪烁卸载', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const bgRefetch = deferred<AssignmentSummaryView[]>();
    mockApi.getBatch.mockResolvedValue(gradeBatch);
    mockAssignmentsApi.listAssignments
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(bgRefetch.promise);

    renderAt('/batches/b2', qc);
    expect(await screen.findByText('班级传卷批改')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /更多上传/ })).toBeInTheDocument();

    await act(async () => {
      void qc.invalidateQueries({ queryKey: ['assignments'] });
    });
    // 后台刷新期间传卷区仍保持挂载，不闪回确认中
    expect(screen.getByText('班级传卷批改')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /更多上传/ })).toBeInTheDocument();

    await act(async () => bgRefetch.resolve([]));
    expect(screen.getByRole('button', { name: /更多上传/ })).toBeInTheDocument();
  });

  it('审卷页：答卷先于慢批次到达时立即渲染逐题内容，门控批次依赖动作并保持快捷键与焦点连续', async () => {
    const batchDefer = deferred<BatchDetail>();
    mockApi.getBatch.mockReturnValueOnce(batchDefer.promise);
    mockApi.patchResult.mockResolvedValueOnce({
      ...gradeSubmission.results[0],
      verdict: 'correct',
      score: 5,
    });

    renderAt('/batches/b2/submissions/s1');

    // 答卷已到达，立即渲染题卡与批注，不必等待慢批次
    expect(await screen.findByText('回放答卷')).toBeInTheDocument();
    expect(screen.getByText('第 1 题')).toBeInTheDocument();
    expect(screen.getByText('回放批注')).toBeInTheDocument();
    expect(screen.getByText('正在同步批次信息…')).toBeInTheDocument();

    // 批次未就绪时：校准全班、沉淀题库、答题卡横幅、上下份卷切换均受门控；更多重批选项禁用
    expect(screen.queryByRole('button', { name: /以此题校准全班/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /沉淀进题库/ })).toBeNull();
    expect(screen.queryByText(/检测到纯答题卡/)).toBeNull();
    expect(screen.queryByRole('button', { name: '下一份答卷' })).toBeNull();
    const moreRegradeBtn = screen.getByRole('button', { name: '第 1 题带补充口径重批' });
    expect(moreRegradeBtn).toBeDisabled();

    // 快捷键 [ / ] 在批次未到时安全无操作，C 快捷键可立即正常改分
    fireEvent.keyDown(window, { key: ']' });
    expect(screen.getByText('回放答卷')).toBeInTheDocument();

    const quickFullBtn = screen.getByRole('button', { name: /满分/ });
    quickFullBtn.focus();
    expect(quickFullBtn).toHaveFocus();
    fireEvent.keyDown(quickFullBtn, { key: 'c' });
    await waitFor(() =>
      expect(mockApi.patchResult).toHaveBeenCalledWith('r1', { verdict: 'correct', score: 5 }),
    );

    // 批次信息到达后：焦点仍连续保留在原按钮，批次依赖能力解锁
    await act(async () => batchDefer.resolve(gradeBatch));
    expect(await screen.findByRole('button', { name: /以此题校准全班/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '第 1 题带补充口径重批' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '下一份答卷' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /沉淀进题库/ })).toBeInTheDocument();
    expect(screen.queryByText('正在同步批次信息…')).toBeNull();
    expect(quickFullBtn).toHaveFocus();
  });

  it('审卷页：批次 503 时保留已加载答卷与逐题核对，局部重试仅重发 getBatch 并在恢复后解锁', async () => {
    mockApi.getBatch
      .mockRejectedValueOnce(new Error('批次接口 503'))
      .mockResolvedValueOnce(gradeBatch);

    renderAt('/batches/b2/submissions/s1');

    expect(await screen.findByText('第 1 题')).toBeInTheDocument();
    expect(screen.getByText('回放批注')).toBeInTheDocument();
    expect(await screen.findByText(/批次信息暂时无法同步：批次接口 503/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '第 1 题带补充口径重批' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /以此题校准全班/ })).toBeNull();
    expect(mockApi.getSubmission).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '重试批次信息' }));
    expect(await screen.findByRole('button', { name: /以此题校准全班/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '第 1 题带补充口径重批' })).not.toBeDisabled();
    expect(screen.queryByText(/批次信息暂时无法同步/)).toBeNull();
    expect(mockApi.getSubmission).toHaveBeenCalledTimes(1);
    expect(mockApi.getBatch).toHaveBeenCalledTimes(2);
  });

  it('学生资料页：班级加载中与 503 失败时不闪出「共 0 个」，保留账号区并支持局部重试', async () => {
    mockApi.me.mockResolvedValue(sampleStudent);
    const slowClasses = deferred<StudentClassView[]>();
    mockStudentApi.listMyClasses
      .mockReturnValueOnce(slowClasses.promise)
      .mockResolvedValueOnce(studentClasses);

    renderAt('/student/profile');

    // 慢加载期间：账号信息可见，不闪出「共 0 个」
    expect(await screen.findByRole('heading', { name: '我的班级与账号' })).toBeInTheDocument();
    const sheet = document.querySelector('[data-slot="profile-workbook-sheet"]') as HTMLElement;
    expect(within(sheet).getByText('student_local')).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: /退出登录/ })).toBeInTheDocument();
    expect(within(sheet).getByText('正在读取班级名录…')).toBeInTheDocument();
    expect(within(sheet).queryByText(/共\s*\d+\s*个/)).toBeNull();

    // 失败后：仍不闪出「共 0 个」，账号区保留，局部重试仅重发 listMyClasses
    await act(async () => slowClasses.reject(new Error('班级接口 503')));
    expect(await within(sheet).findByText(/加载班级失败：班级接口 503/)).toBeInTheDocument();
    expect(within(sheet).queryByText(/共\s*\d+\s*个/)).toBeNull();
    expect(within(sheet).getByText('student_local')).toBeInTheDocument();
    expect(within(sheet).getByLabelText(/加入新班级/)).toBeInTheDocument();
    expect(mockApi.me).toHaveBeenCalledTimes(1);

    fireEvent.click(within(sheet).getByRole('button', { name: '重新加载' }));
    expect(await within(sheet).findByText('共 1 个')).toBeInTheDocument();
    expect(within(sheet).getByText('星辰数学班')).toBeInTheDocument();
    expect(mockApi.me).toHaveBeenCalledTimes(1);
    expect(mockStudentApi.listMyClasses).toHaveBeenCalledTimes(2);
  });

  it('学生资料页：确认无班级时才显示「共 0 个」与空态提示', async () => {
    mockApi.me.mockResolvedValue(sampleStudent);
    mockStudentApi.listMyClasses.mockResolvedValueOnce([]);

    renderAt('/student/profile');
    expect(await screen.findByText('共 0 个')).toBeInTheDocument();
    expect(screen.getByText(/尚未加入任何班级/)).toBeInTheDocument();
  });
});
