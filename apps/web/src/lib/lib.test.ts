import { createElement } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  computeNaturalFileOrder,
  computeSafePhotoTargetSize,
  matchStudentFromFilename,
  mergeReorderedItems,
  prepareSingleQuestionPhoto,
  validateUploadFile,
  validateFileGroup,
  resolveAllowedMime,
  IOS_SAFARI_CANVAS_MAX_PIXELS,
  MAX_PDF_SINGLE_FILE_BYTES,
  MAX_SINGLE_FILE_BYTES,
  MAX_SUBMISSION_BYTES,
} from './files';
import { api, ApiError, safeRedirectTarget, setUnauthorizedHandler } from './api';
import { assignmentsApi } from './assignmentsApi';
import { mistakesApi } from './mistakesApi';
import { studentApi } from './studentApi';
import { AGENT_FINAL_DIRECTIVES, splitComposedPrompt } from './prompts';
import { useBatchEvents } from './sse';
import { sanitizeSvgClient } from '@/components/SvgFigure';

describe('files 上传校验与完整边界学生匹配', () => {
  it('拒绝显式不支持 MIME，即使后缀为 .jpg；仅空 MIME 或 octet-stream 按后缀回退', () => {
    expect(resolveAllowedMime({ name: 'evil.jpg', type: 'text/html' })).toBeNull();
    expect(resolveAllowedMime({ name: 'photo.jpg', type: '' })).toBe('image/jpeg');
    expect(resolveAllowedMime({ name: 'scan.pdf', type: 'application/octet-stream' })).toBe('application/pdf');
    expect(validateUploadFile(new File(['<html></html>'], 'a.png', { type: 'text/html' })).ok).toBe(false);
    // 图片仍维持 20 MiB 上限
    const overImg = validateUploadFile(
      new File([new Uint8Array(MAX_SINGLE_FILE_BYTES + 1)], 'big.jpg', { type: 'image/jpeg' }),
    );
    expect(overImg.ok).toBe(false);
    if (!overImg.ok) expect(overImg.error).toContain('20 MB');

    // PDF 放开至 50 MiB，50 MiB + 1 B 拒绝并动态提示 50 MB
    expect(
      validateUploadFile(new File([new Uint8Array(MAX_SINGLE_FILE_BYTES + 1)], 'ok-21m.pdf', { type: 'application/pdf' }))
        .ok,
    ).toBe(true);
    expect(
      validateUploadFile(new File([new Uint8Array(MAX_PDF_SINGLE_FILE_BYTES)], 'exact-50m.pdf', { type: 'application/pdf' }))
        .ok,
    ).toBe(true);
    const overPdf = validateUploadFile(
      new File([new Uint8Array(MAX_PDF_SINGLE_FILE_BYTES + 1)], 'big.pdf', { type: 'application/pdf' }),
    );
    expect(overPdf.ok).toBe(false);
    if (!overPdf.ok) expect(overPdf.error).toContain('50 MB');
  });

  it('预检单卷最多 40 文件与 64 MiB 累计字节（动态显示上限）', () => {
    const fortyOne = Array.from({ length: 41 }, (_, i) => new File(['a'], `${i}.jpg`, { type: 'image/jpeg' }));
    expect(validateFileGroup(fortyOne).ok).toBe(false);

    // 50 MiB PDF + 14 MiB PDF = 恰好 64 MiB 通过
    const pdf50 = new File([new Uint8Array(MAX_PDF_SINGLE_FILE_BYTES)], 'paper.pdf', { type: 'application/pdf' });
    const pdf14 = new File([new Uint8Array(14 * 1024 * 1024)], 'answer.pdf', { type: 'application/pdf' });
    expect(validateFileGroup([pdf50, pdf14]).ok).toBe(true);

    // 50 MiB + (14 MiB + 1 B) = 64 MiB + 1 B 拒绝并动态提示 64 MB
    const pdf14Plus = new File([new Uint8Array(14 * 1024 * 1024 + 1)], 'answer-over.pdf', {
      type: 'application/pdf',
    });
    const overTotal = validateFileGroup([pdf50, pdf14Plus]);
    expect(overTotal.ok).toBe(false);
    if (!overTotal.ok) expect(overTotal.error).toContain('64 MB');
  });

  it('保留 _/./- 字符边界匹配：期中_zhang_san.pdf 命中 zhang_san 而非短账号 zhang；多候选返回 ambiguous', () => {
    const roster = [
      { id: '1', username: 'zhang' },
      { id: '2', username: 'zhang_san' },
      { id: '3', username: 'li.ming' },
      { id: '4', username: 'wang' },
    ];

    expect(matchStudentFromFilename('zhang_san.pdf', roster)).toEqual({ kind: 'unique', student: roster[1] });
    expect(matchStudentFromFilename('期中_zhang_san.pdf', roster)).toEqual({ kind: 'unique', student: roster[1] });
    expect(matchStudentFromFilename('01-li.ming-数学.jpg', roster)).toEqual({ kind: 'unique', student: roster[2] });

    const amb = matchStudentFromFilename('zhang_and_wang.pdf', roster);
    expect(amb.kind).toBe('ambiguous');
    if (amb.kind === 'ambiguous') {
      expect(amb.candidates.map((c) => c.id)).toEqual(['1', '4']);
    }
  });
});

