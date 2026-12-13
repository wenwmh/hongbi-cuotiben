import { SESSION_CHANGE_STORAGE_KEY } from '@/lib/sessionChanges';
import type { PoolPhotoItem } from './PoolPhotoSession';

const MANIFEST = 'hongbi-photo-drafts-v1';
const STORE = 'drafts';
export const PHOTO_TTL = 2 * 60 * 60 * 1000;

type Manifest = {
  owner: string;
  marker: string | null;
  secret: number[];
  expires: number;
  active: string | null;
  ids: string[];
  saving: string[];
  pooled: string[];
};

type Cipher = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(MANIFEST, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE).createIndex('expires', 'expires');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('本机草稿库被占用'));
  });
}

async function transact(run: (store: IDBObjectStore) => void) {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      run(tx.objectStore(STORE));
    });
  } finally {
    db.close();
  }
}

function erase(store: IDBObjectStore, id: string) {
  store.delete(id);
  store.delete(`${id}:image`);
}

// The tab holds the only key. Expired ciphertext from closed tabs is swept on next use.
export function sweepPhotoDrafts() {
  void transact((store) => {
    const expired = store.index('expires').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    expired.onsuccess = () => {
      const cursor = expired.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
  }).catch(() => {});
}

function readManifest(): Manifest | null {
  const raw = sessionStorage.getItem(MANIFEST);
  return raw ? JSON.parse(raw) : null;
}

export function clearPhotoDrafts() {
  try {
    const raw = sessionStorage.getItem(MANIFEST);
    sessionStorage.removeItem(MANIFEST);
    if (raw) {
      const manifest: Manifest = JSON.parse(raw);
      void transact((store) => manifest.ids.forEach((id) => erase(store, id))).catch(() => {});
    }
  } catch {
    // Storage access may itself be denied.
  }
}

async function encrypt(key: CryptoKey, bytes: ArrayBuffer): Promise<Cipher> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes) };
}

function decrypt(key: CryptoKey, value: Cipher) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.iv }, key, value.data);
}

export class PhotoDraftStorage {
  private manifest: Manifest;
  private key: Promise<CryptoKey>;
  private written = new Map<string, PoolPhotoItem>();
  private pending = Promise.resolve();
  private disposed = false;

  constructor(owner: string) {
    const marker = localStorage.getItem(SESSION_CHANGE_STORAGE_KEY);
    let previous = readManifest();
    if (previous && (previous.owner !== owner || previous.marker !== marker || previous.expires <= Date.now())) {
      clearPhotoDrafts();
      previous = null;
    }
    this.manifest = previous ?? {
      owner, marker, secret: Array.from(crypto.getRandomValues(new Uint8Array(32))),
      ids: [], saving: [], pooled: [], active: null, expires: Date.now() + PHOTO_TTL,
    };
    this.key = crypto.subtle.importKey('raw', new Uint8Array(this.manifest.secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async restore() {
    const { ids, active, expires, saving, pooled } = this.manifest;
    const key = await this.key;
    const items: PoolPhotoItem[] = [];
    for (const id of ids) {
      let detail: Cipher | undefined;
      let image: Cipher | undefined;
      await transact((store) => {
        const meta = store.get(id);
        const file = store.get(`${id}:image`);
        meta.onsuccess = () => { detail = meta.result; };
        file.onsuccess = () => { image = file.result; };
      });
      if (!detail || !image) continue;
      const { name, type, ...data } = JSON.parse(new TextDecoder().decode(await decrypt(key, detail)));
      const file = new File([await decrypt(key, image)], name, { type });
      const item: PoolPhotoItem = { ...data, id, name, file, previewUrl: '' };
      if (item.status === 'queued' || item.status === 'recognizing') item.status = 'interrupted';
      if (item.status === 'saving' || saving.includes(id)) item.status = 'unknown';
      if (pooled.includes(id)) item.pooled = true;
      items.push(item);
      this.written.set(id, item);
    }
    return { items, active, expires, incomplete: items.length !== ids.length };
  }

  // Change the recovery list synchronously, before submitting a write or discarding a draft.
  // Even a reload before the IndexedDB commit must not resurrect a submittable copy.
  write(items: PoolPhotoItem[], active: string | null, expires: number) {
    const drafts = items.filter((item) => item.status !== 'saved');
    const ids = drafts.map((item) => item.id);
    const removed = this.manifest.ids.filter((id) => !ids.includes(id));
    this.manifest = {
      ...this.manifest, ids, active, expires,
      saving: drafts.filter((item) => item.status === 'saving' || item.status === 'unknown').map((item) => item.id),
      pooled: drafts.filter((item) => item.pooled).map((item) => item.id),
    };
    if (ids.length) sessionStorage.setItem(MANIFEST, JSON.stringify(this.manifest));
    else sessionStorage.removeItem(MANIFEST);
    const commit = async () => {
      if (this.disposed) return;
      const key = await this.key;
      for (const id of removed) this.written.delete(id);
      if (removed.length) await transact((store) => removed.forEach((id) => erase(store, id)));
      if (this.manifest.ids !== ids) return;
      for (const item of drafts) {
        if (this.disposed || !this.manifest.ids.includes(item.id)) continue;
        const last = this.written.get(item.id);
        if (last === item) continue;
        const { file, previewUrl, ...fields } = item;
        if (!file) throw new Error('缺少拍照原图');
        const payload = JSON.stringify({ ...fields, type: file.type });
        const detail = await encrypt(key, new TextEncoder().encode(payload).buffer);
        const image = last ? null : await encrypt(key, await file.arrayBuffer());
        await transact((store) => {
          if (this.disposed || !this.manifest.ids.includes(item.id)) return;
          store.put({ ...detail, expires }, item.id);
          if (image) store.put({ ...image, expires }, `${item.id}:image`);
        });
        this.written.set(item.id, item);
      }
    };
    const next = this.pending.then(commit);
    this.pending = next.catch(() => {});
    return next;
  }

  dispose() {
    this.disposed = true;
    this.written.clear();
  }
}
