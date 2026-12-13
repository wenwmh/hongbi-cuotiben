import { SESSION_CHANGE_STORAGE_KEY } from '@/lib/sessionChanges';
import type { PoolPhotoItem } from './PoolPhotoSession';

const MANIFEST = 'hongbi-photo-drafts-v1';
const PENDING_ERASE = `${MANIFEST}-erase`;
const STORE = 'drafts';
export const PHOTO_TTL = 2 * 60 * 60 * 1000;

type Manifest = {
  owner: string;
  marker: string | null;
  secret: number[];
  expires: number;
  active: string | null;
  ids: string[];
  versions?: Record<string, string>;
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

// Keep only this tab's abandoned IDs until deletion commits, even across a reload.
function eraseAbandoned(ids: string[] = []) {
  let pending = ids;
  try {
    const previous: string[] = JSON.parse(sessionStorage.getItem(PENDING_ERASE) ?? '[]');
    pending = [...new Set([...previous, ...ids])];
    if (ids.length) sessionStorage.setItem(PENDING_ERASE, JSON.stringify(pending));
  } catch {
    // Still attempt immediate deletion if storage is full or unavailable.
  }
  if (!pending.length) return;
  void transact((store) => pending.forEach((id) => erase(store, id))).then(() => {
    const latest: string[] = JSON.parse(sessionStorage.getItem(PENDING_ERASE) ?? '[]');
    const remaining = latest.filter((id) => !pending.includes(id));
    if (remaining.length) sessionStorage.setItem(PENDING_ERASE, JSON.stringify(remaining));
    else sessionStorage.removeItem(PENDING_ERASE);
  }).catch(() => {});
}

// The tab holds the only key. Expired ciphertext from closed tabs is swept on next use.
export function sweepPhotoDrafts() {
  eraseAbandoned();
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
      eraseAbandoned(manifest.ids);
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
  private versions = new WeakMap<PoolPhotoItem, string>();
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
    const { ids, active, expires, versions, saving, pooled } = this.manifest;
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
      try {
        const { name, type, version, ...data } = JSON.parse(new TextDecoder().decode(await decrypt(key, detail)));
        const file = new File([await decrypt(key, image)], name, { type });
        const item: PoolPhotoItem = { ...data, id, name, file, previewUrl: '' };
        // Never combine newer submission flags with an older encrypted question or target.
        const legacyWrite = !versions && (saving.includes(id) || pooled.includes(id) || item.pooled);
        if (legacyWrite || version !== versions?.[id] || (versions && !version)) {
          item.status = 'stale';
          item.pooled = false;
          item.poolResult = undefined;
        } else {
          if (item.status === 'queued' || item.status === 'recognizing') item.status = 'interrupted';
          if (item.status === 'saving') item.status = 'unknown';
          if (version) {
            this.versions.set(item, version);
            this.written.set(id, item);
          }
        }
        items.push(item);
      } catch {
        // A damaged image or detail belongs to this item only.
      }
    }
    return { items, active, expires, missing: ids.length - items.length };
  }

  // Change the recovery list synchronously, before submitting a write or discarding a draft.
  // Even a reload before the IndexedDB commit must not resurrect a submittable copy.
  write(items: PoolPhotoItem[], active: string | null, expires: number) {
    const drafts = items.filter((item) => item.status !== 'saved');
    const ids = drafts.map((item) => item.id);
    const removed = this.manifest.ids.filter((id) => !ids.includes(id));
    const versions: Record<string, string> = {};
    for (const item of drafts) {
      const version = this.versions.get(item) ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
      this.versions.set(item, version);
      versions[item.id] = version;
    }
    this.manifest = {
      ...this.manifest, ids, active, expires, versions,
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
        const payload = JSON.stringify({ ...fields, type: file.type, version: versions[item.id] });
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