describe('safeRedirectTarget 与 SVG 前端二次安全清洗', () => {
  it('拦截跨源、反斜杠、控制字符、点段归一化双斜杠与大小写 /login', () => {
    expect(safeRedirectTarget('/batches/b1?tab=stats')).toBe('/batches/b1?tab=stats');
    expect(safeRedirectTarget('//evil.com')).toBe('/batches');
    expect(safeRedirectTarget('/\\evil.com')).toBe('/batches');
    expect(safeRedirectTarget('/../..//evil.com')).toBe('/batches');
    expect(safeRedirectTarget('/LOGIN/')).toBe('/batches');
    expect(safeRedirectTarget('/login?next=/papers')).toBe('/batches');
  });

  it('使用 XML DOMParser 白名单重建 SVG，拒绝非 SVG 根节点、script、foreignObject、on* 事件与外链', () => {
    const dirty =
      '<svg viewBox="0 0 100 100" onload="alert(1)"><script>alert(2)</script><foreignObject><div>xss</div></foreignObject><image href="https://evil.test/x.png"/><line x1="0" y1="0" x2="100" y2="100" stroke="#000"/></svg>';
    const clean = sanitizeSvgClient(dirty);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('foreignObject');
    expect(clean).not.toContain('onload');
    expect(clean).not.toContain('https://evil.test');
    expect(clean).toContain('<line');

    // 拒绝非单一 <svg> 根节点注入
    expect(sanitizeSvgClient('<img src=x onerror=alert(1)><svg></svg>')).toBe('');
    expect(sanitizeSvgClient('<div><svg></svg></div>')).toBe('');
  });
});

