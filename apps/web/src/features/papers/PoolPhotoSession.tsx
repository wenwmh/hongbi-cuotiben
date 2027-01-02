import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import type { OptionLayout, PaperQuestion, PoolQuestionReference } from '@hongbi/schema';
import { api, ApiError, type RecognizeQuestionResponse } from '@/lib/api';
import { prepareSingleQuestionPhoto } from '@/lib/files';
import { getSessionAbortSignal } from '@/lib/sessionChanges';
import { clearPhotoDrafts, PHOTO_TTL, PhotoDraftStorage, sweepPhotoDrafts } from './photoDraftStorage';

export type PoolPhotoDraft = {
  subject: string;
  kind: PaperQuestion['kind'];
  optionLayout: OptionLayout;
  maxScoreText: string;
  stemLatex: string;
  optionsText: string;
  answerLatex: string;
  analysisLatex: string;
  answerConfirmed?: boolean;
  kpText?: string;
  knowledgePoints?: string[];
  figureCaption: string;
  keepCroppedFigure: boolean;
  keepSeparate?: boolean;
  alsoAddToPaper: boolean;
  targetPaperId: string;
  paperQuestionNo: string | null;
};

export function initialDraft(result?: RecognizeQuestionResponse): PoolPhotoDraft {
  const question = result?.question;
  return {
    subject: '', kind: question?.kind ?? 'written', optionLayout: question?.optionLayout ?? 'auto',
    maxScoreText: String(question?.maxScore ?? 5), stemLatex: question?.stemLatex ?? '',
    optionsText: question?.optionsJson.join('\n') ?? '', answerLatex: question?.answerLatex ?? '',
    analysisLatex: question?.analysisLatex ?? '', knowledgePoints: question?.knowledgePoints ?? [],
    figureCaption: question?.figureCaption ?? '', keepCroppedFigure: Boolean(result?.croppedFigure),
    alsoAddToPaper: false, targetPaperId: '', paperQuestionNo: null,
  };
}

export function photoTopics(draft: PoolPhotoDraft) {
  return draft.knowledgePoints ?? (draft.kpText ?? '').split(/[,，、\n]/).map(name => name.trim()).filter(Boolean);
}

export type PoolPhotoItem = {
  id: string;
  name: string;
  file?: File;
  previewUrl: string;
  status: 'queued' | 'recognizing' | 'interrupted' | 'ready' | 'failed' | 'saving' | 'unknown' | 'stale' | 'saved';
  result?: RecognizeQuestionResponse;
  draft?: PoolPhotoDraft;
  error?: string;
  pooled?: boolean;
  poolResult?: 'created' | 'reused';
  reference?: PoolQuestionReference;
};

type Snapshot = {
  items: PoolPhotoItem[];
  active: string | null;
  storage: 'loading' | 'writing' | 'local' | 'memory';
  expires?: number;
  missing?: number;
};

const CONCURRENCY = 3;

