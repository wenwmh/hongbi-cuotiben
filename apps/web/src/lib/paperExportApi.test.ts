import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  paperExportApi,
  setPaperExportUnauthorizedHandler,
} from './paperExportApi';
import { bumpSessionEpoch, StaleSessionError } from './sessionChanges';

describe('paperExportApi 会话隔离、取消安全与 401 回调守卫 (Frontend P1-3)', () => {
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.restoreAllMocks();
    setPaperExportUnauthorizedHandler(null);
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    setPaperExportUnauthorizedHandler(null);
  });

  it('downloadPaperExport 在 blob 读取阶段切号/退登（bumpSessionEpoch）抛出 StaleSessionError 且绝不落盘', async () => {
    let resolveBlob!: (b: Blob) => void;
    const blobPromise = new Promise<Blob>((r) => {
      resolveBlob = r;
    });
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-disposition': 'attachment; filename="paper.zip"' }),
      blob: () => blobPromise,
    } as unknown as Response);

    const pending = paperExportApi.downloadPaperExport('p-1', 'tex_zip', '期中卷');
    await Promise.resolve();
    // 模拟在响应体传输期间发生切号/退登
    bumpSessionEpoch();
    resolveBlob(new Blob(['zip-bytes']));

    await expect(pending).rejects.toBeInstanceOf(StaleSessionError);
    expect(anchorClickSpy).not.toHaveBeenCalled();
  });

  it('downloadWorksheetExport 在 blob 读取期间被 callerSignal 中止时抛出 AbortError 且绝不落盘', async () => {
    let resolveBlob!: (b: Blob) => void;
    const blobPromise = new Promise<Blob>((r) => {
      resolveBlob = r;
    });
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const controller = new AbortController();

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-disposition': 'attachment; filename="ws.zip"' }),
      blob: () => blobPromise,
    } as unknown as Response);

    const pending = paperExportApi.downloadWorksheetExport(
      {
        title: '错题卷',
        format: 'tex_zip',
        includeAnswers: false,
        mistakeIds: ['m-1'],
      },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort();
    resolveBlob(new Blob(['zip-bytes']));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(anchorClickSpy).not.toHaveBeenCalled();
  });

  it('HTTP 401 时触发统一未授权处理器并抛出 ApiError(401)', async () => {
    const onUnauth = vi.fn();
    setPaperExportUnauthorizedHandler(onUnauth);

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      headers: new Headers(),
      json: async () => ({ error: '请重新登录' }),
    } as unknown as Response);

    await expect(
      paperExportApi.downloadPaperExport('p-1', 'json', '期中卷'),
    ).rejects.toMatchObject({ status: 401, message: '请重新登录' });
    expect(onUnauth).toHaveBeenCalledTimes(1);
  });

  it('blob() 阶段网络中断统一转换为中文 ApiError 而非泄漏底层异常', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      blob: () => Promise.reject(new TypeError('network stream closed')),
    } as unknown as Response);

    await expect(
      paperExportApi.downloadWorksheetExport({
        title: '错题卷',
        format: 'md_zip',
        includeAnswers: true,
        mistakeIds: ['m-1'],
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApiError && err.message.includes('导出失败'));
  });
});
