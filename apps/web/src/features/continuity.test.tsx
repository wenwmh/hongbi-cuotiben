import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
