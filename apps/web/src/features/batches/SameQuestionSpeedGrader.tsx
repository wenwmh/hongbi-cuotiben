import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { QuestionResult, SubmissionDetail } from '@hongbi/schema';
import { MathText } from '@/components/MathText';
import { CollapseMotion } from '@/components/ui/motion';
import { Button, cn, Input } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { isEditableShortcutTarget, shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import {
  classifyObjectiveQuestion, requiresReview, ReviewDisputes, shouldDeferAnswerSlice,
  useReviewChoices, type ReviewChoice,
} from './CompactReviewEvidence';
import {
  findSameQuestionNeighbors, isSameQuestionIssue, type SameQuestionEntry, type SameQuestionScope,
} from './SameQuestionNav';
import { overwriteBlock, SpeedGraderConflict, type Conflict, type SpeedDecision } from './SpeedGraderConflict';

interface Props {
  questionNo: string;
  entries: SameQuestionEntry[];
  submissionId: string;
  submission?: SubmissionDetail;
  failed: boolean;
  retry: () => void;
  refreshConflict: (resultId: string) => Promise<string>;
  initialScope: SameQuestionScope;
  onJump: (entry: SameQuestionEntry) => void;
  onExit: (entry: SameQuestionEntry) => void;
  onDirty: (id: string, dirty: boolean) => void;
  onSaved: (updated: QuestionResult) => void;
}

function mark(entry: SameQuestionEntry) {
  if (entry.status !== 'ok' || entry.verdict === 'review' || entry.score === null) {
    return ['待核', 'var(--verdict-review)'];
  }
  if (entry.verdict === 'correct') return ['对', 'var(--verdict-correct)'];
  if (entry.verdict === 'partial') return ['半', 'var(--verdict-review)'];
  return ['错', 'var(--verdict-wrong)'];
}

function Evidence({ item, pages }: { item: EnrichedSubmissionResult; pages: number }) {
  const [page, setPage] = useState<number | null>(null);
  const [broken, setBroken] = useState(false);
  const objective = classifyObjectiveQuestion(item);
  const choice = objective.isChoice && shouldDeferAnswerSlice(item, objective);
  const slice = item.answerSliceKey || item.answerRegions?.length;
  const answer = item.selectedOption || item.studentAnswerLatex || item.studentSteps?.join('\n');
  const reference = item.paperQuestion?.answerLatex || item.draftQuestion?.answerLatex;
  const firstPage = Math.min(pages, Math.max(1, item.answerRegions?.[0]?.page || item.page || 1));
  return (
    <section className="min-w-0 overflow-auto bg-white p-4 sm:p-6" aria-label="本题作答证据">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-semibold">{page ? '原卷第 ' + page + ' 页' : '学生作答'}</span>
        {pages > 0 && (
          <div className="flex gap-1">
            {page && <>
              <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
              <Button size="sm" disabled={page === pages} onClick={() => setPage(page + 1)}>下一页</Button>
            </>}
            <Button size="sm" onClick={() => setPage(page ? null : firstPage)}>
              {page ? '返回作答' : '对照原卷整页'}
            </Button>
          </div>
        )}
      </div>
      {page ? (
        <img key={page} className="w-full" src={api.submissionPageUrl(item.submissionId, page, 'full')} alt={`原卷第 ${page} 页`} />
      ) : (
        <div className="space-y-5">
          {choice && <div className="font-serif text-6xl font-semibold text-[var(--brand)]"><MathText text={answer || '未作答'} /></div>}
          {slice && !broken && (
            <img className="w-full object-contain" alt="原卷作答切片" onError={() => setBroken(true)}
              src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })} />
          )}
          {broken && <p role="alert">切片加载失败，请对照原卷整页</p>}
          {!choice && <div className="text-xl"><MathText text={answer || (slice ? '' : '暂无作答记录')} /></div>}
          {reference && <div className="border-t border-[var(--border-default)] pt-4 text-sm">参考答案　<MathText text={reference} /></div>}
        </div>
      )}
    </section>
  );
}

