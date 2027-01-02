import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import type { MistakeHintResult, MistakeView } from '@hongbi/schema';
import { AppProviders } from '@/app/providers';
import { MistakesPage } from '@/features/mistakes/MistakesPage';
import { StaleSessionError } from '@/lib/sessionChanges';
import { hasBlockingShortcutOverlay } from '@/lib/shortcuts';

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  listTopics: vi.fn(),
  listMistakes: vi.fn(),
  searchMistakes: vi.fn(),
  updateMistake: vi.fn(),
  bulkMistakes: vi.fn(),
  indexMistake: vi.fn(),
  getMistakeHint: vi.fn(),
  addMistakeCorrection: vi.fn(),
  generateSimilarPractice: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, ...mockApi },
  };
});

const sampleTeacher = {
  id: 'u1',
  username: 'teacher_wang',
  role: 'teacher' as const,
  disabled: false,
  prefs: { locale: 'zh-CN' },
  createdAt: '2026-04-01T00:00:00Z',
};

const sampleMistake: MistakeView = {
  id: 'm-hint-ui-1',
  ownerId: 'u1',
  questionResultId: 'r1',
  paperQuestionId: null,
  title: '二次函数配方求最值',
  stemLatex: '已知抛物线 $y = x^2 - 4x + 5$，求函数的最小值。',
  studentWrongLatex: '顶点横坐标写成 $-2$，算出最小值 $17$',
  analysisLatex: '机密原解析：配方得 $y = (x - 2)^2 + 1$，最小值为 $1$。',
  figureSvg: null,
  figureImageKey: 'mistakes/m-hint-ui-1/fig.png',
  figureMode: 'image',
  topicIds: [],
  favorite: false,
  mastered: false,
  corrections: [],
  similarItems: [],
  normalizedText: '',
  embedding: null,
  embeddingSpace: '',
  createdAt: '2026-04-01T08:00:00Z',
  updatedAt: '2026-04-01T08:00:00Z',
  source: null,
};

const FAKE_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA==';

function renderMistakesPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={['/mistakes']}>
      <AppProviders client={client}>
        <Routes>
          <Route path="/mistakes" element={<MistakesPage />} />
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
}

function makePasteEvent(files: File[]) {
  return {
    clipboardData: {
      items: files.map((file) => ({
        kind: 'file',
        type: file.type,
        getAsFile: () => file,
      })),
    },
  };
}