describe('useBatchEvents SSE 重连、10s 阈值与卸载清理', () => {
  const originalES = globalThis.EventSource;
  let instances: MockEventSource[] = [];

  class MockEventSource {
    url: string;
    closed = false;
    listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    addEventListener(type: string, cb: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      for (const cb of this.listeners.get(type) ?? []) {
        cb({ data: JSON.stringify(data) } as MessageEvent);
      }
    }
    close() {
      this.closed = true;
    }
  }

  beforeEach(() => {
    instances = [];
    vi.useFakeTimers();
    (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { EventSource: unknown }).EventSource = originalES;
  });

  it('首次快照在批次摘要为 done 但详情仍为 grading 时失效对应答卷详情；断线超过 10s 才提示 reconnecting', () => {
    const qc = new QueryClient();
    const subDone = {
      id: 's1',
      batchId: 'b1',
      status: 'done',
      updatedAt: '2026-04-01T00:01:00Z',
    };
    qc.setQueryData(['batch', 'b1'], { id: 'b1', submissions: [subDone] });
    qc.setQueryData(['submission', 's1'], { ...subDone, status: 'grading', results: [] });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    let state = 'idle';

    function Harness() {
      state = useBatchEvents('b1').connection;
      return null;
    }

    const { unmount } = render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toBe('/api/batches/b1/events');

    act(() => {
      instances[0].emit('snapshot', [subDone]);
    });
    expect(state).toBe('connected');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['submission', 's1'] });

    // 非终态 progress 到达时，若对应详情有在途请求，必须先 cancelQueries 再刷新
    const cancelSpy = vi.spyOn(qc, 'cancelQueries').mockResolvedValue();
    const fetchingSpy = vi.spyOn(qc, 'isFetching').mockReturnValue(1);
    act(() => {
      instances[0].emit('progress', {
        type: 'submission',
        batchId: 'b1',
        submissionId: 's2',
        status: 'grading',
        progressText: '正在批改',
      });
    });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: ['submission', 's2'] });
    fetchingSpy.mockRestore();
    cancelSpy.mockRestore();

    act(() => {
      instances[0].onerror?.();
      vi.advanceTimersByTime(3000);
    });
    expect(state).toBe('connected');

    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(state).toBe('reconnecting');

    const countBeforeUnmount = instances.length;
    unmount();
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(instances).toHaveLength(countBeforeUnmount);
  });

  it('computeNaturalFileOrder 优先按显式中文/英文页码及自然数字序整理多页试卷', () => {
    const files = [
      { name: '试卷_第3页.jpg' },
      { name: '试卷_第10页.jpg' },
      { name: '试卷_第1页.jpg' },
      { name: '试卷_第2页.jpg' },
    ];
    expect(computeNaturalFileOrder(files)).toEqual([2, 3, 0, 1]);

    const imgs = [{ name: 'IMG_10.jpg' }, { name: 'IMG_2.jpg' }, { name: 'IMG_1.jpg' }];
    expect(computeNaturalFileOrder(imgs)).toEqual([2, 1, 0]);

    // P1 #8: 异步排序期间追加的新页和已删页都能安全合并，不丢页不复活
    const f1 = { id: '1' },
      f2 = { id: '2' },
      f3 = { id: '3' },
      f4New = { id: '4' };
    expect(mergeReorderedItems([f1, f3, f4New], [f3, f2, f1], (x) => x.id)).toEqual([f3, f1, f4New]);
  });

  it('api.regradeResult 无参时不发 JSON body，带补充口径或模板时发送 JSON body；splitComposedPrompt 拆分契约与正文', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'r1', status: 'regrading' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      }),
    );
    try {
      await api.regradeResult('r1');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init1] = fetchSpy.mock.calls[0];
      expect(init1?.body).toBeUndefined();

      await api.regradeResult('r1', { instructions: '核查符号', promptTemplateId: 'tpl-1' });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [, init2] = fetchSpy.mock.calls[1];
      expect(init2?.body).toBe(JSON.stringify({ instructions: '核查符号', promptTemplateId: 'tpl-1' }));
    } finally {
      fetchSpy.mockRestore();
    }

    const parts = splitComposedPrompt(
      '【系统安全与输出契约】\n红线内容\n\n【评分口径模板】\n我的口径\n\n【本次补充要求】\n额外说明',
    );
    expect(parts).toEqual({
      contract: '【系统安全与输出契约】\n红线内容',
      templateHeading: '【评分口径模板】',
      templateBody: '我的口径',
      extra: '【本次补充要求】\n额外说明',
      finalDirectives: null,
    });

    // 带统一尾部系统强约束指令 AGENT_FINAL_DIRECTIVES 时，清晰分离顶部契约、中间模板正文与底部强约束指令
    const withFooter = splitComposedPrompt(
      `【系统安全与输出契约】\n红线内容\n\n【评分口径模板】\n严审推导步骤。\n${AGENT_FINAL_DIRECTIVES}`,
    );
    expect(withFooter).toEqual({
      contract: '【系统安全与输出契约】\n红线内容',
      templateHeading: '【评分口径模板】',
      templateBody: '严审推导步骤。',
      extra: null,
      finalDirectives: AGENT_FINAL_DIRECTIVES,
    });

    const withExtraAndFooter = splitComposedPrompt(
      `【系统安全与输出契约】\n红线内容\n\n【提取口径模板】\n逐字转录原卷。\n\n【本次补充要求】\n保留几何图\n${AGENT_FINAL_DIRECTIVES}`,
    );
    expect(withExtraAndFooter).toEqual({
      contract: '【系统安全与输出契约】\n红线内容',
      templateHeading: '【提取口径模板】',
      templateBody: '逐字转录原卷。',
      extra: '【本次补充要求】\n保留几何图',
      finalDirectives: AGENT_FINAL_DIRECTIVES,
    });
  });
});

