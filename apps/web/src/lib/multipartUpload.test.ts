import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PDF_SINGLE_FILE_BYTES,
  MAX_SINGLE_FILE_BYTES,
  MAX_SUBMISSION_BYTES,
  validateIncomingFiles,
} from './files';
import {
  buildMultipartFormData,
  prepareMultipartFiles,
  resolveUploadErrorMessage,
  uploadMultipartJson,
} from './multipartUpload';
import { ApiError, setUnauthorizedHandler } from './api';
import { bumpSessionEpoch, StaleSessionError } from './sessionChanges';

function makeSyntheticFile(size: number, name: string, type: string): File {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size, configurable: true });
  return f;
}

describe('prepareMultipartFiles & buildMultipartFormData', () => {
  it('直接保留原始 PDF File 进入 FormData（零 FileReader.readAsDataURL）并支持 50 MiB + 14 MiB = 64 MiB', async () => {
    const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    try {
      const pdf50 = makeSyntheticFile(MAX_PDF_SINGLE_FILE_BYTES, 'exam-50m.pdf', 'application/pdf');
      const pdf14 = makeSyntheticFile(14 * 1024 * 1024, 'answer-14m.pdf', 'application/pdf');
      const progressCalls: Array<[number, number]> = [];
      const prepared = await prepareMultipartFiles([pdf50, pdf14], {
        onProgress: (done, total) => progressCalls.push([done, total]),
      });
      expect(readAsDataUrlSpy).not.toHaveBeenCalled();
      expect(prepared).toHaveLength(2);
      expect(prepared[0].file).toBe(pdf50);
      expect(prepared[0].bytes).toBe(MAX_PDF_SINGLE_FILE_BYTES);
      expect(prepared[1].file).toBe(pdf14);
      expect(progressCalls).toEqual([
        [1, 2],
        [2, 2],
      ]);

      const form = buildMultipartFormData(
        { title: '期末试卷', subject: '数学' },
        { sourceFiles: [prepared[0]], answerFiles: [prepared[1]] },
      );
      expect(JSON.parse(String(form.get('metadata')))).toEqual({ title: '期末试卷', subject: '数学' });
      expect(form.getAll('sourceFiles')).toHaveLength(1);
      expect(form.getAll('answerFiles')).toHaveLength(1);
    } finally {
      readAsDataUrlSpy.mockRestore();
    }
  });

  it('按实际阈值动态拦截 50 MiB + 1 B PDF、20 MiB + 1 B 图片与 64 MiB + 1 B 总量', async () => {
    const overPdf = makeSyntheticFile(MAX_PDF_SINGLE_FILE_BYTES + 1, 'huge.pdf', 'application/pdf');
    await expect(prepareMultipartFiles([overPdf])).rejects.toThrow('50 MB');

    const overHeic = makeSyntheticFile(MAX_SINGLE_FILE_BYTES + 1, 'photo.heic', 'image/heic');
    await expect(prepareMultipartFiles([overHeic])).rejects.toThrow('20 MB');

    const pdf50 = makeSyntheticFile(MAX_PDF_SINGLE_FILE_BYTES, 'exam.pdf', 'application/pdf');
    const pdf14Plus = makeSyntheticFile(MAX_SUBMISSION_BYTES - MAX_PDF_SINGLE_FILE_BYTES + 1, 'ans.pdf', 'application/pdf');
    await expect(prepareMultipartFiles([pdf50, pdf14Plus])).rejects.toThrow('64 MB');
  });

  it('prepareMultipartFiles 支持 AbortSignal 预检中止与中途取消，停止继续回调进度', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const pdf1 = makeSyntheticFile(1024, 'a.pdf', 'application/pdf');
    await expect(
      prepareMultipartFiles([pdf1], { signal: preAborted.signal }),
    ).rejects.toMatchObject({ status: 0, message: '上传已取消' });

    const midController = new AbortController();
    const progressCalls: Array<[number, number]> = [];
    const pdf2 = makeSyntheticFile(2048, 'b.pdf', 'application/pdf');
    await expect(
      prepareMultipartFiles([pdf1, pdf2], {
        signal: midController.signal,
        onProgress: (done, total) => {
          progressCalls.push([done, total]);
          if (done === 1) midController.abort();
        },
      }),
    ).rejects.toMatchObject({ status: 0, message: '上传已取消' });
    expect(progressCalls).toEqual([[1, 2]]);
  });

  it('validateIncomingFiles 统一增量预检 50 MB PDF、20 MB 图片、文件数与 64 MB 累计总量', () => {
    const existing40 = makeSyntheticFile(40 * 1024 * 1024, 'part1.pdf', 'application/pdf');
    const ok24 = makeSyntheticFile(24 * 1024 * 1024, 'part2.pdf', 'application/pdf');
    const over1 = makeSyntheticFile(1, 'extra.pdf', 'application/pdf');

    const resExact = validateIncomingFiles([ok24], [existing40]);
    expect(resExact.error).toBeUndefined();
    expect(resExact.valid).toEqual([ok24]);

    const resOverTotal = validateIncomingFiles([ok24, over1], [existing40]);
    expect(resOverTotal.valid).toEqual([ok24]);
    expect(resOverTotal.error).toContain('64 MB');

    const resMaxFiles = validateIncomingFiles(
      [makeSyntheticFile(100, 'f1.pdf', 'application/pdf'), makeSyntheticFile(100, 'f2.pdf', 'application/pdf')],
      [existing40],
      { maxFiles: 2 },
    );
    expect(resMaxFiles.valid).toHaveLength(1);
    expect(resMaxFiles.error).toContain('最多包含 2 个文件');
  });

  it('resolveUploadErrorMessage 为非 JSON 429 / 503 / 504 提供清晰中文提示', () => {
    expect(resolveUploadErrorMessage(429, null)).toContain('过于频繁');
    expect(resolveUploadErrorMessage(503, null)).toContain('上传任务较多');
    expect(resolveUploadErrorMessage(504, null)).toContain('处理超时');
  });
});

