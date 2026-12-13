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
  const item = { ...photo('A'), pooled: true };
  await storage.write([item], item.id, expires);
  const older = records.get('A')!;
  await storage.write([{ ...item, name: 'B' }], item.id, expires);
  const complete = await new PhotoDraftStorage('teacher').restore();
  expect(complete.items[0]).toMatchObject({ name: 'B', pooled: true, status: 'ready' });
  records.set('A', older);
  const restored = await new PhotoDraftStorage('teacher').restore();
  expect(restored.items[0]).toMatchObject({ name: 'A', pooled: false, status: 'stale' });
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

it('识别和入库状态的迟到版本只恢复为可人工处理的中断或待查', async () => {
  const storage = new PhotoDraftStorage('teacher');
  await storage.write([
    { ...photo('C'), status: 'recognizing' },
    { ...photo('S'), status: 'saving' },
  ], 'C', expires);
  const manifest = JSON.parse(values.get('hongbi-photo-drafts-v1')!);
  manifest.versions.C = 'later-recognition-attempt';
  manifest.versions.S = 'later-submission-attempt';
  values.set('hongbi-photo-drafts-v1', JSON.stringify(manifest));
  localValues.set('hongbi-photo-drafts-v1-head:C', JSON.stringify({ version: manifest.versions.C, status: 'failed' }));
  localValues.set('hongbi-photo-drafts-v1-head:S', JSON.stringify({ version: manifest.versions.S, status: 'unknown' }));

  const restored = await new PhotoDraftStorage('teacher').restore();

  expect(restored.items).toMatchObject([
    { id: 'C', status: 'interrupted' },
    { id: 'S', status: 'unknown' },
  ]);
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
