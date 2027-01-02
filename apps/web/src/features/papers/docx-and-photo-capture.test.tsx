import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { DOCX_MIME, type MistakeView, type PaperDetail, type User } from '@hongbi/schema';
import { ApiError } from '@/lib/api';
import { AppProviders } from '@/app/providers';
import { PapersPage } from '@/features/papers/PapersPage';
import { PaperEditorPage } from '@/features/papers/PaperEditorPage';
import { MistakesPage } from '@/features/mistakes/MistakesPage';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listPapers: vi.fn(),
  getPaper: vi.fn(),
  importDocxPaper: vi.fn(),
  recognizeQuestion: vi.fn(),
  listPoolQuestions: vi.fn(),
  createPoolQuestion: vi.fn(),
  addPaperQuestion: vi.fn(),
  listPromptTemplates: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  createMistake: vi.fn(),
  paperPageUrl: vi.fn((pid: string, page: number) => `/api/papers/${pid}/pages/${page}`),
  paperQuestionFigureUrl: vi.fn((pid: string, qid: string) => `/api/papers/${pid}/questions/${qid}/figure`),
  mistakeFigureUrl: vi.fn((mid: string) => `/api/mistakes/${mid}/figure`),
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
  id: 'u1',
  username: 'teacher_docx',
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

const sampleDocxPaperDetail: PaperDetail = {
  id: 'paper-docx-1',
  ownerId: 'u1',
  title: '八年级期中数学Word卷',
  subject: '数学',
  sourceKind: 'library',
  promptTemplateId: null,
  sourceFiles: [{ key: 'k-docx', mime: DOCX_MIME, name: '八年级期中数学Word卷.docx', bytes: 2048 }],
  answerFiles: [],
  status: 'done',
  fullLatex: '',
  pageCount: 0,
  progressText: 'Word 导入完成',
  error: null,
  createdAt: '2026-04-02T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
  questions: [
    {
      id: 'pq-1',
      paperId: 'paper-docx-1',
      ownerId: 'u1',
      orderIndex: 0,
      no: '1',
      kind: 'choice',
      maxScore: 3,
      stemLatex: '已知 $x^2=4$，求 $x$。',
      optionsJson: ['A. 2', 'B. -2', 'C. $\\pm 2$', 'D. 4'],
      answerLatex: 'C',
      analysisLatex: '平方根有两个。',
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: ['平方根'],
      rubric: [],
      normalizedText: '已知 x^2=4 求 x',
      embedding: null,
      embeddingSpace: '',
      createdAt: '2026-04-02T00:00:00.000Z',
      updatedAt: '2026-04-02T00:00:00.000Z',
    },
  ],
};

const sampleMistake: MistakeView = {
  id: 'm-existing-1',
  ownerId: 'u1',
  questionResultId: null,
  paperQuestionId: null,
  title: '二次函数顶点坐标易错题',
  stemLatex: '已知二次函数 $y = x^2 - 4x + 3$，求顶点坐标。',
  studentWrongLatex: '',
  analysisLatex: '配方得 $y = (x-2)^2 - 1$。',
  figureSvg: null,
  figureImageKey: null,
  figureMode: 'auto',
  topicIds: [],
  favorite: false,
  mastered: false,
  corrections: [],
  similarItems: [],
  normalizedText: '二次函数 y=x^2-4x+3 顶点坐标',
  embedding: null,
  embeddingSpace: '',
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-01T00:00:00.000Z',
  source: null,
};

