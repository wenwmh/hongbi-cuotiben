import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { PapersPage } from '@/features/papers/PapersPage';
import { PromotePaperModal } from '@/features/batches/PromotePaperModal';
import { BatchDetailPage } from '@/features/batches/BatchDetailPage';
import { StudentAssignmentDetailPage } from '@/features/student/StudentAssignmentDetailPage';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { MAX_PDF_SINGLE_FILE_BYTES, UPLOAD_LIMIT_HINT } from '@/lib/files';
import { bumpSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPoolQuestions: vi.fn(),
  createPaper: vi.fn(),
  promoteBatchPaper: vi.fn(),
  getBatch: vi.fn(),
  batchStats: vi.fn(),
  listClassStudents: vi.fn(),
  listProviders: vi.fn(),
  createSubmission: vi.fn(),
  runSubmission: vi.fn(),
  sortPages: vi.fn(),
}));

const mockBatchReviewApi = vi.hoisted(() => ({
  getBatchReview: vi.fn(),
}));

const mockAssignmentsApi = vi.hoisted(() => ({
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
}));

const mockStudentApi = vi.hoisted(() => ({
  getMyAssignment: vi.fn(),
  submitMyAssignment: vi.fn(),
  assignmentAttachmentUrl: vi.fn((id: string, idx: number) => `/api/assignments/${id}/attachments/${idx}`),
  myAssignmentFileUrl: vi.fn((id: string, idx: number) => `/api/student/assignments/${id}/files/${idx}`),
  myAssignmentPageUrl: vi.fn(() => '/api/page'),
  myAssignmentPdfUrl: vi.fn(() => '/api/pdf'),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});

vi.mock('@/lib/batchReviewApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/batchReviewApi')>();
  return { ...actual, batchReviewApi: { ...actual.batchReviewApi, ...mockBatchReviewApi } };
});

vi.mock('@/lib/assignmentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/assignmentsApi')>();
  return { ...actual, assignmentsApi: { ...actual.assignmentsApi, ...mockAssignmentsApi } };
});

vi.mock('@/lib/studentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/studentApi')>();
  return { ...actual, studentApi: { ...actual.studentApi, ...mockStudentApi } };
});

function fakePdf(size: number, name: string): File {
  const f = new File(['%PDF-1.4\n%test\n%%EOF\n'], name, { type: 'application/pdf' });
  Object.defineProperty(f, 'size', { value: size, configurable: true });
  return f;
}

