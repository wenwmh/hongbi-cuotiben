import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { PaperDetail, PaperQuestion, User } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  getPaper: vi.fn(),
  listPromptTemplates: vi.fn(),
  detectCorners: vi.fn(),
  scanImage: vi.fn(),
  recropPaperQuestionFigure: vi.fn(),
  updatePaperQuestion: vi.fn(),
  paperPageUrl: vi.fn((pid: string, page: number) => `/api/papers/${pid}/pages/${page}`),
  paperQuestionFigureUrl: vi.fn(
    (pid: string, qid: string, v?: string | null) =>
      `/api/papers/${pid}/questions/${qid}/figure${v ? `?v=${encodeURIComponent(v)}` : ''}`,
  ),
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

vi.mock('@/lib/sse', () => ({
  connectSse: vi.fn(() => ({ close: vi.fn() })),
  usePaperEvents: vi.fn(() => ({ connection: 'connected' })),
}));

const sampleTeacher: User = {
  id: 'u-scan-1',
  username: 'teacher_scan',
  role: 'teacher',
  disabled: false,
  prefs: {
    locale: 'zh-CN',
    embeddingMode: 'auto',
    defaultHighRes: false,
    defaultSolveBeforeGrade: false,
    defaultRecheckMode: 'off',
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

const TINY_JPEG_B64 = btoa('\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9');

function makeFile(name: string, type: string, content = 'fake-bytes'): File {
  return new File([content], name, { type, lastModified: 1700000000000 });
}

function makeQuestion(extra?: Partial<PaperQuestion>): PaperQuestion {
  return {
    id: 'pq-geo-1',
    paperId: 'paper-recrop-1',
    ownerId: 'u-scan-1',
    orderIndex: 0,
    no: '18',
    kind: 'written',
    maxScore: 10,
    stemLatex: '如图，在 $\\triangle ABC$ 中，$D$ 为 $BC$ 中点，求证 $AD \\perp BC$。',
    optionsJson: [],
    answerLatex: '略',
    analysisLatex: '利用等腰三角形三线合一。',
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: ['等腰三角形'],
    rubric: [],
    normalizedText: '如图在三角形ABC中',
    embedding: null,
    embeddingSpace: '',
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
    ...extra,
  };
}

describe('Item #62 PR3: FileThumbStrip 扫描净底/裁边弹窗 & PaperEditorPage 原卷拖框重裁配图', () => {
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = vi.fn(() => `blob:scan-test-${++seq}`);
    URL.revokeObjectURL = vi.fn();

    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.detectCorners.mockResolvedValue({
      corners: [
        [90, 80],
        [910, 95],
        [895, 920],
        [80, 905],
      ],
      confident: true,
      width: 1200,
      height: 1600,
    });
    mockApi.scanImage.mockResolvedValue({
      data: TINY_JPEG_B64,
      width: 1100,
      height: 1500,
      appliedWarp: true,
      confident: true,
      corners: [
        [90, 80],
        [910, 95],
        [895, 920],
        [80, 905],
      ],
    });
  });

  afterEach(() => {
    cleanup();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('FileThumbStrip 支持一键扫描净底（跳过 PDF）、一键还原原图，以及打开扫描裁边弹窗应用透视扫描件', async () => {
    const imgFile = makeFile('page_1.jpg', 'image/jpeg', 'orig-jpg-1');
    const pdfFile = makeFile('exam.pdf', 'application/pdf', '%PDF-1.4');
    let latestFiles: File[] = [imgFile, pdfFile];

    function Harness() {
      const [files, setFiles] = useState<File[]>([imgFile, pdfFile]);
      latestFiles = files;
      return (
        <FileThumbStrip
          files={files}
          onMove={vi.fn()}
          onReplaceFiles={setFiles}
          enableAiSort={false}
        />
      );
    }

    render(
      <AppProviders>
        <Harness />
      </AppProviders>,
    );

    // 1) 点击「一键扫描净底」，仅扫描位图照片并自动跳过 PDF
    const batchBtn = screen.getByRole('button', { name: /一键扫描净底/ });
    fireEvent.click(batchBtn);

    await waitFor(() => expect(mockApi.scanImage).toHaveBeenCalledTimes(1));
    expect(mockApi.scanImage).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'shadow_clean', deskew: true }),
      { signal: expect.any(AbortSignal) },
    );
    await waitFor(() => expect(screen.getByText('已扫描')).toBeInTheDocument());
    expect(latestFiles[0]).not.toBe(imgFile);
    expect(latestFiles[0].name).toBe('page_1_scan.jpg');
    expect(latestFiles[1]).toBe(pdfFile);

    // 2) 点击「还原原图」恢复原始照片对象
    fireEvent.click(screen.getByRole('button', { name: /还原原图/ }));
    await waitFor(() => expect(latestFiles[0]).toBe(imgFile));
    expect(screen.queryByText('已扫描')).toBeNull();

    // 3) 点击单张缩略图上的「扫描裁边」打开 ScanDocumentModal
    fireEvent.click(screen.getByRole('button', { name: /扫描裁边第 1 页/ }));
    await waitFor(() => expect(mockApi.detectCorners).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('扫描裁边与去阴影白底')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /拖拽调整左上角/ })).toBeInTheDocument();

    // 点击独立的「预览对比」开关按钮触发扫描预览
    fireEvent.click(screen.getByRole('button', { name: /预览对比/ }));
    await waitFor(() => expect(mockApi.scanImage).toHaveBeenCalledTimes(2));
    expect(await screen.findByAltText('扫描白底效果预览')).toBeInTheDocument();

    // 点击「应用扫描件」无缝替换 FileThumbStrip 中的图片并标记已扫描
    fireEvent.click(screen.getByRole('button', { name: /应用扫描件/ }));
    await waitFor(() => expect(screen.queryByText('扫描裁边与去阴影白底')).toBeNull());
    await waitFor(() => expect(screen.getByText('已扫描')).toBeInTheDocument());
    expect(latestFiles[0]).not.toBe(imgFile);
  });

  it('PaperEditorPage 支持打开 FigureRecropModal 在原卷上拖拽框选并保存重裁配图，且同步失效关联查询', async () => {
    const initialQ = makeQuestion({ figureImageKey: null });
    const updatedQ = makeQuestion({
      figureImageKey: 'papers/paper-recrop-1/figures/recrop-pq-geo-1-abc.jpg',
      figureMode: 'image',
      updatedAt: '2026-04-02T01:00:00.000Z',
    });

    const paperDetail: PaperDetail = {
      id: 'paper-recrop-1',
      ownerId: 'u-scan-1',
      title: '八年级几何月考卷',
      subject: '数学',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [
        { key: 'originals/paper/paper-recrop-1/p1.jpg', mime: 'image/jpeg', name: 'p1.jpg', bytes: 1024 },
      ],
      answerFiles: [],
      status: 'done',
      pageCount: 2,
      progressText: '已完成',
      error: null,
      fullLatex: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: [initialQ],
    };

    mockApi.getPaper.mockResolvedValue(paperDetail);
    mockApi.recropPaperQuestionFigure.mockImplementation(async () => {
      paperDetail.questions = [updatedQ];
      return { ...updatedQ, hasFigureImage: true };
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    render(
      <AppProviders client={qc}>
        <MemoryRouter initialEntries={['/papers/paper-recrop-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const openBtn = await screen.findByRole('button', { name: /从原卷框选配图/ });
    fireEvent.click(openBtn);

    expect(await screen.findByText(/从原卷框选配图 · 第 18 题/)).toBeInTheDocument();
    expect(screen.getByText('第 1 / 2 页')).toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: /保存为本题配图/ });
    expect(saveBtn).toBeDisabled();

    // 在原卷画布上模拟按下拖拽框选矩形 [150, 200, 750, 700]
    const stage = document.querySelector('[data-slot="figure-recrop-stage"]') as HTMLElement;
    expect(stage).not.toBeNull();
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 1000,
      right: 1000,
      bottom: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent(stage, new MouseEvent('pointerdown', { bubbles: true, clientX: 150, clientY: 200 }));
    fireEvent(stage, new MouseEvent('pointermove', { bubbles: true, clientX: 750, clientY: 700 }));
    fireEvent(stage, new MouseEvent('pointerup', { bubbles: true, clientX: 750, clientY: 700 }));

    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(mockApi.recropPaperQuestionFigure).toHaveBeenCalledWith('paper-recrop-1', 'pq-geo-1', {
        page: 1,
        bbox: [150, 200, 750, 700],
        cleanBackground: true,
      }),
    );

    // 成功后同步刷新 4 个关联缓存键，且按钮切换为「重框配图」
    await waitFor(() => expect(screen.getByRole('button', { name: /重框配图/ })).toBeInTheDocument());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['paper', 'paper-recrop-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['papers'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['mistakes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['class-student-mistakes'] });
  });

  it('FigureRecropModal 支持纯键盘「默认选框」+ 方向键微调手柄与平移选框并完整保存配图', async () => {
    const initialQ = makeQuestion({ figureImageKey: null });
    const updatedQ = makeQuestion({
      figureImageKey: 'papers/paper-recrop-1/figures/recrop-kb-1.jpg',
      figureMode: 'image',
    });
    const paperDetail: PaperDetail = {
      id: 'paper-recrop-1',
      ownerId: 'u-scan-1',
      title: '键盘无障碍测试卷',
      subject: '数学',
      sourceKind: 'library',
      promptTemplateId: null,
      sourceFiles: [
        { key: 'originals/paper/paper-recrop-1/p1.jpg', mime: 'image/jpeg', name: 'p1.jpg', bytes: 1024 },
      ],
      answerFiles: [],
      status: 'done',
      pageCount: 1,
      progressText: '已完成',
      error: null,
      fullLatex: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
      questions: [initialQ],
    };
    mockApi.getPaper.mockResolvedValue(paperDetail);
    mockApi.recropPaperQuestionFigure.mockResolvedValue({ ...updatedQ, hasFigureImage: true });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <AppProviders client={qc}>
        <MemoryRouter initialEntries={['/papers/paper-recrop-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /从原卷框选配图/ }));
    expect(await screen.findByText(/从原卷框选配图 · 第 18 题/)).toBeInTheDocument();

    // 1) 点击「默认选框」生成 [200, 200, 800, 800]
    fireEvent.click(screen.getByRole('button', { name: /默认选框/ }));
    const seHandle = await screen.findByRole('button', { name: '调整右下角' });
    // 2) 方向键微调右下角：ArrowRight (+10) & Shift+ArrowDown (+30) => [200, 200, 810, 830]
    fireEvent.keyDown(seHandle, { key: 'ArrowRight' });
    fireEvent.keyDown(seHandle, { key: 'ArrowDown', shiftKey: true });
    // 3) 方向键平移整个选框：ArrowLeft (-10) => [190, 200, 800, 830]
    const boxRegion = screen.getByRole('region', { name: /选区位置微调/ });
    fireEvent.keyDown(boxRegion, { key: 'ArrowLeft' });

    fireEvent.click(screen.getByRole('button', { name: /保存为本题配图/ }));
    await waitFor(() =>
      expect(mockApi.recropPaperQuestionFigure).toHaveBeenCalledWith('paper-recrop-1', 'pq-geo-1', {
        page: 1,
        bbox: [190, 200, 800, 830],
        cleanBackground: true,
      }),
    );
  });

  it('FileThumbStrip 先自动排页再扫描后点撤销排序：保留已扫描图片且恢复原顺序，且重开扫描读取原始底图', async () => {
    // 故意以倒序 page_2 -> page_1 传入，触发自然自动排页为 [page_1, page_2]
    const origPage2 = makeFile('page_2.jpg', 'image/jpeg', 'orig-content-2');
    const origPage1 = makeFile('page_1.jpg', 'image/jpeg', 'orig-content-1');
    let latestFiles: File[] = [];

    function Harness() {
      const [files, setFiles] = useState<File[]>([origPage2, origPage1]);
      latestFiles = files;
      return (
        <FileThumbStrip
          files={files}
          onMove={vi.fn()}
          onReorderFiles={setFiles}
          onReplaceFiles={setFiles}
          enableAiSort={false}
        />
      );
    }

    render(
      <AppProviders>
        <Harness />
      </AppProviders>,
    );

    // 1) 自动按文件名理顺为 [origPage1, origPage2]，出现「撤销」按钮
    await waitFor(() => expect(latestFiles.map((f) => f.name)).toEqual(['page_1.jpg', 'page_2.jpg']));
    expect(screen.getByRole('button', { name: '撤销排序' })).toBeInTheDocument();

    // 2) 执行一键扫描净底：两个文件均被替换为 *_scan.jpg
    fireEvent.click(screen.getByRole('button', { name: /一键扫描净底/ }));
    await waitFor(() => expect(mockApi.scanImage).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(latestFiles.map((f) => f.name)).toEqual(['page_1_scan.jpg', 'page_2_scan.jpg']),
    );
    const scannedPage1 = latestFiles[0];
    const scannedPage2 = latestFiles[1];

    // 3) 点击「撤销排序」：顺序恢复为 [page_2, page_1]，且两张均保留已扫描对象（未被退回未扫描原图）
    fireEvent.click(screen.getByRole('button', { name: '撤销排序' }));
    await waitFor(() => expect(latestFiles).toEqual([scannedPage2, scannedPage1]));

    // 4) 对已扫描的第 1 张（当前为 scannedPage2）再次点击「扫描裁边」，弹窗读取的是原始未裁底图 origPage2，而非二次扫描件
    mockApi.detectCorners.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /扫描裁边第 1 页/ }));
    await waitFor(() => expect(mockApi.detectCorners).toHaveBeenCalledTimes(1));
    // detectCorners 收到的 base64 应来自 origPage2（'orig-content-2'）而非 TINY_JPEG_B64
    expect(mockApi.detectCorners).toHaveBeenCalledWith(btoa('orig-content-2'), expect.anything());
    // 弹窗内还提供单张「还原原图」按钮
    const modalRestoreBtn = await screen.findByRole('button', { name: /还原原图/ });
    fireEvent.click(modalRestoreBtn);
    await waitFor(() => expect(latestFiles[0]).toBe(origPage2));
    expect(latestFiles[1]).toBe(scannedPage1);
  });
});
