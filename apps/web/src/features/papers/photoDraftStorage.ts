import { SESSION_CHANGE_STORAGE_KEY } from '@/lib/sessionChanges';
import type { PoolPhotoItem } from './PoolPhotoSession';

const MANIFEST = 'hongbi-photo-drafts-v1';
const PENDING_ERASE = `${MANIFEST}-erase`;
const HEAD = `${MANIFEST}-head:`;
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
  private lockReleases = new Map<string, () => void>();
  private lockClaims = new Map<string, Promise<boolean>>();
  private writable = new Set<string>();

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
      const ownsDraft = await this.claim(id);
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
        const head = localStorage.getItem(`${HEAD}${id}`);
        const authority = head ? JSON.parse(head) as { version: string; status: PoolPhotoItem['status'] } : undefined;
        const confirmedInFlight = (authority?.status === 'saving' || authority?.status === 'unknown') && item.status === 'saving';
        const confirmedInterrupted = (authority?.status === 'recognizing' || authority?.status === 'failed') && item.status === 'recognizing';
        const recoverableInterrupted = confirmedInFlight || confirmedInterrupted;
        const legacyWrite = !versions && (saving.includes(id) || pooled.includes(id) || item.pooled);
        if (!ownsDraft || legacyWrite || (!recoverableInterrupted && (version !== versions?.[id] || (versions && !version))) || (authority && authority.version !== version && !recoverableInterrupted)) {
          item.status = 'stale';
          item.pooled = false;
          item.poolResult = undefined;
        } else {
          if (item.status === 'queued' || item.status === 'recognizing') item.status = 'interrupted';
          if (item.status === 'saving') item.status = 'unknown';
          if (version) {
            this.writable.add(id);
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
    const writableDrafts = drafts.filter((item) => item.status !== 'stale');
    const ids = drafts.map((item) => item.id);
    const removed = this.manifest.ids.filter((id) => !ids.includes(id));
    const versions: Record<string, string> = {};
    for (const item of drafts) {
      const version = item.status === 'stale'
        ? this.manifest.versions?.[item.id]
        : this.versions.get(item) ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
      if (!version) continue;
      if (item.status !== 'stale') this.versions.set(item, version);
      versions[item.id] = version;
      if (this.writable.has(item.id)) {
        localStorage.setItem(`${HEAD}${item.id}`, JSON.stringify({ version, status: item.status }));
      }
    }
    const nextManifest: Manifest = {
      ...this.manifest, ids, active, expires, versions,
      saving: writableDrafts.filter((item) => item.status === 'saving' || item.status === 'unknown').map((item) => item.id),
      pooled: writableDrafts.filter((item) => item.pooled).map((item) => item.id),
    };
    // Keep the prior recovery list intact if this tab has exhausted sessionStorage quota.
    if (ids.length) sessionStorage.setItem(MANIFEST, JSON.stringify(nextManifest));
    else sessionStorage.removeItem(MANIFEST);
    this.manifest = nextManifest;
    const commit = async () => {
      if (this.disposed) return;
      const key = await this.key;
      const ownedRemoved: string[] = [];
      for (const id of removed) {
        this.written.delete(id);
        if (this.writable.has(id)) {
          if (!await this.claim(id)) throw new Error('本机草稿正在其他标签页处理');
          ownedRemoved.push(id);
        }
      }
      if (ownedRemoved.length) await transact((store) => ownedRemoved.forEach((id) => erase(store, id)));
      if (this.manifest.ids !== ids) return;
      for (const item of writableDrafts) {
        if (this.disposed || !this.manifest.ids.includes(item.id)) continue;
        if (!await this.claim(item.id)) throw new Error('本机草稿正在其他标签页处理');
        this.writable.add(item.id);
        localStorage.setItem(`${HEAD}${item.id}`, JSON.stringify({ version: versions[item.id], status: item.status }));
        const last = this.written.get(item.id);
        if (last === item) continue;
        const { file, previewUrl, ...fields } = item;
        if (!file) throw new Error('缺少拍照原图');
        const payload = JSON.stringify({ ...fields, type: file.type, version: versions[item.id] });
        const detail = await encrypt(key, new TextEncoder().encode(payload).buffer);
        const image = last ? null : await encrypt(key, await file.arrayBuffer());
        await transact((store) => {
          const authority = localStorage.getItem(`${HEAD}${item.id}`);
          const current = authority ? JSON.parse(authority) as { version: string } : undefined;
          if (this.disposed || !this.manifest.ids.includes(item.id) || current?.version !== versions[item.id]) return;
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
    for (const release of this.lockReleases.values()) release();
    this.lockReleases.clear();
  }

  private claim(id: string) {
    const existing = this.lockClaims.get(id);
    if (existing) return existing;
    const claim = new Promise<boolean>((resolve) => {
      const lockManager = navigator.locks;
      if (!lockManager) {
        resolve(false);
        return;
      }
      let attempts = 0;
      const attempt = () => {
        attempts++;
        void lockManager.request(`${MANIFEST}:${id}`, { ifAvailable: true }, async (lock) => {
          if (!lock) {
            if (attempts < 6) window.setTimeout(attempt, 100);
            else resolve(false);
            return;
          }
          let release!: () => void;
          const held = new Promise<void>((done) => { release = done; });
          this.lockReleases.set(id, release);
          resolve(true);
          await held;
        }).catch(() => resolve(false));
      };
      attempt();
    });
    this.lockClaims.set(id, claim);
    return claim;
  }
}
