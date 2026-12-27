import { useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { Plus, ListChecks, X } from 'lucide-react';

export const DEFAULT_QUICK_COMMENT_PHRASES = [
  '计算/符号笔误',
  '漏写单位或答语',
  '未检验增根/定义域',
  '分类讨论漏解',
  '步骤完整规范',
  '辅助线说明不全',
] as const;

const STORAGE_KEY_PREFIX = 'hb.quickCommentPhrases.v1';
const CUSTOM_CHANGE_EVENT = 'hb-quick-comment-phrases-changed';

export function getQuickCommentStorageKey(userId?: string | null): string {
  const clean = (userId ?? '').trim();
  return clean ? `${STORAGE_KEY_PREFIX}.${clean}` : STORAGE_KEY_PREFIX;
}

function loadCustomPhrases(storageKey: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
      .slice(0, 20);
  } catch {
    return [];
  }
}

function saveCustomPhrases(storageKey: string, phrases: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(phrases));
    window.dispatchEvent(new Event(CUSTOM_CHANGE_EVENT));
  } catch {
    // ignore storage quota errors
  }
}

export function appendQuickCommentPhrase(current: string, phrase: string): string {
  const trimmedCurrent = current.trim();
  const cleanPhrase = phrase.trim();
  if (!cleanPhrase) return current;
  if (!trimmedCurrent) return cleanPhrase;
  const sep = /[。！？；;，,]$/.test(trimmedCurrent) ? '' : '；';
  return `${trimmedCurrent}${sep}${cleanPhrase}`;
}

export function QuickCommentChips({
  disabled,
  userId,
  onPick,
}: {
  disabled?: boolean;
  userId?: string | null;
  onPick: (phrase: string) => void;
}) {
  const queryClient = useContext(QueryClientContext);
  const cachedUserId = queryClient?.getQueryData<User | null>(['me'])?.id ?? null;
  const effectiveUserId = userId !== undefined ? userId : cachedUserId;
  const storageKey = getQuickCommentStorageKey(effectiveUserId);

  const [customPhrases, setCustomPhrases] = useState<string[]>(() => loadCustomPhrases(storageKey));
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (adding) {
      inputRef.current?.focus();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      addTriggerRef.current?.focus();
    }
  }, [adding]);

  useEffect(() => {
    setCustomPhrases(loadCustomPhrases(storageKey));
    const sync = () => setCustomPhrases(loadCustomPhrases(storageKey));
    window.addEventListener(CUSTOM_CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CUSTOM_CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [storageKey]);

  const handleAdd = () => {
    const clean = draft.trim().slice(0, 40);
    if (!clean) return;
    if (
      (DEFAULT_QUICK_COMMENT_PHRASES as readonly string[]).includes(clean) ||
      customPhrases.includes(clean)
    ) {
      restoreFocusRef.current = true;
      setDraft('');
      setAdding(false);
      onPick(clean);
      return;
    }
    const next = [...customPhrases, clean].slice(0, 20);
    setCustomPhrases(next);
    saveCustomPhrases(storageKey, next);
    restoreFocusRef.current = true;
    setDraft('');
    setAdding(false);
  };

  const handleCancelAdd = () => {
    restoreFocusRef.current = true;
    setAdding(false);
    setDraft('');
  };

  const handleRemoveCustom = (target: string) => {
    const next = customPhrases.filter((p) => p !== target);
    setCustomPhrases(next);
    saveCustomPhrases(storageKey, next);
  };

  return (
    <div
      className="space-y-1.5 pt-1"
      data-testid="quick-comment-chips"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-muted)] mr-0.5">
          <ListChecks className="h-3 w-3 text-[var(--brand)]" />
          常用评语
        </span>
        {DEFAULT_QUICK_COMMENT_PHRASES.map((phrase) => (
          <button
            key={phrase}
            type="button"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(phrase)}
            className="inline-flex items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:border-[var(--brand-border)] hover:bg-[var(--brand-tint)] hover:text-[var(--brand)] disabled:opacity-40 cursor-pointer"
          >
            + {phrase}
          </button>
        ))}
        {customPhrases.map((phrase) => (
          <span
            key={phrase}
            className="inline-flex items-center rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/70 text-[11px] text-[var(--brand-ink)]"
          >
            <button
              type="button"
              disabled={disabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(phrase)}
              className="px-1.5 py-0.5 hover:text-[var(--brand)] disabled:opacity-40 cursor-pointer"
            >
              + {phrase}
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-label={`删除常用短语 ${phrase}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleRemoveCustom(phrase)}
              className="border-l border-[var(--brand-border)]/70 px-1 py-0.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] disabled:opacity-40 cursor-pointer"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          </span>
        ))}
        {!adding && (
          <button
            ref={addTriggerRef}
            type="button"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-0.5 rounded-[3px] border border-dashed border-[var(--border-strong)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] disabled:opacity-40 cursor-pointer"
          >
            <Plus className="h-3 w-3" />
            自定义
          </button>
        )}
      </div>
      {adding && (
        <div className="flex items-center gap-1.5 pt-0.5">
          <input
            ref={inputRef}
            type="text"
            value={draft}
            maxLength={40}
            aria-label="自定义常用评语"
            placeholder="输入常用评语短语（如：漏写单位扣1分）"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAdd();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                handleCancelAdd();
              }
            }}
            className="h-6 max-sm:h-9 flex-1 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 sm:text-[11px] max-sm:text-[16px] text-[var(--ink-primary)] focus:border-[var(--brand)] focus:outline-none"
          />
          <button
            type="button"
            disabled={!draft.trim()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleAdd}
            className="h-6 max-sm:h-9 rounded-[4px] bg-[var(--brand)] px-2 text-[11px] font-medium text-white hover:bg-[var(--brand-hover)] disabled:opacity-40 cursor-pointer"
          >
            添加
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleCancelAdd}
            className="h-6 max-sm:h-9 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            取消
          </button>
        </div>
      )}
    </div>
  );
}