function Decision({
  result, onDirty, onSaved, onBusy, locked, refreshConflict, onSync,
}: Pick<Props, 'onDirty' | 'onSaved' | 'refreshConflict'> & {
  result: EnrichedSubmissionResult;
  onSync: (latest: QuestionResult) => void;
  locked: boolean;
  onBusy: (busy: boolean) => void;
}) {
  // 编辑期间固定草稿的基准版本，后台刷新不能重置选择或替换 expectedUpdatedAt。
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
  // 等缓存通知到达后才允许操作。对比、采用和覆盖共用当前渲染的同一版裁定。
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
      if (ignoreKey(event) || disabled) return;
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
          <Input ref={input} type="number" aria-label="本题得分" className="w-24 text-lg tabular-nums" min={0} max={item.maxScore}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                confirm(retryChoice);
              }
            }}
            step="0.01" value={value} disabled={disabled || !!review.count} onChange={(e) => change(e.target.value)} />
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
            <ReviewDisputes item={item} review={review} disabled={disabled || score !== null} focus={null}
              onResolve={confirm} />
            {item.comment && <div className="text-sm text-[var(--ink-secondary)]"><MathText text={item.comment} /></div>}
          </>
        )}
      </div>
      <div className="space-y-2 border-t border-[var(--border-default)] bg-white p-4 text-xs">
        {error && <p role="alert">保存失败：{error}。请重试</p>}
        {conflict ? (
          <>
            <Button className="w-full" disabled={locked} onClick={() => change(null)}>
              {latest ? '采用服务器最新结果' : '放弃草稿'}
            </Button>
            {latest && !blocked ? (
              <Button className="w-full" variant="primary" loading={locked}
                onClick={() => void save(conflict.decision, latest.updatedAt)}>
                确认复核并覆盖保存
              </Button>
            ) : (
              <Button className="w-full" loading={locked} onClick={() => void refresh(conflict)}>刷新最新裁定</Button>
            )}
          </>
        ) : (
          <>
            <Button variant="primary" className="w-full" loading={locked}
              disabled={disabled || incomplete || (!valid && !review.count && !retryChoice)}
              onClick={() => confirm(retryChoice)}>
              {error ? '重试保存' : '确认并下一位'}
            </Button>
            <p className="text-center text-[var(--ink-muted)]">1–9 赋分 · Enter / 空格确认 · ← → 切换</p>
          </>
        )}
      </div>
    </aside>
  );
}

function ignoreKey(event: KeyboardEvent) {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    shouldIgnoreGlobalShortcut(event) || isEditableShortcutTarget(document.activeElement);
}

