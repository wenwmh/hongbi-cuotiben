import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { PapersPage } from '@/features/papers/PapersPage';
import { StudentAssignmentDetailPage } from '@/features/student/StudentAssignmentDetailPage';
import { MAX_PDF_SINGLE_FILE_BYTES, UPLOAD_LIMIT_HINT } from '@/lib/files';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  listPromptTemplates: vi.fn(),
  listPoolQuestions: vi.fn(),
  createPaper: vi.fn(),
  sortPages: vi.fn(),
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
});
