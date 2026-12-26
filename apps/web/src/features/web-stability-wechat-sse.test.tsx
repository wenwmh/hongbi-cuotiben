
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { QuestionFigure } from '@/components/QuestionFigure';
import { getStudentAssignmentStateMeta } from '@/features/student/studentUi';
import { AppProviders, createAppQueryClient } from '@/app/providers';
import {
  api,
  DOWNLOAD_REVOKE_DELAY_MS,
  downloadEndpoint,
  isWeChatBrowser,
  parseContentDispositionFilename,
  setUnauthorizedHandler,
  WECHAT_DOWNLOAD_GUIDE,
} from '@/lib/api';
import {
  compressImageForSort,
  prepareUploadPayloads,
  resolveAllowedMime,
  resolveAllowedMimeAsync,
  sanitizeUploadFilename,
} from '@/lib/files';
import {
  getPaperStatusMeta,
  getQuestionKindLabel,
  getResultStatusMeta,
  getSubmissionStatusMeta,
  getVerdictMeta,
} from '@/lib/format';

describe('PR-4 #1: AppErrorBoundary 与 状态字典安全 fallback', () => {
  it('捕获渲染异常并展示中文兜底卡片、支持复制错误摘要与重载/回首页回调', async () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    function Boom(): never {
      throw new Error('测试组件渲染崩溃');
    }

    const onReload = vi.fn();
    const onGoHome = vi.fn();

    try {
      render(
        <AppErrorBoundary onReload={onReload} onGoHome={onGoHome}>
          <Boom />
        </AppErrorBoundary>,
      );

      expect(screen.getByRole('heading', { name: '页面遇到意外错误' })).toBeInTheDocument();
      expect(screen.getByText('测试组件渲染崩溃')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
      expect(onReload).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '返回首页' }));
      expect(onGoHome).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '复制错误摘要' }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      expect(writeText.mock.calls[0][0]).toContain('测试组件渲染崩溃');
      expect(await screen.findByText('已复制错误摘要')).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
      consoleErr.mockRestore();
    }
  });

  it('状态字典查找对未知枚举值安全回退不崩溃', () => {
    expect(getVerdictMeta('future_verdict').label).toBe('存疑');
    expect(getPaperStatusMeta('future_status').tone).toBe('neutral');
    expect(getSubmissionStatusMeta('future_sub').label).toBe('future_sub');
    expect(getResultStatusMeta('future_res').tone).toBe('review');
    expect(getQuestionKindLabel('future_kind')).toBe('综合题');
    expect(getStudentAssignmentStateMeta('future_state').label).toBe('future_state');
  });
});

