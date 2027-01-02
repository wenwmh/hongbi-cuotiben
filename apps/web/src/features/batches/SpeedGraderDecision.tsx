import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { QuestionResult } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import { CollapseMotion } from '@/components/ui/motion';
import { Button, cn, Input } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { formatScore } from '@/lib/format';
import { isEditableShortcutTarget, shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { ReviewDisputes, useReviewChoices, type ReviewChoice } from './CompactReviewEvidence';
import { overwriteBlock, SpeedGraderConflict, type Conflict, type SpeedDecision } from './SpeedGraderConflict';

export function ignoreSpeedGraderKey(event: KeyboardEvent) {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    shouldIgnoreGlobalShortcut(event) || isEditableShortcutTarget(document.activeElement);
}

export function SpeedGraderDecision({
  result, onDirty, onSaved, onBusy, locked, refreshConflict, onSync,
}: {
  result: EnrichedSubmissionResult;
  onDirty: (id: string, dirty: boolean) => void;
  onSaved: (updated: QuestionResult) => void;
  refreshConflict: (resultId: string) => Promise<string>;
  onSync: (latest: QuestionResult) => void;
  locked: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const [base, setBase] = useState<EnrichedSubmissionResult | null>(null);
  const item = base ?? result;
  const review = useReviewChoices(item);
  const [score, setScore] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [retryChoice, setRetryChoice] = useState<ReviewChoice>();
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const conflictPanel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const mounted = useRef(true);
  const dirty = score !== null || review.count > 0 || !!error || locked || !!conflict;
  const value = score ?? String(item.score ?? '');
  const valid = value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= item.maxScore;
  const incomplete = review.count > 0 && review.count < review.differences.length;
  const disabled = locked || result.status === 'regrading' || !!conflict;
  const latest = conflict?.refreshedAt && Date.parse(result.updatedAt) >= Date.parse(conflict.refreshedAt)
    ? result : undefined;
  const blocked = conflict && latest ? overwriteBlock(item, latest, conflict) : '';

  useLayoutEffect(() => {
    if (conflict) conflictPanel.current?.focus();
    if (latest) onSync(latest);
  }, [conflict, latest, onSync]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onBusy(false);
    };
  }, [onBusy]);
  useLayoutEffect(() => {
    if (dirty && !base) setBase(result);
    onDirty(item.id, dirty);
  }, [base, dirty, item.id, onDirty, result]);
  useLayoutEffect(() => () => onDirty(item.id, false), [item.id, onDirty]);

  function change(next: string | null) {
    setError('');
    setRetryChoice(undefined);
    setScore(next);
    if (next === null) {
      review.clear();
      setBase(null);
      setConflict(null);
    }
  }

  async function refresh({ decision, rejectedAt, message }: Conflict) {
    const pending = { decision, rejectedAt, message };
    setConflict(pending);
    setError('');
    onBusy(true);
    try {
      const refreshedAt = await refreshConflict(item.id);
      if (!mounted.current) return;
      if (Date.parse(refreshedAt) < Date.parse(rejectedAt)) throw new Error('版本过旧');
      setConflict({ ...pending, refreshedAt });
    } catch {
      if (mounted.current) setConflict({ ...pending, refreshFailed: true });
    } finally {
      if (mounted.current) onBusy(false);
    }
  }

  function confirm(whole?: ReviewChoice) {
    if (disabled || incomplete || (!whole && !valid && !review.count)) return;
    const decision = score === null
      ? review.decision(whole ?? (review.count ? undefined : 'primary'))
      : { score: Number(score) };
    void save(decision, item.updatedAt, whole);
  }

  async function save(decision: SpeedDecision, expectedUpdatedAt: string, whole?: ReviewChoice) {
    if (saving.current || locked) return;
    saving.current = true;
    setBase(item);
    onBusy(true);
    setError('');
    try {
      const updated = typeof decision === 'string'
        ? await api.resolveRecheck(item.id, { choice: decision, expectedUpdatedAt })
        : await api.patchResult(item.id, { ...decision, expectedUpdatedAt });
      if (!mounted.current) return;
      if (updated.id !== item.id || updated.submissionId !== item.submissionId) throw new Error('返回的答卷与当前学生不符');
      change(null);
      onBusy(false);
      onDirty(item.id, false);
      onSaved(updated);
    } catch (err) {
      if (!mounted.current) return;
      if ((err as { status?: number } | null)?.status === 409) {
        const message = err instanceof Error ? err.message : '本题暂时无法保存，请刷新核对。';
        await refresh({ decision, rejectedAt: expectedUpdatedAt, message });
        return;
      }
      onBusy(false);
      setRetryChoice(whole);
      setError(err instanceof Error ? err.message : '请检查网络连接');
    } finally {
      saving.current = false;
    }
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (ignoreSpeedGraderKey(event) || disabled) return;
      if (event.key === 'Enter' || event.key === ' ') {
        if (event.target instanceof Element && event.target.closest('button,summary,a')) return;
        event.preventDefault();
        confirm(retryChoice);
      } else if (/^[1-9]$/.test(event.key) && Number(event.key) <= item.maxScore && !review.count) {
        event.preventDefault();
        change(event.key);
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  return (
    <aside className="flex min-h-0 flex-col border-[var(--border-default)] bg-[var(--bg-subtle)] sm:border-l">
      <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
        <div ref={conflictPanel} tabIndex={-1} className="outline-none empty:hidden">
          <CollapseMotion open={!!conflict} triggerRef={input}>
            {conflict && <SpeedGraderConflict base={item} latest={latest} conflict={conflict} blocked={blocked} />}
          </CollapseMotion>
        </div>
        <label className={cn('flex items-center gap-2 text-sm font-medium', conflict && score === null && 'hidden')}>
          {conflict ? '草稿得分' : '得分'}
          <Input
            ref={input}
            type="number"
            aria-label="本题得分"
            className="w-24 text-lg tabular-nums"
            min={0}
            max={item.maxScore}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                confirm(retryChoice);
              }
            }}
            step="0.01"
            value={value}
            disabled={disabled || !!review.count}
            onChange={(e) => change(e.target.value)}
          />
          / {formatScore(item.maxScore)} 分
        </label>
        {!conflict && (
          <>
            <div className="flex gap-2">
              <Button disabled={disabled || !!review.count} onClick={() => change(String(item.maxScore))}>满分</Button>
              <Button disabled={disabled || !!review.count} onClick={() => change('0')}>零分</Button>
              {dirty && <Button disabled={locked} variant="ghost" onClick={() => change(null)}>还原</Button>}
            </div>
            {!valid && <p className="text-xs">请输入 0 至 {formatScore(item.maxScore)} 分</p>}
            <ReviewDisputes item={item} review={review} disabled={disabled || score !== null} focus={null} onResolve={confirm} />
            {item.comment && <div className="text-sm text-[var(--ink-secondary)]"><MathText text={item.comment} /></div>}
          </>
        )}
      </div>
      <div className="space-y-2 border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-4 text-xs">
        {error && <p role="alert">保存失败：{error}。请重试</p>}
        {conflict ? (
          <>
            <Button className="w-full" disabled={locked} onClick={() => change(null)}>
              {latest ? '采用服务器最新结果' : '放弃草稿'}
            </Button>
            {latest && !blocked ? (
              <Button className="w-full" variant="primary" loading={locked} onClick={() => void save(conflict.decision, latest.updatedAt)}>
                确认复核并覆盖保存
              </Button>
            ) : (
              <Button className="w-full" loading={locked} onClick={() => void refresh(conflict)}>刷新最新裁定</Button>
            )}
          </>
        ) : (
          <>
            <Button
              variant="primary"
              className="w-full"
              loading={locked}
              disabled={disabled || incomplete || (!valid && !review.count && !retryChoice)}
              onClick={() => confirm(retryChoice)}
            >
              {error ? '重试保存' : '确认并下一位'}
            </Button>
            <p className="text-center text-[var(--ink-muted)]">1–9 赋分 · Enter / 空格确认 · ← → 切换</p>
          </>
        )}
      </div>
    </aside>
  );
}
