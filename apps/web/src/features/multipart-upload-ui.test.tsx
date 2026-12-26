import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { StudentAssignmentDetailPage } from '@/features/student/StudentAssignmentDetailPage';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { MAX_PDF_SINGLE_FILE_BYTES, UPLOAD_LIMIT_HINT } from '@/lib/files';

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

    expect(await screen.findByText('单文件 ≤ 50 MB')).toBeInTheDocument();
    expect(screen.getByText(UPLOAD_LIMIT_HINT)).toBeInTheDocument();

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
});