describe('PR-4 #2: [me] 401 刷新清理滞留账号与 fetchSubmissionPdfBlob 401 钩子', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setUnauthorizedHandler(null);
  });

  it('已有会话时 [me] 刷新返回 401：立刻重置会话、清理业务缓存并弹「登录已失效」提示', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: '登录已过期' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const qc = createAppQueryClient();
    qc.setQueryData(['me'], {
      id: 'u-old',
      username: 'teacher_old',
      role: 'teacher',
      createdAt: '2026-01-01T00:00:00Z',
      prefs: {},
    });
    qc.setQueryData(['batches'], [{ id: 'b-old', title: '旧账号批次' }]);

    render(
      <AppProviders client={qc}>
        <div>ready</div>
      </AppProviders>,
    );

    await act(async () => {
      try {
        await qc.fetchQuery({ queryKey: ['me'], queryFn: api.me, retry: false, staleTime: 0 });
      } catch {
        // expected 401
      }
    });

    await waitFor(() => {
      expect(qc.getQueryData(['me'])).toBeNull();
      expect(qc.getQueryData(['batches'])).toBeUndefined();
    });
    expect(await screen.findByText('登录已失效，请重新登录')).toBeInTheDocument();
  });

  it('冷启动无会话时 [me] 返回 401：静默处理，不弹失效提示', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: '未登录' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const qc = createAppQueryClient();
    render(
      <AppProviders client={qc}>
        <div>cold</div>
      </AppProviders>,
    );

    await act(async () => {
      try {
        await qc.fetchQuery({ queryKey: ['me'], queryFn: api.me, retry: false, staleTime: 0 });
      } catch {
        // expected 401
      }
    });

    expect(screen.queryByText('登录已失效，请重新登录')).toBeNull();
  });

  it('fetchSubmissionPdfBlob 收到 401 时触发 unauthorizedHandler', async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 401 })) as typeof fetch;
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    await expect(api.fetchSubmissionPdfBlob('sub-401')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('PR-4 #3: 微信内置浏览器下载引导、RFC 5987 中文文件名与 60s revokeObjectURL', () => {
  const originalFetch = globalThis.fetch;
  const originalUa = navigator.userAgent;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
    vi.useRealTimers();
  });

  it('parseContentDispositionFilename 优先 RFC 5987 中文名，并对通用英文占位名优雅回退中文 fallback', () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="export.pdf"; filename*=UTF-8''%E6%9C%9F%E4%B8%AD%E6%B5%8B%E9%AA%8C-%E6%89%B9%E6%B3%A8%E5%8D%B7.pdf`,
        'fallback.pdf',
      ),
    ).toBe('期中测验-批注卷.pdf');

    expect(
      parseContentDispositionFilename('attachment; filename="export.pdf"', '高一数学-红笔批注卷.pdf'),
    ).toBe('高一数学-红笔批注卷.pdf');

    expect(
      parseContentDispositionFilename('attachment; filename="custom-report.csv"', 'fallback.csv'),
    ).toBe('custom-report.csv');

    expect(parseContentDispositionFilename('', '默认中文名.tex')).toBe('默认中文名.tex');
  });

  it('微信内置浏览器阻止直接下载并给出打开默认浏览器引导', async () => {
    expect(isWeChatBrowser('Mozilla/5.0 MicroMessenger/8.0.48')).toBe(true);
    expect(isWeChatBrowser('Mozilla/5.0 Chrome/126.0')).toBe(false);

    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.48',
    });
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(downloadEndpoint('/submissions/s1/export.pdf', '红笔批注卷.pdf')).rejects.toThrow(
      WECHAT_DOWNLOAD_GUIDE,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('非微信环境下载将 URL.revokeObjectURL 延时保持为 60s 兼容 iOS Safari', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
    });

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createMock = vi.fn(() => 'blob:test-pdf');
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => {
      return new Response(new Blob(['%PDF-1.4'], { type: 'application/pdf' }), {
        status: 200,
        headers: {
          'content-disposition': `attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95%E5%8D%B7.pdf`,
        },
      });
    }) as typeof fetch;

    try {
      await downloadEndpoint('/submissions/s1/export.pdf', '默认.pdf');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1500);
      expect(revokeMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(DOWNLOAD_REVOKE_DELAY_MS - 1500);
      expect(revokeMock).toHaveBeenCalledWith('blob:test-pdf');
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('PR-4 #5: 全链路图片压缩、空 MIME/魔数识别、文件名截断与 HEIC 缩略图回退', () => {
  it('MIME 归一化、文件头魔数兜底识别与超长/空文件名安全截断', async () => {
    expect(resolveAllowedMime({ name: 'a', type: 'image/jpg' })).toBe('image/jpeg');
    expect(resolveAllowedMime({ name: 'a', type: 'image/pjpeg' })).toBe('image/jpeg');
    expect(resolveAllowedMime({ name: 'a', type: 'image/jfif' })).toBe('image/jpeg');
    expect(resolveAllowedMime({ name: 'a', type: 'image/x-png' })).toBe('image/png');
    expect(resolveAllowedMime({ name: 'a', type: 'application/x-pdf' })).toBe('application/pdf');
    expect(resolveAllowedMime({ name: 'a', type: 'image/heif-sequence' })).toBe('image/heic');

    // 无扩展名且空 MIME 的 JPEG 走前 1024 字节魔数识别
    const noExtJpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])], 'wechat_img', {
      type: '',
    });
    expect(await resolveAllowedMimeAsync(noExtJpeg)).toBe('image/jpeg');

    // 无扩展名且空 MIME 的 PDF
    const noExtPdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])], 'doc', {
      type: 'application/octet-stream',
    });
    expect(await resolveAllowedMimeAsync(noExtPdf)).toBe('application/pdf');

    // 显式 text/html 即使含 JPEG 字节仍被拒绝
    const spoofed = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'fake.jpg', {
      type: 'text/html',
    });
    expect(await resolveAllowedMimeAsync(spoofed)).toBeNull();

    // 空文件名与 >200 字符文件名截断并保留后缀
    expect(sanitizeUploadFilename('', 'image/jpeg', 2)).toBe('file_2.jpg');
    const longName = `${'a'.repeat(230)}.jpeg`;
    const truncated = sanitizeUploadFilename(longName, 'image/jpeg');
    expect(truncated.length).toBeLessThanOrEqual(200);
    expect(truncated.endsWith('.jpeg')).toBe(true);
  });

  it('prepareUploadPayloads 压缩 >1.5MB 大图并释放 Canvas 内存，防护空画布 data:,', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origImage = globalThis.Image;
    const origCreateElement = document.createElement.bind(document);

    URL.createObjectURL = vi.fn(() => 'blob:big-upload');
    URL.revokeObjectURL = vi.fn();

    class MockImage {
      naturalWidth = 4000;
      naturalHeight = 3000;
      width = 4000;
      height = 3000;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    const canvases: Array<{ width: number; height: number; drawnW: number; drawnH: number }> = [];
    let forceEmptyCanvas = false;

    const createElSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') {
        const state = { width: 0, height: 0, drawnW: 0, drawnH: 0 };
        canvases.push(state);
        return {
          get width() {
            return state.width;
          },
          set width(v: number) {
            state.width = v;
          },
          get height() {
            return state.height;
          },
          set height(v: number) {
            state.height = v;
          },
          getContext: () => ({
            fillStyle: '',
            fillRect: vi.fn(),
            drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
              state.drawnW = w;
              state.drawnH = h;
            },
          }),
          toDataURL: () =>
            forceEmptyCanvas ? 'data:,' : 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    try {
      const bigImg = new File([new Uint8Array(2 * 1024 * 1024)], 'page1.png', { type: 'image/png' });
      const progressCalls: Array<[number, number]> = [];
      const payloads = await prepareUploadPayloads([bigImg], {
        onProgress: (done, total) => progressCalls.push([done, total]),
      });

      expect(payloads).toHaveLength(1);
      expect(payloads[0].mime).toBe('image/jpeg');
      expect(payloads[0].data).toBe('/9j/4AAQSkZJRg==');
      expect(canvases[0].drawnW).toBe(2400);
      expect(canvases[0].drawnH).toBe(1800);
      // 用完必须显式释放 Canvas 内存
      expect(canvases[0].width).toBe(0);
      expect(canvases[0].height).toBe(0);
      expect(progressCalls).toEqual([[1, 1]]);

      // 当 iOS Safari 返回 'data:,' 时不穿透，回退原图（不产出空 base64）
      forceEmptyCanvas = true;
      const smallHiRes = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], 'tiny.jpg', {
        type: 'image/jpeg',
      });
      const fallbackRes = await prepareUploadPayloads([smallHiRes]);
      expect(fallbackRes[0].data.length).toBeGreaterThan(4);
      expect(fallbackRes[0].data).not.toBe('');
    } finally {
      createElSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.Image = origImage;
    }
  });

  it('compressImageForSort 解码失败且原图 > 2.2 MB 时返回 null 避免撞 3M 上限', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origImage = globalThis.Image;
    URL.createObjectURL = vi.fn(() => 'blob:bad');
    URL.revokeObjectURL = vi.fn();

    class BadImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    globalThis.Image = BadImage as unknown as typeof Image;

    try {
      const huge = new File([new Uint8Array(3 * 1024 * 1024)], 'huge.jpg', { type: 'image/jpeg' });
      expect(await compressImageForSort(huge)).toBeNull();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.Image = origImage;
    }
  });
});

describe('PR-4 #6: QuestionFigure 失败占位重试与 QuickCommentChips 账号隔离', () => {
  it('QuestionFigure 仅有原图且加载失败时展示中文错误占位与重新加载按钮，不再静默消失', () => {
    render(<QuestionFigure imageUrl="/api/papers/p1/questions/q1/figure" caption="图 1" />);

    const img = screen.getByAltText('图 1') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/papers/p1/questions/q1/figure');

    fireEvent.error(img);
    expect(screen.getByText('原题配图加载失败')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: '重新加载' });
    fireEvent.click(retryBtn);

    const retriedImg = screen.getByAltText('图 1') as HTMLImageElement;
    expect(retriedImg.getAttribute('src')).toBe('/api/papers/p1/questions/q1/figure?_retry=1');
  });
});
