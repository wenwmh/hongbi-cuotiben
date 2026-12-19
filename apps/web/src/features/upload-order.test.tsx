import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { AppProviders } from '@/app/providers';
import { BatchesPage } from '@/features/batches/BatchesPage';
import { PapersPage } from '@/features/papers/PapersPage';
import { fileToBase64 } from '@/lib/files';

// 排序和扫描可忽略 abort 后继续回包。上传保留真实 API 封装，检查 multipart FormData 里的原始二进制文件。
const tools = vi.hoisted(() => ({ scanImage: vi.fn(), sortPages: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, ...tools } };
});

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}
const sorted = { order: [1, 0], pages: [], note: '' };
const photo = (name: string) => new File([name], `${name}.png`, { type: 'image/png' });
const original = (name: string) => ({ name: `${name}.png`, mime: 'image/png', data: btoa(name) });
const scanned = (name: string) => ({ name: `${name}_scan.jpg`, mime: 'image/jpeg', data: btoa(`scan:${name}`) });

async function readFormDataEntry(entry: FormDataEntryValue) {
  if (!(entry instanceof File)) throw new Error('Expected File in FormData');
  const data = await fileToBase64(entry);
  return { name: entry.name, mime: entry.type, data };
}

for (const paper of [false, true]) {
  describe(paper ? '试卷提取' : '整卷直批', () => {
    const uploads: Array<Record<string, unknown>> = [];
    const button = (name: string | RegExp) => screen.getByRole('button', { name });
    const submit = () => fireEvent.click(button(paper ? /上传并开始提取/ : /立即整卷批改/));
    const select = async (...names: string[]) => {
      if (paper) {
        fireEvent.click(button('提取新试卷'));
        fireEvent.change(screen.getByPlaceholderText(/2026 春八年级下/), { target: { value: '测试卷' } });
      }
      const picker = paper ? screen.getByRole('dialog').querySelector('input[type=file]')! : screen.getByLabelText('选择整套试卷文件');
      fireEvent.change(picker, { target: { files: names.map(photo) } });
      return screen.findByRole('dialog');
    };
    const expectUpload = async (pages: ReturnType<typeof original>[]) => {
      await screen.findByText('上传测试结束');
      expect(uploads).toHaveLength(1);
      expect(uploads[0][paper ? 'sourceFiles' : 'files']).toEqual(pages);
    };

    beforeEach(() => {
      uploads.length = 0;
      tools.scanImage.mockReset();
      tools.sortPages.mockReset();
      class MockMultipartXhr {
        method = '';
        url = '';
        withCredentials = false;
        status = 200;
        responseText = '';
        upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        ontimeout: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(method: string, url: string) {
          this.method = method;
          this.url = url;
        }
        getResponseHeader(name: string) {
          return name.toLowerCase() === 'content-type' ? 'application/json' : null;
        }
        abort() {
          this.onabort?.();
        }
        send(body: unknown) {
          void (async () => {
            if (this.url === '/api/batches') {
              this.status = 201;
              this.responseText = JSON.stringify({ id: 'batch' });
              this.onload?.();
              return;
            }
            if (this.url === (paper ? '/api/papers' : '/api/batches/batch/submissions') && body instanceof FormData) {
              const meta = JSON.parse(String(body.get('metadata') ?? '{}')) as Record<string, unknown>;
              const record: Record<string, unknown> = { ...meta };
              for (const field of ['sourceFiles', 'answerFiles', 'files']) {
                const entries = body.getAll(field);
                if (entries.length > 0) {
                  record[field] = await Promise.all(entries.map(readFormDataEntry));
                }
              }
              uploads.push(record);
            }
            this.status = 503;
            this.responseText = JSON.stringify({ error: '上传测试结束' });
            this.onload?.();
          })();
        }
      }
      vi.stubGlobal('XMLHttpRequest', MockMultipartXhr);
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        if (url === '/api/me') return Response.json({ id: 'teacher', role: 'teacher', prefs: {} });
        if (init.method !== 'POST') return Response.json([]);
        if (url === '/api/batches') return Response.json({ id: 'batch' });
        return Response.json({ error: '上传测试结束' }, { status: 503 });
      }));
      render(
        <MemoryRouter initialEntries={[paper ? '/papers?tab=papers' : '/batches']}>
          <AppProviders client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            {paper ? <PapersPage /> : <BatchesPage />}
          </AppProviders>
        </MemoryRouter>,
      );
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('取消旧扫描后重开并提交，旧扫描不能替换新文件或提前放行', async () => {
      const scan = deferred<{ data: string }>();
      const sort = deferred<typeof sorted>();
      tools.scanImage.mockReturnValue(scan.promise);
      tools.sortPages.mockReturnValue(sort.promise);
      await select('old');
      fireEvent.click(button(/一键扫描净底/));
      await waitFor(() => expect(tools.scanImage).toHaveBeenCalledTimes(1));
      fireEvent.click(button('取消'));
      const dialog = await select('back', 'front');
      if (paper) {
        // 提取保留草稿，明确删去旧页，并附上独立的新答案。
        fireEvent.click(button('移除第 1 页'));
        fireEvent.change(dialog.querySelectorAll('input[type=file]')[1], { target: { files: [photo('answer')] } });
      }
      submit();
      await waitFor(() => expect(tools.sortPages).toHaveBeenCalledTimes(1));
      await act(async () => { scan.resolve(scanned('old')); });
      expect(uploads).toHaveLength(0);
      await act(async () => { sort.resolve(sorted); });
      await expectUpload([original('front'), original('back')]);
      expect(tools.scanImage.mock.calls[0][1].signal.aborted).toBe(true);
      if (paper) expect(uploads[0].answerFiles).toEqual([original('answer')]);
    });

    it.each(['排序先回', '扫描先回'])('同批次完成：%s，合并扫描内容和新页序', async (first) => {
      const scan = deferred<{ data: string }>();
      const sort = deferred<typeof sorted>();
      tools.scanImage.mockResolvedValueOnce(scanned('back')).mockReturnValueOnce(scan.promise);
      tools.sortPages.mockReturnValue(sort.promise);
      await select('back', 'front');
      fireEvent.click(button(/一键扫描净底/));
      submit();
      await waitFor(() => expect(tools.scanImage).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(tools.sortPages).toHaveBeenCalledTimes(1));
      await act(async () => {
        if (first === '排序先回') sort.resolve(sorted);
        scan.resolve(scanned('front'));
        if (first === '扫描先回') sort.resolve(sorted);
      });
      await expectUpload([scanned('front'), scanned('back')]);
    });

    it('手调和删除后迟到的排序不能复活旧页，提交仍使用手调后的扫描件', async () => {
      const sort = deferred<typeof sorted>();
      tools.sortPages.mockReturnValue(sort.promise);
      const scan = deferred<{ data: string }>();
      tools.scanImage.mockReturnValueOnce(scan.promise).mockImplementation(({ data }) => scanned(atob(data)));
      const dialog = await select('back', 'front', 'removed');
      await waitFor(() => expect(tools.sortPages).toHaveBeenCalledTimes(1));
      fireEvent.click(button(/一键扫描净底/));
      await waitFor(() => expect(tools.scanImage).toHaveBeenCalledTimes(1));
      submit();
      fireEvent.click(within(dialog).getAllByLabelText('往后移一页')[0]);
      fireEvent.click(button('移除第 3 页'));
      await act(async () => { scan.resolve(scanned('back')); });
      await act(async () => { sort.resolve({ ...sorted, order: [2, 0, 1] }); });
      await expectUpload([scanned('front'), scanned('back')]);
    });

    it('长卷排页失败后底栏停转，重试按钮获得焦点，重试成功只发一次', async () => {
      const names = ['a', 'b', 'c', 'd', 'e', 'f'];
      tools.sortPages.mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ ...sorted, order: [5, 4, 3, 2, 1, 0] });
      await select(...names);
      submit();
      const retry = await screen.findByRole('button', { name: '重试排页' });
      await waitFor(() => expect(retry).toHaveFocus());
      expect(screen.queryByText('等待页序确认…')).toBeNull();
      expect(uploads).toHaveLength(0);
      fireEvent.click(retry);
      await expectUpload(names.reverse().map(original));
    });
  });
}