describe('50 MB PDF UI pre-check, hints, and upload progress with cancel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({
      id: 't-1',
      username: 'teacher1',
      role: 'teacher',
      prefs: { locale: 'zh-CN' },
      disabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.listPoolQuestions.mockResolvedValue({ items: [], total: 0 });
  });

  it('PapersPage 展示 50 MB PDF 上限提示、选文件即时预检拦截 >50 MB PDF 并支持进度条与取消', async () => {
    let capturedOptions: { onProgress?: (pct: number) => void; signal?: AbortSignal } | undefined;
    mockApi.createPaper.mockImplementation((_body, opts) => {
      capturedOptions = opts;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('上传已取消')));
      });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/papers?tab=papers']}>
        <AppProviders client={qc}>
          <PapersPage />
        </AppProviders>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '提取新试卷' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(UPLOAD_LIMIT_HINT)).toBeInTheDocument();

    const inputs = dialog.querySelectorAll('input[type="file"]');
    const sourceInput = inputs[0] as HTMLInputElement;

    // 1. >50 MiB PDF immediately shows Chinese 50 MB error on pick
    fireEvent.change(sourceInput, {
      target: { files: [fakePdf(MAX_PDF_SINGLE_FILE_BYTES + 1, 'too-big.pdf')] },
    });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('50 MB');

    // 2. Exact 50 MiB PDF passes pre-check, shows upload progress bar, and supports Cancel
    fireEvent.change(within(dialog).getByPlaceholderText(/2026 春八年级下/), {
      target: { value: '50MB大试卷' },
    });
    fireEvent.change(sourceInput, {
      target: { files: [fakePdf(MAX_PDF_SINGLE_FILE_BYTES, 'exact-50m.pdf')] },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /上传并开始提取/ }));

    await waitFor(() => expect(mockApi.createPaper).toHaveBeenCalledTimes(1));
    capturedOptions?.onProgress?.(65);
    const bar = await within(dialog).findByRole('progressbar', { name: '试卷上传进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '65');

    fireEvent.click(within(dialog).getByRole('button', { name: '取消上传' }));
    expect(capturedOptions?.signal?.aborted).toBe(true);
    expect(await within(dialog).findByText('上传已取消')).toBeInTheDocument();
  });

  it('StudentAssignmentDetailPage 展示 50 MB PDF 上限、允许 50 MiB PDF、拦截 >50 MiB PDF 并支持上传取消', async () => {
    mockStudentApi.getMyAssignment.mockResolvedValue({
      id: 'asgn-50m',
      title: '大卷 PDF 作业',
      description: '请提交完整 PDF',
      classId: 'cls-1',
      className: '高三(1)班',
      dueAt: null,
      status: 'open',
      allowResubmit: true,
      showAnswers: false,
      createdAt: '2026-04-01T08:00:00.000Z',
      updatedAt: '2026-04-01T08:00:00.000Z',
      attachments: [],
      state: 'not_submitted',
      canSubmit: true,
      submission: null,
      feedback: null,
    });

    let capturedOpts: { onUploadProgress?: (pct: number) => void; signal?: AbortSignal } | undefined;
    mockStudentApi.submitMyAssignment.mockImplementation((_id, _body, opts) => {
      capturedOpts = opts;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('上传已取消')));
      });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/student/assignments/asgn-50m']}>
        <AppProviders client={qc}>
          <Routes>
            <Route path="/student/assignments/:assignmentId" element={<StudentAssignmentDetailPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText(UPLOAD_LIMIT_HINT)).toBeVisible();
    expect(document.body.textContent?.match(/≤ 50 MB/g)).toHaveLength(1);

    const pdfInput = screen.getByLabelText('上传PDF文件选择') as HTMLInputElement;
    // >50 MiB rejected immediately
    fireEvent.change(pdfInput, {
      target: { files: [fakePdf(MAX_PDF_SINGLE_FILE_BYTES + 1, 'huge-hw.pdf')] },
    });
    expect(await screen.findByText(/超过 50 MB 单文件限制/)).toBeInTheDocument();

    // Exact 50 MiB accepted & uploads with progress + cancel
    fireEvent.change(pdfInput, {
      target: { files: [fakePdf(MAX_PDF_SINGLE_FILE_BYTES, 'ok-50m-hw.pdf')] },
    });
    fireEvent.click(screen.getByRole('button', { name: /提交作业/ }));

    await waitFor(() => expect(mockStudentApi.submitMyAssignment).toHaveBeenCalledTimes(1));
    capturedOpts?.onUploadProgress?.(48);
    const bar = await screen.findByRole('progressbar', { name: '作业上传进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '48');

    fireEvent.click(screen.getByRole('button', { name: '取消上传' }));
    expect(capturedOpts?.signal?.aborted).toBe(true);
    expect(await screen.findByText('上传已取消')).toBeInTheDocument();
  });

  it('UploadProgressBanner 提供阶段语义 aria-live="polite" 且 100% 时显示「文件已发送，正在保存…」不重复 100%', () => {
    const { rerender } = render(
      <UploadProgressBanner stage={{ phase: 'preparing', done: 1, total: 3 }} />,
    );
    const live = screen.getByRole('status');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('正在预处理文件');

    rerender(<UploadProgressBanner stage={{ phase: 'uploading', percent: 42 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('正在上传文件');
    expect(screen.getByText('正在上传 42%')).toBeInTheDocument();

    rerender(<UploadProgressBanner stage={{ phase: 'uploading', percent: 100 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('文件已发送，正在保存');
    expect(screen.getByText('文件已发送，正在保存…')).toBeInTheDocument();
    expect(screen.queryByText(/正在上传 100%/)).toBeNull();
  });

  it('PromotePaperModal 上传期间锁定模式切换、输入框与文件区，进度条常驻底栏且不渲染双重取消按钮', async () => {
    let capturedOpts: { onProgress?: (pct: number) => void; signal?: AbortSignal } | undefined;
    mockApi.promoteBatchPaper.mockImplementation((_batchId, _body, opts) => {
      capturedOpts = opts;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('上传已取消')));
      });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <AppProviders client={qc}>
          <PromotePaperModal
            open
            onOpenChange={() => {}}
            batchId="b-1"
            batchTitle="期中测试"
          />
        </AppProviders>
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog');
    const fileInput = within(dialog).getByLabelText('补传空白原卷文件') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [fakePdf(4 * 1024 * 1024, 'blank.pdf')] },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始高保真提取入库' }));

    await waitFor(() => expect(mockApi.promoteBatchPaper).toHaveBeenCalledTimes(1));
    capturedOpts?.onProgress?.(55);

    // 两个 radio 模式按钮与输入框必须全部禁用
    const radios = within(dialog).getAllByRole('radio');
    expect(radios).toHaveLength(2);
    for (const r of radios) {
      expect(r).toBeDisabled();
    }
    // 只有进度条里的 1 枚「取消上传」按钮，不再渲染底栏置灰的第二枚「取消」按钮
    expect(within(dialog).getByRole('button', { name: '取消上传' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: '取消' })).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消上传' }));
    expect(capturedOpts?.signal?.aborted).toBe(true);
  });

  it('BatchDetailPage 队列上传支持中途取消并阻断后续答卷，切号时静默中止不弹跨号提示', async () => {
    mockApi.getBatch.mockResolvedValue({
      id: 'b-queue',
      ownerId: 't-1',
      title: '队列取消测试批次',
      classId: null,
      paperId: null,
      providerId: null,
      promptTemplateId: null,
      highRes: false,
      solveBeforeGrade: false,
      recheckMode: 'off',
      published: false,
      showAnswers: false,
      referenceText: '',
      referenceFiles: [],
      instructions: '',
      draftStandard: null,
      createdAt: '2026-04-01T00:00:00.000Z',
      submissions: [],
    });
    mockApi.batchStats.mockResolvedValue({
      batchId: 'b-queue',
      submissionCount: 0,
      doneCount: 0,
      avgScore: null,
      maxScore: null,
      questions: [],
    });
    mockApi.listProviders.mockResolvedValue([]);
    mockBatchReviewApi.getBatchReview.mockResolvedValue({
      batchId: 'b-queue',
      totalSubmissions: 0,
      doneSubmissions: 0,
      questions: [],
      students: [],
    });
    mockAssignmentsApi.listAssignments.mockResolvedValue([]);

    let firstOpts: { onProgress?: (pct: number) => void; signal?: AbortSignal } | undefined;
    mockApi.createSubmission.mockImplementation((_batchId, _body, opts) => {
      firstOpts = opts;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('上传已取消')));
      });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/batches/b-queue']}>
        <AppProviders client={qc}>
          <Routes>
            <Route path="/batches/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );

    await screen.findByText('队列取消测试批次');
    const fileInputs = document.querySelectorAll('input[type="file"]');
    // multiFileInputRef is the second file input in the upload dropzone
    const multiInput = fileInputs[1] as HTMLInputElement;
    fireEvent.change(multiInput, {
      target: {
        files: [
          fakePdf(2 * 1024 * 1024, 'student-a.pdf'),
          fakePdf(2 * 1024 * 1024, 'student-b.pdf'),
        ],
      },
    });

    const confirmBtn = await screen.findByRole('button', { name: /确认上传并自动批改/ });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    firstOpts?.onProgress?.(35);
    const bar = await screen.findByRole('progressbar', { name: '答卷上传进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '35');

    // 点击取消后，第 1 份 abort 且不会继续发第 2 份
    fireEvent.click(screen.getByRole('button', { name: '取消上传' }));
    expect(firstOpts?.signal?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: '答卷上传进度' })).toBeNull());
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);

    // 测试切号（StaleSessionError）：不继续发第 2 份且不弹上传完成/失败 Toast
    mockApi.createSubmission.mockReset();
    mockApi.createSubmission.mockImplementation(() => {
      return new Promise((_resolve, reject) => {
        window.setTimeout(() => {
          bumpSessionEpoch();
          reject(new StaleSessionError());
        }, 10);
      });
    });
    fireEvent.change(multiInput, {
      target: {
        files: [
          fakePdf(2 * 1024 * 1024, 'student-c.pdf'),
          fakePdf(2 * 1024 * 1024, 'student-d.pdf'),
        ],
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /确认上传并自动批改/ }));
    await waitFor(() => expect(mockApi.createSubmission).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 40));
    expect(mockApi.createSubmission).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/上传完成/)).toBeNull();
  });
});