describe('PR #8 拆包 4：Radix 全屏多模态防泄题互动辅导弹窗', () => {
  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;
  let origImage: typeof Image;
  let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
  let origToDataURL: typeof HTMLCanvasElement.prototype.toDataURL;
  let imageLoadGate: (() => Promise<void>) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    imageLoadGate = null;
    mockApi.me.mockResolvedValue(sampleTeacher);
    mockApi.listTopics.mockResolvedValue([]);
    mockApi.listMistakes.mockResolvedValue([sampleMistake]);

    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:synthetic-draft');
    URL.revokeObjectURL = vi.fn();

    origImage = globalThis.Image;
    class MockImage {
      naturalWidth = 400;
      naturalHeight = 300;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        const trigger = () => this.onload?.();
        if (imageLoadGate) {
          void imageLoadGate().then(trigger);
        } else {
          queueMicrotask(trigger);
        }
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    origGetContext = HTMLCanvasElement.prototype.getContext;
    origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => FAKE_JPEG_DATA_URL);
  });

  afterEach(() => {
    if (origCreateObjectURL) URL.createObjectURL = origCreateObjectURL;
    if (origRevokeObjectURL) URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.Image = origImage;
    HTMLCanvasElement.prototype.getContext = origGetContext;
    HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    vi.restoreAllMocks();
  });

  it('Radix 全屏弹窗具备 role="dialog" 拦截全局快捷键、窄屏默认折叠原题区，并渲染带 KaTeX 公式的草稿识图辅导回复', async () => {
    const level1Reply: MistakeHintResult = {
      hint: '先观察 $x^2 - 4x$，回想配方公式 $(x - a)^2 = x^2 - 2ax + a^2$ 中的 $a$ 应该取多少？',
      level: 1,
      aiGenerated: true,
      stepStatus: 'guidance',
      nextPrompt: '写出你配出来的 $a$ 值与括号部分',
    };
    const attemptReply: MistakeHintResult = {
      hint: '太棒了！你在草稿图里已经得到 $(x - 2)^2$，接下来检查常数项 $5 - 4$ 还剩多少？',
      level: 1,
      aiGenerated: true,
      stepStatus: 'on_track',
      nextPrompt: '补全常数项并读出最小值',
    };
    mockApi.getMistakeHint
      .mockResolvedValueOnce(level1Reply)
      .mockResolvedValueOnce(attemptReply);

    renderMistakesPage();
    expect(await screen.findByRole('heading', { name: sampleMistake.title })).toBeInTheDocument();
    expect(hasBlockingShortcutOverlay()).toBe(false);

    // 点击「AI 讲评启发思路」打开 Radix 全屏弹窗
    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));

    const dialog = await screen.findByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` });
    expect(dialog).toBeInTheDocument();
    expect(hasBlockingShortcutOverlay()).toBe(true);

    // 窄屏下原题对照区默认折叠，可一键展开
    const toggleBtn = within(dialog).getByRole('button', { name: /展开原题对照/ });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    const stemPanel = dialog.querySelector('#hint-stem-reference-panel');
    expect(stemPanel).toHaveAttribute('data-mobile-expanded', 'false');
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(stemPanel).toHaveAttribute('data-mobile-expanded', 'true');

    // 等待第 1 级带 KaTeX 公式的导师提示渲染
    await waitFor(() => {
      expect(dialog.textContent).toContain('先观察');
      expect(dialog.querySelectorAll('.katex').length).toBeGreaterThan(0);
    });

    // 粘贴手写草稿图并输入推导文字，IME 组合输入期间按 Enter 绝不误发送
    const textarea = within(dialog).getByLabelText('输入这一步的推导思路');
    const file = new File(['fake-png'], 'draft-step1.png', { type: 'image/png' });
    fireEvent.paste(textarea, makePasteEvent([file]));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: '移除图片 draft-step1.png' })).toBeInTheDocument();
    });

    fireEvent.change(textarea, { target: { value: '我配方写成 (x-2)^2' } });
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(mockApi.getMistakeHint).toHaveBeenCalledTimes(1);

    // 正式点击「检查这一步」发送文字 + 草稿图
    fireEvent.click(within(dialog).getByRole('button', { name: /检查这一步/ }));

    await waitFor(() => {
      expect(mockApi.getMistakeHint).toHaveBeenCalledTimes(2);
    });
    const [, secondInput, secondOpts] = mockApi.getMistakeHint.mock.calls[1];
    expect(secondInput.studentAttempt).toBe('我配方写成 (x-2)^2');
    expect(secondInput.studentImages).toHaveLength(1);
    // 已包含在 history 窗口内的导师提示不再重复填入 previousHints，避免上下文双发膨胀
    expect(secondInput.history).toEqual([{ role: 'tutor', text: level1Reply.hint }]);
    expect(secondInput.previousHints).toEqual([]);
    expect(secondOpts?.signal).toBeInstanceOf(AbortSignal);

    await waitFor(() => {
      expect(dialog.textContent).toContain('你在草稿图里已经得到');
      expect(dialog.textContent).toContain('✓ 这一步对了');
    });
  });

  it('点击「停止生成」与关闭弹窗均主动中止在途 signal，且不弹错误 Toast', async () => {
    const capturedSignals: AbortSignal[] = [];
    mockApi.getMistakeHint.mockImplementation(
      (_id: string, _input?: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<MistakeHintResult>((_resolve, reject) => {
          if (options?.signal) {
            capturedSignals.push(options.signal);
            options.signal.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true },
            );
          }
        }),
    );

    renderMistakesPage();
    expect(await screen.findByRole('heading', { name: sampleMistake.title })).toBeInTheDocument();

    // 1. 打开弹窗发起第 1 级提示 -> 点击「停止生成」立即 abort 且不弹红字错误
    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));
    const dialog = await screen.findByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` });
    await waitFor(() => expect(capturedSignals).toHaveLength(1));
    expect(capturedSignals[0].aborted).toBe(false);

    const stopButtons = within(dialog).getAllByRole('button', { name: /停止生成/ });
    fireEvent.click(stopButtons[0]);

    expect(capturedSignals[0].aborted).toBe(true);
    await waitFor(() => {
      expect(within(dialog).queryByText('导师正在查看你的草稿与步骤…')).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/Aborted|失败/)).not.toBeInTheDocument();

    // 2. 再次请求提示 -> 点击关闭全屏弹窗，同样主动 abort 第 2 个在途请求且不弹错误
    fireEvent.click(within(dialog).getByRole('button', { name: /先给我第 1 级破题提示/ }));
    await waitFor(() => expect(capturedSignals).toHaveLength(2));
    expect(capturedSignals[1].aborted).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭全屏互动' }));
    expect(capturedSignals[1].aborted).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/Aborted|失败/)).not.toBeInTheDocument();
  });

  it('大图预览具规范 role="dialog"、可见关闭按钮，Esc 仅关闭预览不误关主窗，且关闭预览不抢回输入框焦点', async () => {
    mockApi.getMistakeHint.mockResolvedValue({
      hint: '先看看草稿里的配方步骤。',
      level: 1,
      aiGenerated: true,
      stepStatus: 'guidance',
      nextPrompt: '',
    });

    renderMistakesPage();
    expect(await screen.findByRole('heading', { name: sampleMistake.title })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));
    const dialog = await screen.findByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` });

    const textarea = within(dialog).getByLabelText('输入这一步的推导思路');
    const file = new File(['img-bytes'], 'handwriting.jpg', { type: 'image/jpeg' });
    fireEvent.paste(textarea, makePasteEvent([file]));

    const thumbBtn = await within(dialog).findByRole('button', { name: '放大查看待发送草稿图 handwriting.jpg' });
    thumbBtn.focus();
    fireEvent.click(thumbBtn);

    const previewDialog = await screen.findByRole('dialog', { name: '草稿图片放大预览' });
    expect(previewDialog).toBeInTheDocument();
    expect(within(previewDialog).getByRole('button', { name: '关闭大图预览' })).toBeInTheDocument();

    // 按 Esc 仅关闭大图预览，主辅导弹窗仍保持打开，且焦点不被抢回 textarea
    fireEvent.keyDown(previewDialog, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '草稿图片放大预览' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` })).toBeInTheDocument();
    expect(document.activeElement).toBe(thumbBtn);
    expect(document.activeElement).not.toBe(textarea);
  });

  it('连续快速粘贴多张草稿图使用函数式 setState 严格控上限为 3 张，无闭包竞态', async () => {
    mockApi.getMistakeHint.mockResolvedValue({
      hint: '请上传或写下你的第一步。',
      level: 1,
      aiGenerated: true,
      stepStatus: 'guidance',
      nextPrompt: '',
    });

    let releaseImages!: () => void;
    const gate = new Promise<void>((r) => {
      releaseImages = r;
    });
    imageLoadGate = () => gate;

    renderMistakesPage();
    expect(await screen.findByRole('heading', { name: sampleMistake.title })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));
    const dialog = await screen.findByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` });
    const textarea = within(dialog).getByLabelText('输入这一步的推导思路');

    // 在第一批图片尚未完成异步转码前，连续触发两次各 2 张的粘贴（共 4 张）
    fireEvent.paste(
      textarea,
      makePasteEvent([
        new File(['a'], 'p1.png', { type: 'image/png' }),
        new File(['b'], 'p2.png', { type: 'image/png' }),
      ]),
    );
    fireEvent.paste(
      textarea,
      makePasteEvent([
        new File(['c'], 'p3.png', { type: 'image/png' }),
        new File(['d'], 'p4.png', { type: 'image/png' }),
      ]),
    );

    await act(async () => {
      releaseImages();
      await new Promise((r) => setTimeout(r, 20));
    });

    await waitFor(() => {
      const removeBtns = within(dialog).getAllByRole('button', { name: /^移除图片 / });
      expect(removeBtns).toHaveLength(3);
    });
  });

  it('会话切换触发 StaleSessionError 静默吞掉不弹红字 Toast，且关闭重开弹窗可靠复位 revealAnalysis', async () => {
    mockApi.getMistakeHint
      .mockRejectedValueOnce(new StaleSessionError())
      .mockResolvedValueOnce({
        hint: '重新打开后的第 1 级提示。',
        level: 1,
        aiGenerated: true,
        stepStatus: 'guidance',
        nextPrompt: '',
      });

    renderMistakesPage();
    expect(await screen.findByRole('heading', { name: sampleMistake.title })).toBeInTheDocument();

    // 1. 打开弹窗遭遇 StaleSessionError：绝不弹误导性红字 Toast
    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));
    const dialog = await screen.findByRole('dialog', { name: `${sampleMistake.title} · AI 讲评启发` });
    await waitFor(() => expect(mockApi.getMistakeHint).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/登录会话已变更/)).not.toBeInTheDocument();

    // 2. 展开防泄题原解析 -> 关闭弹窗 -> 重开弹窗，原解析必须可靠复位回折叠状态
    const analysisToggle = within(dialog).getByRole('button', { name: /原解析与评语/ });
    expect(analysisToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByText(/机密原解析/)).not.toBeInTheDocument();

    fireEvent.click(analysisToggle);
    expect(analysisToggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByText(/机密原解析/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭全屏互动' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /AI 讲评启发思路/ }));
    const reopenedDialog = await screen.findByRole('dialog', {
      name: `${sampleMistake.title} · AI 讲评启发`,
    });
    const reopenedToggle = within(reopenedDialog).getByRole('button', { name: /原解析与评语/ });
    expect(reopenedToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(reopenedDialog).queryByText(/机密原解析/)).not.toBeInTheDocument();
  });
});