const sampleRecognizeResult = {
  question: {
    title: '二次函数图像与最值',
    no: '1',
    kind: 'written' as const,
    maxScore: 8,
    stemLatex: '如图，已知抛物线 $y = x^2 - 4x + 3$，求顶点坐标与最小值。',
    optionsJson: [],
    answerLatex: '顶点 $(2,-1)$，最小值 $-1$',
    analysisLatex: '配方得 $y = (x-2)^2 - 1$。',
    knowledgePoints: ['二次函数', '配方法'],
    figure_bbox: [100, 120, 720, 680] as [number, number, number, number],
    figureCaption: '抛物线示意图',
  },
  croppedFigure: { mime: 'image/jpeg' as const, data: 'LzlqLzRBQVM=' },
  similarPaperQuestions: [
    {
      id: 'pq-dup-9',
      paperId: 'paper-old-1',
      paperTitle: '九年级二次函数专练',
      no: '5',
      stemLatex: '已知抛物线 $y = x^2 - 4x + 3$，求顶点坐标。',
      score: 91,
      matchLevel: 'exact' as const,
    },
  ],
  similarMistakes: [
    {
      id: 'm-existing-1',
      title: '二次函数顶点坐标易错题',
      stemLatex: '已知二次函数 $y = x^2 - 4x + 3$，求顶点坐标。',
      score: 88,
      matchLevel: 'exact' as const,
    },
  ],
};

const questionVersion = 'a'.repeat(64);
function poolReceipt(id: string, reused = false) {
  const question = { ...sampleRecognizeResult.question, id, poolStatus: 'verified', parts: [] };
  return { question, questionVersion, reused };
}


function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

async function openCapture() {
  const client = makeQueryClient();
  client.setQueryData(['me'], sampleTeacher);
  render(
    <AppProviders client={client}>
      <MemoryRouter initialEntries={['/papers?tab=pool']}>
        <Routes>
          <Route path="/papers" element={<><Link to="/away">离开题库</Link><PapersPage /></>} />
          <Route path="/away" element={<Link to="/papers?tab=pool">返回题库</Link>} />
        </Routes>
      </MemoryRouter>
    </AppProviders>,
  );
  const moreBtns = await screen.findAllByRole('button', { name: '更多录题与归档操作' });
  fireEvent.keyDown(moreBtns[0], { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '单题拍照录题' }));
  await waitFor(() => expect(screen.queryByText(/正在读取本机拍照草稿/)).toBeNull());
  return screen.getByLabelText('选择单题图片入库');
}

async function selectPaper() {
  const trigger = await screen.findByRole('combobox', { name: '选择目标试卷' });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('option', { name: sampleDocxPaperDetail.title }));
  return screen.findByLabelText('加入试卷题号');
}

