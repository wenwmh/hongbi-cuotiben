import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { QuestionResult, SubmissionDetail } from '@hongbi/schema';
import { Button, cn } from '@/components/ui/primitives';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { formatQuestionHeading, formatScore } from '@/lib/format';
import { requiresReview } from './CompactReviewEvidence';
import {
  findSameQuestionNeighbors,
  isSameQuestionIssue,
  type SameQuestionEntry,
  type SameQuestionScope,
} from './SameQuestionNav';
import { ConsensusGroupBar } from './ConsensusGroupBar';
import { SpeedGraderEvidence } from './SpeedGraderEvidence';
import { ignoreSpeedGraderKey, SpeedGraderDecision } from './SpeedGraderDecision';

interface Props {
  batchId?: string;
  questionNo: string;
  paperQuestionId?: string | null;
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

export function SameQuestionSpeedGrader(props: Props) {
  const { submissionId, submission, onJump, onExit, onDirty } = props;
  const [entries, setEntries] = useState(props.entries);
  const [scope, setScope] = useState<SameQuestionScope>(() =>
    entries.some((entry) => entry.submissionId === submissionId && isSameQuestionIssue(entry))
      ? props.initialScope
      : 'all',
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
      ...entry,
      score: updated.score,
      maxScore: updated.maxScore,
      verdict: updated.verdict,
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
      if (ignoreSpeedGraderKey(event)) return;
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
        if (event.detail && event.target instanceof Element && event.target.closest('button')) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2">
        <Button disabled={busy} onClick={() => guard(() => onExit(current))}>按生精审</Button>
        <h1 className="font-serif font-semibold">同题快判 · {formatQuestionHeading(props.questionNo)}</h1>
        <span className="text-sm">{current.label}</span>
        <span role="status" className="ml-auto text-xs">{blocked ? '请先确认改分或还原草稿' : notice}</span>
      </header>
      <ConsensusGroupBar
        batchId={props.batchId}
        questionNo={props.questionNo}
        paperQuestionId={props.paperQuestionId}
        entries={entries}
        defaultScore={current.score}
        maxScore={current.maxScore}
        disabled={busy || Boolean(dirty.current)}
        onResolved={(resolvedIds, score, verdict) => {
          const idSet = new Set(resolvedIds);
          setEntries((rows) => rows.map((entry) => (idSet.has(entry.resultId)
            ? { ...entry, score, verdict, status: 'ok', confirmed: true }
            : entry)));
        }}
      />
      <div className="grid min-h-0 flex-1 grid-rows-[minmax(200px,1fr)_auto] overflow-auto sm:grid-cols-[minmax(0,1fr)_minmax(320px,32%)] sm:grid-rows-1">
        {!activeList.includes(current) ? (
          <p className="col-span-full m-auto p-5 text-sm">请选择其他学生或切换到全部</p>
        ) : item && canEdit ? (
          <>
            <SpeedGraderEvidence key={item.id} item={item} pages={submission.pageCount} />
            <SpeedGraderDecision
              key={`${submissionId}:${props.questionNo}:${item.id}`}
              result={item}
              locked={busy}
              onBusy={setBusy}
              onSaved={save}
              onSync={syncEntry}
              refreshConflict={props.refreshConflict}
              onDirty={trackDirty}
            />
          </>
        ) : (
          <div className="col-span-full m-auto p-5 text-sm">
            {props.failed || submission ? <Button onClick={props.retry}>当前作答暂不可用，点击重试</Button> : '正在读取作答…'}
          </div>
        )}
      </div>
      <footer className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
          {(['all', 'issues'] as const).map((value) => (
            <Button
              key={value}
              size="sm"
              aria-pressed={scope === value}
              disabled={busy}
              className="aria-pressed:border-[var(--brand)] aria-pressed:text-[var(--brand)]"
              onClick={() => guard(() => {
                setScope(value);
                if (value === 'issues' && !isSameQuestionIssue(current)) {
                  const first = entries.find(isSameQuestionIssue);
                  if (first) onJump(first);
                }
              })}
            >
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
              <button
                key={entry.resultId}
                ref={active ? card : null}
                aria-current={active ? 'true' : undefined}
                disabled={busy}
                onClick={() => entry !== current && guard(() => onJump(entry))}
                className={cn(
                  'w-28 shrink-0 cursor-pointer rounded-[4px] border px-2.5 py-2 text-left text-xs transition-colors duration-150',
                  active ? 'border-[var(--brand)] bg-[var(--bg-subtle)] ring-1 ring-inset ring-[var(--brand)]'
                    : 'border-[var(--border-default)] hover:border-[var(--brand)]',
                )}
              >
                <span className="block truncate font-medium">{entry.label}</span>
                <span className="mt-1 flex items-center gap-1 tabular-nums">
                  <span style={{ color }}>● {label}</span>
                  {entry.confirmed && <span className="text-[12px] text-[var(--ink-muted)]">已核</span>}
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