describe('uploadMultipartJson (XMLHttpRequest progress, abort, session isolation, error handling)', () => {
  const OriginalXHR = globalThis.XMLHttpRequest;
  let lastXhr: MockXhr | null = null;

  class MockXhr {
    method = '';
    url = '';
    withCredentials = false;
    status = 200;
    responseText = '';
    responseHeaders: Record<string, string> = { 'content-type': 'application/json' };
    aborted = false;
    sentBody: unknown = null;
    upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;

    constructor() {
      lastXhr = this;
    }

    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }

    getResponseHeader(name: string) {
      return this.responseHeaders[name.toLowerCase()] ?? null;
    }

    send(body: unknown) {
      this.sentBody = body;
    }

    abort() {
      this.aborted = true;
      this.onabort?.();
    }
  }

  beforeEach(() => {
    lastXhr = null;
    globalThis.XMLHttpRequest = MockXhr as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    globalThis.XMLHttpRequest = OriginalXHR;
    setUnauthorizedHandler(null);
  });

  it('汇报真实上传百分比并解析成功 JSON 响应', async () => {
    const form = new FormData();
    form.append('metadata', JSON.stringify({ title: 'ok' }));
    const percents: number[] = [];

    const promise = uploadMultipartJson<{ id: string }>('/papers', form, {
      onProgress: (pct) => percents.push(pct),
    });

    expect(lastXhr).not.toBeNull();
    expect(lastXhr!.method).toBe('POST');
    expect(lastXhr!.url).toBe('/api/papers');
    expect(lastXhr!.withCredentials).toBe(true);
    expect(lastXhr!.sentBody).toBe(form);

    lastXhr!.upload.onprogress?.({ lengthComputable: true, loaded: 25, total: 100 } as ProgressEvent);
    lastXhr!.upload.onprogress?.({ lengthComputable: true, loaded: 80, total: 100 } as ProgressEvent);
    lastXhr!.status = 201;
    lastXhr!.responseText = JSON.stringify({ id: 'p-123' });
    lastXhr!.onload?.();

    await expect(promise).resolves.toEqual({ id: 'p-123' });
    expect(percents).toEqual([25, 80, 100]);
  });

  it('支持 AbortSignal 主动取消上传', async () => {
    const controller = new AbortController();
    const promise = uploadMultipartJson('/papers', new FormData(), { signal: controller.signal });
    controller.abort();
    expect(lastXhr!.aborted).toBe(true);
    await expect(promise).rejects.toThrow('上传已取消');
  });

  it('切换账号/登出触发 session epoch 变更时抛出 StaleSessionError', async () => {
    const promise = uploadMultipartJson('/papers', new FormData());
    bumpSessionEpoch();
    await expect(promise).rejects.toBeInstanceOf(StaleSessionError);
  });

  it('统一处理 401 登录失效、413 中文提示与 408 超时提示', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    const p401 = uploadMultipartJson('/papers', new FormData());
    lastXhr!.status = 401;
    lastXhr!.responseText = JSON.stringify({ error: '请登录' });
    lastXhr!.onload?.();
    await expect(p401).rejects.toMatchObject({ status: 401, message: '请登录' });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    const p413 = uploadMultipartJson('/papers', new FormData());
    lastXhr!.status = 413;
    lastXhr!.responseHeaders = { 'content-type': 'text/html' };
    lastXhr!.responseText = '<html>413 Request Entity Too Large</html>';
    lastXhr!.onload?.();
    await expect(p413).rejects.toBeInstanceOf(ApiError);
    await expect(p413).rejects.toThrow('50 MB');

    const p408 = uploadMultipartJson('/papers', new FormData());
    lastXhr!.ontimeout?.();
    await expect(p408).rejects.toMatchObject({ status: 408, message: '上传超时，请检查网络后重试' });
  });
});