describe('prepareSingleQuestionPhoto 手机大照片自动压缩与安全回退', () => {
  it('computeSafePhotoTargetSize 按 2400px 上限缩放，并严守 iOS Safari 16MP Canvas 像素上限', () => {
    expect(computeSafePhotoTargetSize(4000, 3000)).toEqual({ width: 2400, height: 1800, resized: true });
    expect(computeSafePhotoTargetSize(1200, 900)).toEqual({ width: 1200, height: 900, resized: false });
    const capped = computeSafePhotoTargetSize(6000, 6000, 5000);
    expect(capped.width * capped.height).toBeLessThanOrEqual(IOS_SAFARI_CANVAS_MAX_PIXELS);
    expect(capped.resized).toBe(true);
  });

  it('超过 4 MB / 2400px 的 10 MB 手机原图通过 Canvas 缩放到 <= 2400px JPEG(0.88) 并顺利输出', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origImage = globalThis.Image;
    const origCreateElement = document.createElement.bind(document);

    const canvasDims: Array<{ w: number; h: number; quality: number }> = [];
    const createUrlMock = vi.fn(() => 'blob:mock-photo');
    const revokeUrlMock = vi.fn();
    URL.createObjectURL = createUrlMock;
    URL.revokeObjectURL = revokeUrlMock;

    class MockImage {
      naturalWidth = 4032;
      naturalHeight = 3024;
      width = 4032;
      height = 3024;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    const createElSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') {
        const fakeCanvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: '',
            fillRect: vi.fn(),
            drawImage: vi.fn(),
          }),
          toDataURL: (_mime: string, q: number) => {
            canvasDims.push({ w: fakeCanvas.width, h: fakeCanvas.height, quality: q });
            return 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
          },
        };
        return fakeCanvas as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    try {
      const bigPhonePhoto = new File([new Uint8Array(10 * 1024 * 1024)], 'IMG_10MB.jpg', {
        type: 'image/jpeg',
      });
      const prepared = await prepareSingleQuestionPhoto(bigPhonePhoto);
      expect(prepared).toEqual({ mime: 'image/jpeg', data: '/9j/4AAQSkZJRg==' });
      expect(canvasDims).toEqual([{ w: 2400, h: 1800, quality: 0.88 }]);
      expect(revokeUrlMock).toHaveBeenCalledWith('blob:mock-photo');
    } finally {
      createElSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.Image = origImage;
    }
  });

  it('Canvas 失败时回退原图并执行最终 <= 6 MB 校验（放行小图、拒绝超限原图）', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origImage = globalThis.Image;
    URL.createObjectURL = vi.fn(() => 'blob:fail');
    URL.revokeObjectURL = vi.fn();

    class FailingImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    globalThis.Image = FailingImage as unknown as typeof Image;

    try {
      const small = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], 'small.jpg', {
        type: 'image/jpeg',
      });
      const ok = await prepareSingleQuestionPhoto(small);
      expect(ok.mime).toBe('image/jpeg');
      expect(ok.data.length).toBeGreaterThan(4);

      const oversized = new File([new Uint8Array(7 * 1024 * 1024)], 'too_big.jpg', {
        type: 'image/jpeg',
      });
      await expect(prepareSingleQuestionPhoto(oversized)).rejects.toThrow('超过 6 MB');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.Image = origImage;
    }
  });
});

describe('回归 R1-P1-2 & R1-P2-3：子客户端 401 统一触发登出清态且透传 ApiError.payload', () => {
  it('studentApi / mistakesApi / assignmentsApi 收到 401 时触发 unauthorizedHandler 且保留错误 payload', async () => {
    const unauthSpy = vi.fn();
    setUnauthorizedHandler(unauthSpy);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ error: '登录已过期', code: 'SESSION_EXPIRED' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );

    try {
      await expect(studentApi.getMyMistakeHint('m-1', { step: 1 })).rejects.toMatchObject({
        status: 401,
        data: { error: '登录已过期', code: 'SESSION_EXPIRED' },
      });
      await expect(
        mistakesApi.searchStudentMistakesByImage({ imageData: 'AA==', imageMime: 'image/jpeg' }),
      ).rejects.toBeInstanceOf(ApiError);
      await expect(assignmentsApi.listAssignments()).rejects.toMatchObject({
        status: 401,
        data: { error: '登录已过期', code: 'SESSION_EXPIRED' },
      });
      expect(unauthSpy).toHaveBeenCalledTimes(3);

      // 激活学生接口属于公开鉴权尝试，401 不应误触发全局登出通知
      await expect(
        studentApi.activateStudent({
          username: 'stu_1',
          activationCode: 'BAD',
          password: 'Password123',
        }),
      ).rejects.toBeInstanceOf(ApiError);
      expect(unauthSpy).toHaveBeenCalledTimes(3);
    } finally {
      setUnauthorizedHandler(null);
      fetchSpy.mockRestore();
    }
  });
});