export function SameQuestionSpeedGrader(props: Props) {
  const { submissionId, submission, onJump, onExit, onDirty } = props;
  const [entries, setEntries] = useState(props.entries);
  const [scope, setScope] = useState<SameQuestionScope>(() =>
    entries.some((entry) => entry.submissionId === submissionId && isSameQuestionIssue(entry))
      ? props.initialScope : 'all',
  );
  const [busy, setBusy] = useState(false);
  const [refreshedId, setRefreshedId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [blocked, setBlocked] = useState(false);
  const dirty = useRef<string | null>(null);
  const card = useRef<HTMLButtonElement>(null);
  const current = entries.find((entry) => entry.submissionId === submissionId)!;
  const item: EnrichedSubmissionResult | undefined = submission?.results.find(
    (r) => r.id === current.resultId && r.submissionId === submissionId,
  );
  // 刷新后即使当前卷已满分，也留在原位供教师核对，切生后再按筛选范围移出。
  const pinCurrent = scope === 'issues' && refreshedId === current.resultId && !isSameQuestionIssue(current);
  const { activeList, prev, next } = pinCurrent
    ? findSameQuestionNeighbors(entries.filter((entry) => entry === current || isSameQuestionIssue(entry)), submissionId, 'all')
    : findSameQuestionNeighbors(entries, submissionId, scope);
  const remaining = activeList.filter((entry) => !entry.confirmed);
  const trackDirty = useCallback((id: string, changed: boolean) => {
    dirty.current = changed ? id : null;
    if (!changed) setBlocked(false);
    onDirty(id, changed);
  }, [onDirty]);
  const canEdit = submission && (dirty.current === current.resultId || (submission.status === 'done' && !props.failed));
  useLayoutEffect(() => {
    card.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [submissionId, scope]);

  function guard(action: () => void) {
    if (busy) return;
    if (dirty.current) {
      setBlocked(true);
      return;
    }
    setNotice('');
    action();
  }

  const syncEntry = useCallback((updated: QuestionResult, saved = false) => {
    const needsReview = requiresReview(updated) || updated.verdict === 'review' || updated.score === null;
    setRefreshedId(saved ? null : updated.id);
    setEntries((rows) => rows.map((entry) => entry.resultId === updated.id ? {
      ...entry, score: updated.score, maxScore: updated.maxScore, verdict: updated.verdict,
      confirmed: !needsReview && (saved || (updated.status === 'ok' && updated.teacherOverridden)),
      status: needsReview ? 'needs_review' : updated.status,
    } : entry));
    return needsReview;
  }, []);

  function save(updated: QuestionResult) {
    props.onSaved(updated);
    const needsReview = syncEntry(updated, true);
    if (needsReview) {
      setNotice('仍需人工核对，请继续判分');
      return;
    }
    const index = activeList.indexOf(current);
    const target = activeList.slice(index + 1).find((entry) => !entry.confirmed)
      ?? remaining.find((entry) => entry !== current);
    setNotice(target ? '' : '当前范围已核清');
    if (target) onJump(target);
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (ignoreKey(event)) return;
      const target = event.key === 'ArrowLeft' ? prev : event.key === 'ArrowRight' ? next : null;
      if (target) {
        event.preventDefault();
        guard(() => onJump(target));
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  return (
    <div
      data-slot="same-question-speed-grader"
      tabIndex={-1}
      className="flex h-full min-w-0 flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)] outline-none"
      onClickCapture={(event) => {
        // 鼠标点选后把快捷键交回面板，键盘 Tab 聚焦的按钮仍保留原生激活行为。
        if (event.detail && event.target instanceof Element && event.target.closest('button')) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-[var(--border-default)] bg-white px-4 py-2">
        <Button disabled={busy} onClick={() => guard(() => onExit(current))}>按生精审</Button>
        <h1 className="font-serif font-semibold">同题快判 · {formatQuestionHeading(props.questionNo)}</h1>
        <span className="text-sm">{current.label}</span>
        <span role="status" className="ml-auto text-xs">{blocked ? '请先确认改分或还原草稿' : notice}</span>
      </header>
      <div className="grid min-h-0 flex-1 grid-rows-[minmax(200px,1fr)_auto] overflow-auto sm:grid-cols-[minmax(0,1fr)_minmax(320px,32%)] sm:grid-rows-1">
        {!activeList.includes(current) ? (
          <p className="col-span-full m-auto p-5 text-sm">请选择其他学生或切换到全部</p>
        ) : item && canEdit ? (
          <>
            <Evidence key={item.id} item={item} pages={submission.pageCount} />
            <Decision key={`${submissionId}:${props.questionNo}:${item.id}`} result={item} locked={busy} onBusy={setBusy}
              onSaved={save} onSync={syncEntry} refreshConflict={props.refreshConflict} onDirty={trackDirty} />
          </>
        ) : (
          <div className="col-span-full m-auto p-5 text-sm">
            {props.failed || submission ? <Button onClick={props.retry}>当前作答暂不可用，点击重试</Button> : '正在读取作答…'}
          </div>
        )}
      </div>
      <footer className="border-t border-[var(--border-default)] bg-white px-4 py-3">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
          {(['all', 'issues'] as const).map((value) => (
            <Button key={value} size="sm" aria-pressed={scope === value} disabled={busy}
              className="aria-pressed:border-[var(--brand)] aria-pressed:text-[var(--brand)]"
              onClick={() => guard(() => {
                setScope(value);
                if (value === 'issues' && !isSameQuestionIssue(current)) {
                  const first = entries.find(isSameQuestionIssue);
                  if (first) onJump(first);
                }
              })}>
              {value === 'all' ? '全部' : '仅存疑与失分'}
            </Button>
          ))}
          <span className="ml-auto tabular-nums">剩余 {remaining.length} / {activeList.length} 位</span>
        </div>
        <nav aria-label="同题学生胶片带" className="flex gap-2 overflow-x-auto pb-1">
          {activeList.map((entry) => {
            const [label, color] = mark(entry);
            const active = entry === current;
            return (
              <button key={entry.resultId} ref={active ? card : null} aria-current={active ? 'true' : undefined}
                disabled={busy} onClick={() => entry !== current && guard(() => onJump(entry))}
                className={cn('w-28 shrink-0 cursor-pointer rounded-[4px] border px-2.5 py-2 text-left text-xs transition-colors duration-150',
                  active ? 'border-[var(--brand)] bg-[var(--bg-subtle)] ring-1 ring-inset ring-[var(--brand)]'
                    : 'border-[var(--border-default)] hover:border-[var(--brand)]')}>
                <span className="block truncate font-medium">{entry.label}</span>
                <span className="mt-1 flex items-center gap-1 tabular-nums">
                  <span style={{ color }}>● {label}</span>
                  {entry.confirmed && <span className="text-[10px] text-[var(--ink-muted)]">已核</span>}
                  <span className="ml-auto">{formatScore(entry.score)}/{formatScore(entry.maxScore)}</span>
                </span>
              </button>
            );
          })}
          {!activeList.length && <p className="py-3 text-sm">暂无存疑或失分作答</p>}
        </nav>
      </footer>
    </div>
  );
}