describe('Word (.docx) 直导试卷与单题拍照识别录入', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listPapers.mockResolvedValue([]);
    mockApi.listPromptTemplates.mockResolvedValue([]);
    mockApi.getPaper.mockResolvedValue(sampleDocxPaperDetail);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([sampleMistake]);
    mockApi.recognizeQuestion.mockResolvedValue(sampleRecognizeResult);
    mockApi.listPoolQuestions.mockResolvedValue({ items: [], total: 0 });
  });

  afterEach(() => {
    cleanup();
  });

  it('PapersPage：选入 .docx 文件自动切换至 Word 直导模式并提交 importDocxPaper', async () => {
    mockApi.importDocxPaper.mockResolvedValueOnce({
      paper: sampleDocxPaperDetail,
      questions: sampleDocxPaperDetail.questions,
      stats: {
        questionCount: 10,
        mathCount: 6,
        imageCount: 2,
        skippedUnsupportedImages: 0,
        mode: 'ai',
        notice: null,
      },
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers?tab=papers']}>
          <Routes>
            <Route path="/papers" element={<PapersPage />} />
            <Route path="/papers/:id" element={<div data-testid="paper-detail-landed">paper-landed</div>} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /提取新试卷/ }));
    expect(screen.getByText('Word (.docx) 直导')).toBeTruthy();

    // 在默认的 PDF/图片模式下直接选入 .docx 文件 -> 自动切到 Word 直导模式并回填标题
    const visualFileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
    const docxFile = new File(['PK\x03\x04fake-docx'], '初二数学期中.docx', { type: DOCX_MIME });
    fireEvent.change(visualFileInput, { target: { files: [docxFile] } });

    await waitFor(() => {
      expect(screen.getByText('Word (.docx) 原生直导试卷')).toBeTruthy();
    });
    const titleInput = screen.getByDisplayValue('初二数学期中') as HTMLInputElement;
    expect(titleInput.value).toBe('初二数学期中');

    fireEvent.click(screen.getByRole('button', { name: '一键解析并导入题库' }));

    await waitFor(() => {
      expect(mockApi.importDocxPaper).toHaveBeenCalledTimes(1);
    });
    expect(mockApi.importDocxPaper).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '初二数学期中',
        docx: expect.objectContaining({ name: '初二数学期中.docx' }),
        useAi: true,
      }),
    );
    expect(await screen.findByText(/Word 导入完成/)).toBeTruthy();
    expect(screen.queryByTestId('paper-detail-landed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '编辑试卷' }));
    expect(await screen.findByTestId('paper-detail-landed')).toBeTruthy();
  });

  // @invariant HB-INV-POOL-PHOTO
  it('拍照录题：十张照片并发限流、乱序归属、单项失败重试且关闭重开保留结果', async () => {
    const deferred: Array<{
      resolve: (result: typeof sampleRecognizeResult) => void;
      reject: (error: Error) => void;
    }> = [];
    const requests: unknown[] = [];
    mockApi.recognizeQuestion.mockImplementation((request: unknown) => {
      requests.push(request);
      return new Promise((resolve, reject) => deferred.push({ resolve, reject }));
    });

    const input = await openCapture();
    const files = Array.from({ length: 10 }, (_, index) =>
      new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, index + 1])], `q${index + 1}.jpg`, {
        type: 'image/jpeg',
      }),
    );
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[0]).toEqual(
      expect.objectContaining({
        checkDuplicates: true,
        image: { data: expect.any(String), mime: 'image/jpeg' },
      }),
    );

    const settled = new Set<number>();
    while (settled.size < 10) {
      const current = deferred.findLastIndex((_, index) => !settled.has(index));
      settled.add(current);
      if (current === 0) {
        deferred[current].reject(new Error('模拟慢网失败'));
      } else {
        deferred[current].resolve({
          ...sampleRecognizeResult,
          question: { ...sampleRecognizeResult.question, stemLatex: `题干 ${current + 1}` },
        });
      }
      await waitFor(() => {
        expect(requests.length).toBe(Math.min(10, settled.size + 3));
      });
    }

    await waitFor(() => expect(screen.getByText('识别失败')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '仅重试此题' }));
    await waitFor(() => expect(requests).toHaveLength(11));
    deferred[10].resolve({
      ...sampleRecognizeResult,
      question: { ...sampleRecognizeResult.question, stemLatex: '重试成功题干' },
    });
    expect(await screen.findByText('重试成功题干')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /10\. q10\.jpg/ }));
    expect(screen.getByPlaceholderText('拍照识别后自动填充，也可直接输入题干…')).toHaveValue('题干 10');
    expect(screen.getByLabelText('拍照录题队列')).toHaveTextContent('10. q10.jpg');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /继续处理 10 道拍照题/ }));
    expect(screen.getByLabelText('拍照录题队列')).toHaveTextContent('10. q10.jpg');
    expect(screen.getByPlaceholderText('拍照识别后自动填充，也可直接输入题干…')).toHaveValue('题干 10');
  });

  // @invariant HB-INV-POOL-PHOTO
  it('拍照录题：保留人工修订与识别原图，保存双击只提交一次', async () => {
    mockApi.recognizeQuestion.mockResolvedValue(sampleRecognizeResult);
    let finishSave: ((result: { question: { id: string }; reused: boolean }) => void) | undefined;
    mockApi.createPoolQuestion.mockImplementation(
      () => new Promise((resolve) => { finishSave = resolve; }),
    );

    const input = await openCapture();
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 3])], 'manual.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(mockApi.recognizeQuestion).toHaveBeenCalledTimes(1));
    const stemInput = await screen.findByPlaceholderText('拍照识别后自动填充，也可直接输入题干…');
    fireEvent.change(stemInput, { target: { value: '教师核改后的题干' } });

    const saveButton = screen.getByRole('button', { name: '存入题库' });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    await waitFor(() => expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1));
    expect(mockApi.createPoolQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        poolStatus: 'verified',
        stemLatex: '教师核改后的题干',
        deduplicate: true,
        inlineFigure: sampleRecognizeResult.croppedFigure,
      }),
    );

    finishSave?.(poolReceipt('saved'));
    await waitFor(() => expect(screen.getByLabelText('拍照录题队列')).toHaveTextContent('已保存'));
    expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1);
  });

  it('保存后连点和再次提交不会入库下一题，回执只报告本题实际完成的动作', async () => {
    mockApi.listPapers.mockResolvedValue([sampleDocxPaperDetail]);
    mockApi.createPoolQuestion
      .mockResolvedValueOnce(poolReceipt('first'))
      .mockResolvedValueOnce(poolReceipt('existing', true));
    mockApi.addPaperQuestion.mockResolvedValueOnce({ ...sampleRecognizeResult.question, id: 'added', questionId: 'existing', paperId: sampleDocxPaperDetail.id, no: '13' });
    const input = await openCapture();
    const files = ['A.jpg', 'B.jpg'].map((name) => new File([name], name, { type: 'image/jpeg' }));
    fireEvent.change(input, { target: { files } });
    await screen.findAllByText('待核对');
    fireEvent.click(await screen.findByRole('button', { name: /B.jpg.*待核对/ }));
    fireEvent.click(screen.getByText('同时加入现有试卷'));
    const submit = document.getElementById('pool-photo-capture-form')!;
    expect(screen.getByText('请选择目标试卷')).toBeInTheDocument();
    fireEvent.submit(submit);
    expect(mockApi.createPoolQuestion).not.toHaveBeenCalled();
    fireEvent.change(await selectPaper(), { target: { value: '13' } });
    fireEvent.click(screen.getByRole('button', { name: /A.jpg/ }));
    const save = screen.getByRole('button', { name: '存入题库' });
    fireEvent.click(save);
    await screen.findByText('第 1 张已存入题库');
    expect(save).toBeDisabled();
    fireEvent.click(save);
    fireEvent.submit(submit);
    expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1);
    expect(mockApi.addPaperQuestion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /B.jpg/ }));
    expect(screen.queryByText('第 1 张已存入题库')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));
    await screen.findByText(`第 2 张已复用题库已有题目，已加入《${sampleDocxPaperDetail.title}》第 13 题`);
    expect(mockApi.addPaperQuestion).toHaveBeenCalledWith(sampleDocxPaperDetail.id, expect.objectContaining({ no: '13' }));
  });

  it('手填与旧服务回执的答案不一致时保留解析，阻止自动加卷', async () => {
    mockApi.listPapers.mockResolvedValue([sampleDocxPaperDetail]);
    mockApi.createPoolQuestion.mockResolvedValueOnce(poolReceipt('other', true));
    await openCapture();
    fireEvent.change(screen.getByPlaceholderText(/拍照识别后自动填充/), { target: { value: '求值' } });
    fireEvent.change(screen.getByLabelText('参考答案（可选）'), { target: { value: '乙' } });
    fireEvent.change(screen.getByLabelText('解析（可选）'), { target: { value: '新解析' } });
    fireEvent.click(screen.getByText('同时加入现有试卷'));
    await selectPaper();
    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));
    await screen.findByText('已核对，允许手动重试');
    expect(screen.getByText(/回执与原稿的答案或解析不一致/)).toBeInTheDocument();
    expect(screen.getByDisplayValue('新解析')).toBeDisabled();
    expect(mockApi.createPoolQuestion).toHaveBeenCalledWith(expect.objectContaining({ answerLatex: '乙', analysisLatex: '新解析' }));
    expect(mockApi.addPaperQuestion).not.toHaveBeenCalled();
  });

  it('加卷冲突锁定原稿，待查时先核对，改题号后只补加卷', async () => {
    mockApi.listPapers.mockResolvedValue([sampleDocxPaperDetail]);
    mockApi.createPoolQuestion.mockResolvedValueOnce(poolReceipt('created'));
    mockApi.addPaperQuestion
      .mockRejectedValueOnce(new ApiError(409, '题号冲突'))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ ...sampleRecognizeResult.question, id: 'added', questionId: 'created', paperId: sampleDocxPaperDetail.id, no: '17' });
    const input = await openCapture();
    fireEvent.change(input, { target: { files: [new File(['F'], 'F.jpg', { type: 'image/jpeg' })] } });
    const stem = await screen.findByDisplayValue(sampleRecognizeResult.question.stemLatex);
    fireEvent.click(screen.getByText('同时加入现有试卷'));
    await selectPaper();
    fireEvent.click(screen.getByRole('button', { name: '存入题库并加入试卷' }));
    await screen.findByText(/加入《八年级期中数学Word卷》失败/);
    expect(stem).toBeDisabled();
    expect(screen.queryByText('同时加入现有试卷')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /继续处理 1 道拍照题/ }));
    expect(screen.getByDisplayValue(sampleRecognizeResult.question.stemLatex)).toBeDisabled();
    fireEvent.change(screen.getByLabelText('加入试卷题号'), { target: { value: '17' } });
    const retry = screen.getByRole('button', { name: '仅加入试卷' });
    fireEvent.click(retry);
    await screen.findByText('加卷待查');
    expect(retry).toBeDisabled();
    expect(screen.queryByText(/已加入《/)).toBeNull();
    fireEvent.click(screen.getByText('已核对，允许手动重试'));
    fireEvent.click(retry);
    await screen.findByText(`第 1 张已加入《${sampleDocxPaperDetail.title}》第 17 题`);
    expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1);
    expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(3);
    expect(mockApi.addPaperQuestion).toHaveBeenLastCalledWith(sampleDocxPaperDetail.id, expect.objectContaining({
      no: '17', questionId: 'created', questionVersion, maxScore: 8,
    }));
  });

  it('暂存不可用时仍可跨路由保留修订，重新点选当前照片不覆盖输入', async () => {
    const input = await openCapture();
    const photo = new File(['photo'], 'local.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [photo] } });
    const stem = await screen.findByDisplayValue(sampleRecognizeResult.question.stemLatex);
    fireEvent.change(stem, { target: { value: '未保存的修订' } });
    fireEvent.click(screen.getByRole('button', { name: /local.jpg/ }));
    expect(screen.getByText(/本机暂存不可用/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByText('离开题库'));
    fireEvent.click(await screen.findByText('返回题库'));
    fireEvent.click(await screen.findByRole('button', { name: /继续处理 1 道拍照题/ }));
    expect(screen.getByDisplayValue('未保存的修订')).toBeInTheDocument();
    expect(mockApi.recognizeQuestion).toHaveBeenCalledTimes(1);
  });

  it('网络中断导致入库结果未知时，回车和重开弹窗均不能重新提交', async () => {
    mockApi.createPoolQuestion.mockRejectedValueOnce(new Error('网络中断'));
    const input = await openCapture();
    fireEvent.change(input, { target: { files: [new File(['photo'], 'save.jpg', { type: 'image/jpeg' })] } });
    await screen.findByDisplayValue(sampleRecognizeResult.question.stemLatex);
    fireEvent.click(screen.getByRole('button', { name: '存入题库' }));
    await screen.findByText('入库待查');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /继续处理 1 道拍照题/ }));
    expect(screen.getByRole('button', { name: '存入题库' })).toBeDisabled();
    fireEvent.submit(document.getElementById('pool-photo-capture-form')!);
    expect(mockApi.createPoolQuestion).toHaveBeenCalledTimes(1);
  });

  it('PaperEditorPage：纯 Word 卷隐藏重新提取，拍照录题支持预览配图、查重提示与带图入卷', async () => {
    mockApi.addPaperQuestion.mockResolvedValueOnce({
      ...sampleDocxPaperDetail.questions[0],
      id: 'pq-photo-2',
      no: '2',
      stemLatex: sampleRecognizeResult.question.stemLatex,
      figureImageKey: 'papers/paper-docx-1/figures/photo-1.jpg',
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers/paper-docx-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByDisplayValue('1')).toBeTruthy();
    expect(screen.queryByText(/Word 原生导入试卷/)).toBeNull();
    expect(screen.queryByRole('button', { name: '重新提取整卷' })).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: /拍照录题/ })[0]);
    expect(await screen.findByText('单题拍照识别录题')).toBeTruthy();

    const fileInput = document.querySelector('input[type="file"][accept^="image/"]') as HTMLInputElement;
    const photoFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], 'q.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(fileInput, { target: { files: [photoFile] } });

    await waitFor(() => {
      expect(mockApi.recognizeQuestion).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText(/九年级二次函数专练/)).toBeTruthy();
    expect(screen.getByText('保留自动裁剪原图配图')).toBeTruthy();
    // 原卷已有第 1 题，自动顺延到第 2 题避免冲突
    expect((screen.getByDisplayValue('2') as HTMLInputElement).value).toBe('2');

    fireEvent.click(screen.getByRole('button', { name: '加入当前试卷' }));
    await waitFor(() => {
      expect(mockApi.addPaperQuestion).toHaveBeenCalledWith(
        'paper-docx-1',
        expect.objectContaining({
          no: '2',
          figureImage: sampleRecognizeResult.croppedFigure,
        }),
      );
    });
  });

  it('MistakesPage：+ 录入弹窗支持拍照识别、查重提醒、关联题库原题并携带配图保存', async () => {
    mockApi.createMistake.mockResolvedValueOnce({
      ...sampleMistake,
      id: 'm-new-photo',
      title: sampleRecognizeResult.question.title,
      figureImageKey: 'mistakes/manual/photo-1.jpg',
      paperQuestionId: 'pq-dup-9',
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/mistakes']}>
          <Routes>
            <Route path="/mistakes" element={<MistakesPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const openBtn = await screen.findByRole('button', { name: /录入/ });
    fireEvent.click(openBtn);
    expect(await screen.findByText('拍照识别录入')).toBeTruthy();
    expect(screen.getByText('手动填写')).toBeTruthy();

    const dialog = screen.getByRole('dialog');
    const fileInput = dialog.querySelector('input[type="file"][accept^="image/"]') as HTMLInputElement;
    const photoFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], 'mistake.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(fileInput, { target: { files: [photoFile] } });

    await waitFor(() => {
      expect(mockApi.recognizeQuestion).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByDisplayValue('二次函数图像与最值')).toBeTruthy();
    expect(screen.getByText('跳转查看已有错题')).toBeTruthy();
    expect(screen.getByText('保留原图配图')).toBeTruthy();

    // 点击关联题库原题
    fireEvent.click(screen.getByRole('button', { name: /关联题库原题/ }));
    expect(screen.getByText('已关联题库原题')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存错题' }));
    await waitFor(() => {
      expect(mockApi.createMistake).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '二次函数图像与最值',
          paperQuestionId: 'pq-dup-9',
          figureImage: sampleRecognizeResult.croppedFigure,
        }),
      );
    });
  });

  it('PaperPhotoCaptureDialog：修改选项文字后合并 structuredOptions 避免 400，且切为解答题时不发送 optionFigureImages (Frontend P1-4)', async () => {
    const svgA = '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>';
    mockApi.recognizeQuestion.mockResolvedValue({
      question: {
        title: 'AI 图标对称性',
        no: '2',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '下列图标是中心对称图形的是（ ）',
        optionsJson: ['A. DeepSeek', 'B. ChatGPT'],
        structuredOptions: [
          { key: 'A', contentLatex: 'DeepSeek', figureSvg: svgA, figureImageKey: null },
          { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: null },
        ],
        optionLayout: 'inline-4',
        parts: [],
        answerLatex: 'B',
        analysisLatex: 'B 中心对称',
        answerSource: 'official',
        knowledgePoints: ['中心对称'],
        figure_bbox: null,
        figureCaption: null,
        figureKind: 'none',
        figureSvg: null,
        figureTikz: null,
        figureMode: 'auto',
        diagramSpec: null,
      },
      croppedFigure: null,
      croppedOptionFigures: [
        { optionKey: 'A', mime: 'image/jpeg', data: 'AAAA' },
        { optionKey: 'B', mime: 'image/jpeg', data: 'BBBB' },
      ],
      similarPaperQuestions: [],
      similarMistakes: [],
    });
    mockApi.addPaperQuestion.mockResolvedValue({
      ...sampleDocxPaperDetail.questions[0],
      id: 'pq-added-2',
      no: '2',
    });

    render(
      <AppProviders client={makeQueryClient()}>
        <MemoryRouter initialEntries={['/papers/paper-docx-1']}>
          <Routes>
            <Route path="/papers/:paperId" element={<PaperEditorPage />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const captureBtns = await screen.findAllByRole('button', { name: /拍照录题/ });
    fireEvent.click(captureBtns[0]);

    const dialog = await screen.findByRole('dialog');
    const fileInput = dialog.querySelector('input[type="file"][accept^="image/"]') as HTMLInputElement;
    const photoFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], 'choice.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(fileInput, { target: { files: [photoFile] } });

    await waitFor(() => {
      expect(mockApi.recognizeQuestion).toHaveBeenCalledTimes(1);
    });

    // 1. Edit optionsText -> structuredOptions must merge updated text while keeping figureSvg & optionFigureImages
    const optionsBox = (await screen.findByDisplayValue(/DeepSeek/)) as HTMLTextAreaElement;
    fireEvent.change(optionsBox, { target: { value: 'A. DeepSeek-R1\nB. ChatGPT' } });

    fireEvent.click(screen.getByRole('button', { name: /加入当前试卷/ }));
    await waitFor(() => {
      expect(mockApi.addPaperQuestion).toHaveBeenCalledWith(
        'paper-docx-1',
        expect.objectContaining({
          optionsJson: ['A. DeepSeek-R1', 'B. ChatGPT'],
          structuredOptions: [
            { key: 'A', contentLatex: 'DeepSeek-R1', figureSvg: svgA, figureImageKey: null },
            { key: 'B', contentLatex: 'ChatGPT', figureSvg: null, figureImageKey: null },
          ],
          optionFigureImages: [
            { optionKey: 'A', mime: 'image/jpeg', data: 'AAAA' },
            { optionKey: 'B', mime: 'image/jpeg', data: 'BBBB' },
          ],
        }),
      );
    });

    // 2. Re-open, recognize, switch kind to written -> MUST NOT send optionFigureImages
    mockApi.addPaperQuestion.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: /拍照录题/ })[0]);
    const dialog2 = await screen.findByRole('dialog');
    const fileInput2 = dialog2.querySelector('input[type="file"][accept^="image/"]') as HTMLInputElement;
    fireEvent.change(fileInput2, { target: { files: [photoFile] } });
    await screen.findByDisplayValue(/DeepSeek/);

    const kindSelect = dialog2.querySelector('select') as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'written' } });
    fireEvent.click(screen.getByRole('button', { name: /加入当前试卷/ }));
    await waitFor(() => {
      expect(mockApi.addPaperQuestion).toHaveBeenCalledTimes(1);
    });
    const sentPayload = mockApi.addPaperQuestion.mock.calls[0][1];
    expect(sentPayload.optionFigureImages).toBeUndefined();
  });
});