function createSession(owner?: string) {
  const store = createStore<Snapshot>(() => ({ items: [], active: null, storage: owner ? 'loading' : 'memory' }));
  let storage: PhotoDraftStorage | undefined;
  let revision = 0;
  let stopped = false;
  let runningCount = 0;
  let timer: number | undefined;

  function setExpiry(expires: number) {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      for (const item of store.getState().items) URL.revokeObjectURL?.(item.previewUrl);
      update([], null);
    }, expires - Date.now());
    return expires;
  }

  function update(items: PoolPhotoItem[], active = store.getState().active) {
    if (stopped) return;
    const version = ++revision;
    const expires = items.some((item) => item.status !== 'saved')
      ? store.getState().expires ?? setExpiry(Date.now() + PHOTO_TTL)
      : undefined;
    if (!expires) window.clearTimeout(timer);
    store.setState({ items, active, expires, storage: storage ? 'writing' : 'memory' });
    if (!storage) return;
    const finish = (state: Snapshot['storage']) => {
      if (!stopped && version === revision) store.setState({ storage: state });
    };
    void storage.write(items, active, expires ?? 0).then(() => finish('local'), () => finish('memory'));
  }

  function find(id: string) {
    return store.getState().items.find((item) => item.id === id);
  }

  function patch(id: string, change: Partial<PoolPhotoItem>) {
    if (stopped || !find(id)) return;
    update(store.getState().items.map((item) => item.id === id ? { ...item, ...change } : item));
  }

  async function beginSubmission(id: string, change?: Pick<PoolPhotoItem, 'pooled' | 'poolResult' | 'reference' | 'draft'>) {
    patch(id, { ...change, status: 'saving' });
    const item = find(id);
    if (!item) return false;
    if (!storage) return true;
    // A blocked database must not leave the whole capture dialog locked forever.
    let timer: number | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = window.setTimeout(() => resolve(false), 5000);
    });
    const allowed = await Promise.race([storage.canSubmit(item), timeout]).catch(() => false);
    window.clearTimeout(timer);
    if (stopped || find(id) !== item) return false;
    if (!allowed) patch(id, { status: 'stale', pooled: false, poolResult: undefined, reference: undefined });
    return allowed;
  }

  async function recognize(item: PoolPhotoItem) {
    try {
      if (!item.file) return;
      const image = await prepareSingleQuestionPhoto(item.file);
      if (find(item.id) !== item) return;
      const result = await api.recognizeQuestion({ image, checkDuplicates: true });
      if (find(item.id) !== item) return;
      patch(item.id, { status: 'ready', result, draft: initialDraft(result) });
    } catch (error) {
      if (find(item.id) === item) patch(item.id, { status: 'failed', error: (error as Error).message });
    } finally {
      runningCount--;
      pump();
    }
  }

  function pump() {
    const { items, active } = store.getState();
    if (stopped) return;
    const started: PoolPhotoItem[] = [];
    const next = items.map((item) => {
      if (item.status !== 'queued' || runningCount >= CONCURRENCY) return item;
      runningCount++;
      const running = { ...item, status: 'recognizing' as const };
      started.push(running);
      return running;
    });
    if (!started.length) return;
    update(next, active);
    for (const item of started) void recognize(item);
  }

  function start() {
    stopped = false;
    const signal = getSessionAbortSignal();
    let cancelled = false;
    function stop() {
      revision++;
      stopped = true;
      cancelled = true;
      window.clearTimeout(timer);
      storage?.dispose();
      storage = undefined;
      for (const item of store.getState().items) URL.revokeObjectURL?.(item.previewUrl);
      store.setState({ items: [], active: null, storage: 'memory', expires: undefined, missing: undefined });
    }
    function clear() {
      stop();
      clearPhotoDrafts();
    }
    function warn(event: BeforeUnloadEvent) {
      const { items, storage } = store.getState();
      if (items.some((item) => item.status === 'saving' || (item.status !== 'saved' && storage !== 'local'))) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
    async function load() {
      if (!owner) return;
      if (typeof indexedDB === 'undefined') {
        store.setState({ storage: 'memory' });
        return;
      }
      store.setState({ storage: 'loading' });
      try {
        storage = new PhotoDraftStorage(owner);
        const { items, active, expires, missing } = await storage.restore();
        if (cancelled) return;
        for (const item of items) {
          if (item.file) item.previewUrl = URL.createObjectURL(item.file);
        }
        store.setState({
          items, active: active && items.some((item) => item.id === active) ? active : null,
          missing, storage: 'local', expires: items.length ? setExpiry(expires) : undefined,
        });
      } catch {
        if (!cancelled) {
          storage?.dispose();
          storage = undefined;
          store.setState({ storage: 'memory' });
        }
      }
    }
    signal.addEventListener('abort', clear, { once: true });
    window.addEventListener('beforeunload', warn);
    void load();
    return () => {
      signal.removeEventListener('abort', clear);
      window.removeEventListener('beforeunload', warn);
      stop();
    };
  }

  return { store, start, update, find, patch, pump, beginSubmission, isCurrent: () => !stopped };
}

const Context = createContext<ReturnType<typeof createSession> | null>(null);

export function PoolPhotoSession({ children }: { children: ReactNode }) {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: false });
  const session = useMemo(() => createSession(me.data?.id), [me.data?.id]);
  useEffect(() => {
    sweepPhotoDrafts();
  }, [me.data?.id]);
  useEffect(() => {
    if (me.data === null || (me.error instanceof ApiError && me.error.status === 401)) clearPhotoDrafts();
  }, [me.data, me.error]);
  useEffect(() => session.start(), [session]);
  return <Context.Provider value={session}>{children}</Context.Provider>;
}

export function usePoolPhotos() {
  const session = useContext(Context)!;
  return { ...session, ...useStore(session.store) };
}
