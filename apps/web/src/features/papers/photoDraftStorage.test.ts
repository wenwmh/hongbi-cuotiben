// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PoolPhotoItem } from './PoolPhotoSession';
import { PhotoDraftStorage, PHOTO_TTL } from './photoDraftStorage';

// Keep the synchronous manifest and encrypted records independently rewindable.
const records = new Map<string, { data: ArrayBuffer }>();
const values = new Map<string, string>();
const localValues = new Map<string, string>();
const expires = Date.now() + PHOTO_TTL;

function request<T>(result: T) {
  const pending = { result, onsuccess: () => {} };
  queueMicrotask(() => pending.onsuccess());
  return pending;
}

beforeEach(() => {
  vi.stubGlobal('navigator', {
    locks: { request: (_name: string, _options: object, callback: (lock: object) => Promise<void>) => callback({}) },
  });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => localValues.get(key) ?? null,
    removeItem: (key: string) => localValues.delete(key),
    setItem: (key: string, value: string) => localValues.set(key, value),
  });
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal('indexedDB', {
    open: () => request({
      close: () => {},
      transaction() {
        const tx = {
          oncomplete: () => {},
          objectStore: () => ({
            put: (value: { data: ArrayBuffer }, id: string) => records.set(id, value),
            get: (id: string) => request(records.get(id)),
            delete: (id: string) => records.delete(id),
          }),
        };
        queueMicrotask(() => queueMicrotask(() => tx.oncomplete()));
        return tx;
      },
    }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  records.clear();
  values.clear();
  localValues.clear();
});

function photo(id: string): PoolPhotoItem {
  return { id, name: id, previewUrl: '', file: new File([id], id), status: 'ready' };
}

it('已入库标记不能解锁旧密文，即使旧稿本来就已入库', async () => {
  const storage = new PhotoDraftStorage('teacher');
  const reference = { questionId: 'one', questionVersion: 'a'.repeat(64) };
  const item = { ...photo('A'), pooled: true, reference };
  await storage.write([item], item.id, expires);
  const older = records.get('A')!;
  await storage.write([{ ...item, name: 'B' }], item.id, expires);
  const complete = await new PhotoDraftStorage('teacher').restore();
  expect(complete.items[0]).toMatchObject({ name: 'B', pooled: true, status: 'ready', reference });
  records.set('A', older);
  const restored = await new PhotoDraftStorage('teacher').restore();
  expect(restored.items[0]).toMatchObject({ name: 'A', pooled: false, status: 'stale' });
});

it('旧版已入库草稿缺少引用，恢复时必须先核对结果', async () => {
  const storage = new PhotoDraftStorage('teacher');
  await storage.write([{ ...photo('A'), pooled: true }, photo('B')], 'A', expires);
  const restored = await new PhotoDraftStorage('teacher').restore();
  expect(restored.items).toMatchObject([{ id: 'A', status: 'unknown' }, { id: 'B', status: 'ready' }]);
});

it('损坏密文和缺图分别计数，仍保留同批写入中的待查题', async () => {
  const storage = new PhotoDraftStorage('teacher');
  await storage.write([photo('A'), photo('B'), { ...photo('C'), status: 'saving' }], 'C', expires);
  new Uint8Array(records.get('A')!.data)[0] ^= 1;
  records.delete('B:image');
  const restored = await new PhotoDraftStorage('teacher').restore();
  expect(restored.missing).toBe(2);
  expect(restored.items).toMatchObject([{ id: 'C', status: 'unknown' }]);
});

it('刷新触发的失败回调只沿用本次请求的版本，下一次提交不能解锁旧内容', async () => {
  const storage = new PhotoDraftStorage('teacher');
  const recognizing = { ...photo('C'), status: 'recognizing' as const };
  const saving = { ...photo('S'), status: 'saving' as const };
  await storage.write([recognizing, saving], 'C', expires);
  const beforeUnload = new Map(records);
  await storage.write([
    { ...recognizing, status: 'failed' },
    { ...saving, status: 'unknown' },
  ], 'C', expires);
  for (const [id, record] of beforeUnload) records.set(id, record);
  const reloaded = new PhotoDraftStorage('teacher');
  const restored = await reloaded.restore();
  expect(restored.items).toMatchObject([
    { id: 'C', status: 'interrupted' },
    { id: 'S', status: 'unknown' },
  ]);

  await reloaded.write([restored.items[0], { ...saving, name: '第二次' }], 'S', expires);
  records.set('S', beforeUnload.get('S')!);
  const retry = await new PhotoDraftStorage('teacher').restore();
  expect(retry.items[1]).toMatchObject({ name: 'S', status: 'stale' });
});

it.each(['saved', 'removed'])('清单写满后 %s 只移除当前题，并保留无关稿', async (action) => {
  const storage = new PhotoDraftStorage('teacher');
  const original = photo('D');
  const other = photo('U');
  const added = photo('E');
  await storage.write([original, other], 'D', expires);
  const copied = values.get('hongbi-photo-drafts-v1')!;
  const untouched = records.get('U');
  vi.spyOn(sessionStorage, 'setItem').mockImplementation((key, value) => {
    if (JSON.parse(value).ids.includes('E')) throw new DOMException('full', 'QuotaExceededError');
    values.set(key, value);
  });
  await expect(storage.write([original, other, added], 'D', expires)).rejects.toThrow();
  if (action === 'saved') {
    const saving = { ...original, status: 'saving' as const };
    await expect(storage.write([saving, other, added], 'D', expires)).rejects.toThrow();
    expect(await storage.canSubmit(saving)).toBe(true);
    expect((await new PhotoDraftStorage('teacher').restore()).items[0].status).toBe('unknown');
  }
  await expect(storage.write([other, added], null, expires)).rejects.toThrow();
  expect(records.get('U')).toBe(untouched);
  expect(localValues.has('hongbi-photo-drafts-v1-head:D')).toBe(false);
  expect(records.has('D:image')).toBe(false);
  for (const list of [values.get('hongbi-photo-drafts-v1')!, copied]) {
    values.set('hongbi-photo-drafts-v1', list);
    expect((await new PhotoDraftStorage('teacher').restore()).items).toMatchObject([{ id: 'U', status: 'ready' }]);
  }
});

it('未参与加锁的旧客户端更新密文后，副本不能提交、覆盖或删除它', async () => {
  const storage = new PhotoDraftStorage('teacher');
  const original = photo('A');
  await storage.write([original], 'A', expires);
  await storage.write([{ ...original, name: 'B' }], 'A', expires);
  const newer = records.get('A')!;
  await storage.write([original], 'A', expires);
  const copy = new PhotoDraftStorage('teacher');
  const { items } = await copy.restore();
  records.set('A', newer);
  const saving = { ...items[0], status: 'saving' as const };
  await expect(copy.write([saving], 'A', expires)).rejects.toThrow();
  expect(await copy.canSubmit(saving)).toBe(false);
  await expect(copy.write([], null, expires)).rejects.toThrow();
  expect(records.get('A')).toBe(newer);
  expect(records.has('A:image')).toBe(true);
});

it('同题连续写入保留最后版本，写入期间移除不会复活', async () => {
  const storage = new PhotoDraftStorage('teacher');
  const original = photo('A');
  await storage.write([original], 'A', expires);
  await Promise.all(['B', 'C', 'D'].map(name => storage.write([{ ...original, name }], 'A', expires)));
  expect((await new PhotoDraftStorage('teacher').restore()).items[0].name).toBe('D');
  await Promise.all([storage.write([original], 'A', expires), storage.write([], null, expires)]);
  expect(records.size).toBe(0);
  expect(localValues.size).toBe(0);
});

it('旧副本移除旧稿时不覆盖或清除共享的较新密文', async () => {
  const source = new PhotoDraftStorage('teacher');
  const original = photo('A');
  await source.write([original], original.id, expires);
  const inheritedManifest = values.get('hongbi-photo-drafts-v1')!;
  await source.write([{ ...original, name: 'B' }], original.id, expires);
  const currentManifest = values.get('hongbi-photo-drafts-v1')!;

  values.set('hongbi-photo-drafts-v1', inheritedManifest);
  const staleCopy = new PhotoDraftStorage('teacher');
  const restored = await staleCopy.restore();
  expect(restored.items[0]).toMatchObject({ name: 'B', status: 'stale' });
  await staleCopy.write([{ ...restored.items[0], status: 'saved' }], null, expires);
  values.set('hongbi-photo-drafts-v1', currentManifest);
  const current = await source.restore();
  expect(current.items[0]).toMatchObject({ name: 'B', status: 'ready' });
});
