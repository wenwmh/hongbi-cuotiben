import { poolQuestionReference } from '@hongbi/schema';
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
    for (const id of pending) localStorage.removeItem(HEAD + id);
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
    const now = Date.now();
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(HEAD)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const { expires } = JSON.parse(raw);
      if (expires > now) continue;
      // Older heads have no TTL. Keep them only while a corresponding record exists.
      const request = store.getKey(key.slice(HEAD.length));
      request.onsuccess = () => {
        if ((!request.result || expires <= now) && localStorage.getItem(key) === raw) localStorage.removeItem(key);
      };
    }
    const expired = store.index('expires').openKeyCursor(IDBKeyRange.upperBound(now));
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

// The encrypted detail's random IV identifies the exact IndexedDB record, including
// records written by older clients that neither take a lock nor publish a head.
type Draft = {
  item?: PoolPhotoItem;
  version?: string;
  iv?: string;
  head: string | null;
  release?: () => void;
  pending: Promise<void>;
};

function newVersion() {
  return 'v2-' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

function saveManifest(manifest: Manifest) {
  if (manifest.ids.length) sessionStorage.setItem(MANIFEST, JSON.stringify(manifest));
  else sessionStorage.removeItem(MANIFEST);
}

export class PhotoDraftStorage {
  private manifest: Manifest;
  private key: Promise<CryptoKey>;
  private drafts = new Map<string, Draft>();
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
      try {
        await transact((store) => {
          const meta = store.get(id);
          const file = store.get(`${id}:image`);
          meta.onsuccess = () => { detail = meta.result; };
          file.onsuccess = () => { image = file.result; };
        });
        if (!detail || !image) continue;
        const { name, type, version, ...data } = JSON.parse(new TextDecoder().decode(await decrypt(key, detail)));
        const file = new File([await decrypt(key, image)], name, { type });
        const item: PoolPhotoItem = { ...data, id, name, file, previewUrl: '' };
        const head = localStorage.getItem(HEAD + id);
        const draft: Draft = { item, version, head, iv: detail.iv.toString(), pending: Promise.resolve() };
        const matchesManifest = versions ? Boolean(version && versions[id] === version)
          : !version && !saving.includes(id) && !pooled.includes(id) && !item.pooled;
        const matchesHead = head ? JSON.parse(head).version === version : !version?.startsWith('v2-');
        // A stale tab must not even contend for the current tab's lock. Check again
        // after acquiring it in case a writer committed while we were waiting.
        if (matchesManifest && matchesHead) {
          await this.claim(id, draft);
          if (draft.release && !await this.checkRecord(id, draft).catch(() => false)) draft.release();
        }
        if (draft.release) {
          if (item.status === 'queued' || item.status === 'recognizing') item.status = 'interrupted';
          if (item.status === 'saving') item.status = 'unknown';
          // Old clients recorded the save stage but not the actual question version.
          if (item.pooled && !poolQuestionReference.safeParse(item.reference).success) {
            item.reference = undefined;
            item.status = 'unknown';
          }
          this.drafts.set(id, draft);
        } else {
          item.status = 'stale';
          item.pooled = false;
          item.poolResult = undefined;
          item.reference = undefined;
        }
        items.push(item);
      } catch {
        // A damaged image or detail belongs to this item only.
      }
    }
    return { items, active, expires, missing: ids.length - items.length };
  }

  // Advance the shared version synchronously, even if appending to the tab's
  // recovery list fails. Each photo serializes only its own writes.
  async write(items: PoolPhotoItem[], active: string | null, expires: number) {
    const remaining = items.filter((item) => item.status !== 'saved');
    const ids = remaining.map((item) => item.id);
    const versions: Record<string, string> = {};
    const pending: Promise<void>[] = [];
    for (const item of remaining) {
      const { id } = item;
      if (item.status === 'stale') {
        this.drafts.get(id)?.release?.();
        this.drafts.delete(id);
        const inherited = this.manifest.versions?.[id];
        if (inherited) versions[id] = inherited;
        continue;
      }
      let draft = this.drafts.get(id);
      if (!draft) {
        draft = { head: null, pending: Promise.resolve() };
        this.drafts.set(id, draft);
      }
      if (!draft.version || draft.item !== item || !this.manifest.ids.includes(id)) this.schedule(id, draft, item, expires);
      if (draft.version) versions[id] = draft.version;
      pending.push(draft.pending);
    }
    for (const [id, draft] of this.drafts) {
      if (ids.includes(id)) continue;
      this.schedule(id, draft, undefined, this.manifest.expires);
      pending.push(draft.pending.finally(() => draft.release?.()));
      this.drafts.delete(id);
    }
    // Legacy flags are only read on unversioned manifests. Keep the recovery list
    // the same size across edits, submissions and conflicts, even at full quota.
    const next: Manifest = { ...this.manifest, ids, active, expires, versions, saving: [], pooled: [] };
    let complete = true;
    try {
      saveManifest(next);
      this.manifest = next;
    } catch {
      complete = false;
      // Keep advancing previously listed entries without adding memory-only photos.
      const kept = ids.filter((id) => this.manifest.ids.includes(id));
      const fallback = {
        ...next, ids: kept, active: active && kept.includes(active) ? active : null,
        versions: Object.fromEntries(kept.map(id => [id, versions[id]])),
      };
      try {
        saveManifest(fallback);
        this.manifest = fallback;
      } catch {
        // Shared heads still protect every previously published item.
      }
    }
    await Promise.all(pending);
    if (!complete) throw new Error('本机草稿清单已满');
  }

  private schedule(id: string, draft: Draft, item: PoolPhotoItem | undefined, expires: number) {
    // Unloading can reject fetch after the final IndexedDB commit. The failure
    // belongs to the same attempt; every new request gets a distinct version.
    const previous = draft.item;
    const sameAttempt = (previous?.status === 'recognizing' && item?.status === 'failed') ||
      (previous?.status === 'saving' && item?.status === 'unknown' &&
        previous.draft === item.draft && previous.pooled === item.pooled && previous.reference === item.reference);
    const version = sameAttempt && draft.version ? draft.version : newVersion();
    draft.item = item;
    draft.version = version;
    // Pre-lock clients have no head. Only publish their first one inside the
    // transaction after checking the underlying record is still ours.
    if (draft.release && draft.head) this.publish(id, draft, version, expires);
    draft.pending = draft.pending.catch(() => {}).then(async () => {
      if (this.disposed || draft.item !== item) return;
      if (item && !draft.iv && !this.manifest.ids.includes(id)) throw new Error('本机草稿清单已满');
      if (!draft.release) await this.claim(id, draft);
      if (!draft.release) throw new Error('本机草稿正在其他标签页处理');
      let detail: Cipher | undefined;
      let image: Cipher | undefined;
      if (item) {
        const { file, previewUrl, ...fields } = item;
        if (!file) throw new Error('缺少拍照原图');
        const key = await this.key;
        const payload = JSON.stringify({ ...fields, type: file.type, version });
        detail = await encrypt(key, new TextEncoder().encode(payload).buffer);
        if (!draft.iv) image = await encrypt(key, await file.arrayBuffer());
      }
      let applied = false;
      await this.checkRecord(id, draft, (store) => {
        if (draft.item !== item) return;
        if (!draft.head) this.publish(id, draft, version, expires);
        if (detail) {
          if (!draft.head) return;
          store.put({ ...detail, expires }, id);
          if (image) store.put({ ...image, expires }, `${id}:image`);
        } else erase(store, id);
        applied = true;
      });
      if (!applied) {
        if (draft.item !== item) return;
        throw new Error('无法确认本机草稿版本');
      }
      if (detail) draft.iv = detail.iv.toString();
      else localStorage.removeItem(HEAD + id);
    });
  }

  private publish(id: string, draft: Draft, version: string, expires: number) {
    try {
      if (localStorage.getItem(HEAD + id) !== draft.head) return;
      const head = JSON.stringify({ version, expires });
      localStorage.setItem(HEAD + id, head);
      draft.head = head;
    } catch (error) {
      // A v2 record requires a head. Removing it also invalidates the old copy.
      if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) return;
      if (draft.head) localStorage.removeItem(HEAD + id);
      draft.head = null;
    }
  }

  private async checkRecord(id: string, draft: Draft, change?: (store: IDBObjectStore) => void) {
    let current = false;
    await transact((store) => {
      const request = store.get(id);
      request.onsuccess = () => {
        if (this.disposed || !draft.release || request.result?.iv.toString() !== draft.iv) return;
        if (localStorage.getItem(HEAD + id) !== draft.head) return;
        current = true;
        change?.(store);
      };
    });
    return current;
  }

  async canSubmit(item: PoolPhotoItem) {
    const draft = this.drafts.get(item.id);
    if (!draft || draft.item !== item || item.status !== 'saving') return false;
    await draft.pending.catch(() => {});
    if (this.disposed || draft.item !== item) return false;
    // A new memory-only photo has no prior copy that could be submitted again.
    if (!draft.iv) return true;
    if (!draft.head || JSON.parse(draft.head).version !== draft.version) return false;
    return this.checkRecord(item.id, draft);
  }

  dispose() {
    this.disposed = true;
    for (const draft of this.drafts.values()) draft.release?.();
    this.drafts.clear();
  }

  private async claim(id: string, draft: Draft) {
    if (!navigator.locks || this.disposed) return;
    for (let i = 0; i < 6; i++) {
      const acquired = await new Promise<boolean>((resolve) => {
        void navigator.locks.request(`${MANIFEST}:${id}`, { ifAvailable: true }, async (lock) => {
          if (!lock || this.disposed) return resolve(false);
          await new Promise<void>((done) => {
            draft.release = () => {
              draft.release = undefined;
              done();
            };
            resolve(true);
          });
        }).catch(() => resolve(false));
      });
      if (acquired || this.disposed) return;
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
  }
}
