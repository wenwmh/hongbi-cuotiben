import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MathText } from '@/components/MathText';
import { ModalDialog } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { resultPosition } from '../batches/resultPosition';
import { ManualDecisionForm } from './ManualDecisionForm';
import { WorkbenchActionList } from './ReviewCandidateCards';
import { ReviewComparison, RetryRecheck } from './ReviewComparison';
import { hasDistinctCandidateReadings, masteryLabels, points, primary, type Decision, type ReviewResult } from './decision';
import { initialDraft, visibleActions, type Change, type Draft, type ReviewAction } from './draft';
import { EvidenceViewer, type ImageState } from './EvidenceViewer';
import type { Task } from './useReviewSnapshot';

interface Props {
  task: Task;
  classId?: string | null;
  batchTitle?: string;
  draft: Draft;
  change: (update: Change) => void;
  conflict: boolean;
  busy: boolean;
  paused?: string;
  onPause: (mode?: '暂挂' | '待补拍') => void;
  onDecide: (decision: Decision) => void;
}

function buildCompositeDisputeBrief(result: ReviewResult): { settledText?: string; reasonText?: string } | null {
  const parts = result.partResults;
  if (!parts || parts.length < 2 || result.recheck) return null;
  const settled: string[] = [];
  const uncertainNotes: string[] = [];
  for (const p of parts) {
    const isUncertain =
      p.score == null ||
      p.verdict === 'review' ||
      p.verdict === 'partial' ||
      (p.maxScore > 0 && p.score > 0 && p.score < p.maxScore);
    if (isUncertain) {
      const note = p.comment?.trim();
      if (note) uncertainNotes.push(`${p.partNo}：${note}`);
    } else {
      const status = p.maxScore > 0 ? `${p.score}/${p.maxScore}` : masteryLabels[p.verdict];
      settled.push(`${p.partNo} ${status}`);
    }
  }
  if (!settled.length && !uncertainNotes.length) return null;
  return {
    settledText: settled.length > 0 ? `已定：${settled.join('、')}` : undefined,
    reasonText: uncertainNotes.join('；') || undefined,
  };
}

export function DecisionPanel({
  task,
  classId,
  batchTitle,
  draft,
  change,
  conflict,
  paused,
  busy,
  onPause,
  onDecide,
}: Props) {
  const { result, submission } = task;
  const position = resultPosition(result, submission.pageCount);
  const [imageState, setImageState] = useState<ImageState>('loading');
  const [paperVersion, setPaperVersion] = useState<string>();
  const [request, setRequest] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const ready = imageState === 'ready';
  const failed = imageState === 'failed';
  const onTarget = position.pages.includes(draft.page);
  const missing = task.kind === '缺页待补拍';
  const eligible = onTarget && !missing && !paused;
  const unlocked = eligible && !busy && !conflict;
  const enabled = unlocked && ready;
  const canCheckPaper = eligible && failed;
  const paper = canCheckPaper && !conflict && draft.mode === 'manual' && Boolean(paperVersion) && paperVersion === result.updatedAt;
  const classes = useQuery({
    queryKey: ['classes', 'review', classId],
    queryFn: api.listClasses,
    enabled: canCheckPaper && Boolean(classId),
  });
  const group = classId
    ? classes.data?.find((item) => item.id === classId)?.name ?? '班级 ' + classId
    : batchTitle || '自由批改';
  const mastery = result.maxScore === 0;
  const basis = points(result);
  const actions = visibleActions(result, draft, enabled || (unlocked && paper));
  const editing = draft.mode === 'adjust' || draft.mode === 'manual';
  const canAdjust = enabled && basis.length > 0;
  const preferred = result.reviewCandidates?.[0];
  const prompt =
    result.reviewPrompt ||
    (mastery
      ? '请选择本题的掌握情况'
      : preferred
        ? `请选择本题判分方案（初审建议 ${preferred.earnedScore} 分）`
        : primary(result)
          ? `同意给 ${result.score} 分吗？`
          : '这份作答应得几分？');
  const message = `${submission.label}，请补拍「第 ${result.questionNo} 题」所在的第 ${result.page} 页，保留完整题号、解题过程和答案。`;
  const brief = !missing && !canCheckPaper ? buildCompositeDisputeBrief(result) : null;

  function run(action: ReviewAction) {
    if (paper && unlocked && action.decision && 'patch' in action.decision && !action.key) {
      onDecide({ patch: { ...action.decision.patch, reviewSource: 'paper_override', reviewPage: draft.page } });
      return;
    }
    if (!enabled) return;
    if (action.mode) change({ mode: action.mode });
    if (action.decision) onDecide(action.decision);
  }

  function reset(page = draft.page) {
    setPaperVersion(undefined);
    change({ ...initialDraft(result, page), reference: draft.reference, lens: draft.lens, zoom: draft.zoom });
  }

  function confirmPaper(checked: boolean) {
    if (!unlocked || !canCheckPaper) return;
    if (!checked) {
      reset();
      return;
    }
    setPaperVersion(result.updatedAt);
    change({ mode: 'manual', score: '', values: draft.values.map(() => '') });
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (busy || shouldIgnoreGlobalShortcut(event) || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'r') change({ reference: !draft.reference });
      else if (key === 'l') change({ lens: !draft.lens });
      else if (key === 'escape' && draft.mode !== 'simple') reset();
      else if (key === 'm' && enabled && !editing) change({ mode: 'manual' });
      else if (key === 's' && !editing && !paused) onPause('暂挂');
      else {
        if (!enabled || event.repeat) return;
        const action = actions.find((item) => item.key && item.key === key);
        if (!action) return;
        run(action);
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  const existingComments = [
    result.comment,
    result.recheck?.comment,
    ...(result.partResults ?? []).map((p) => p.comment),
  ];

  return (
    <>
      <EvidenceViewer
        task={task}
        draft={draft}
        change={change}
        state={imageState}
        onPage={(page) => (paperVersion ? reset(page) : change({ page }))}
        onState={(state) => {
          if (paperVersion) reset();
          setImageState(state);
        }}
      />
      <aside className="review-decision">
        <div className="review-meta-head">
          <span>
            第 {result.questionNo} 题　·　{task.kind}
          </span>
          <span className="font-mono">{mastery ? '掌握情况' : `满分 ${result.maxScore} 分`}</span>
        </div>

        <div className="space-y-1.5">
          <h2>
            <MathText text={missing ? result.reviewPrompt ?? '请核对缺失页面' : canCheckPaper ? '电子原卷加载失败' : prompt} />
          </h2>
          {brief && (
            <div className="review-dispute-brief">
              {brief.settledText && <span className="review-settled-note">{brief.settledText}</span>}
              {brief.reasonText && (
                <p className="line-clamp-3">
                  <MathText text={brief.reasonText} />
                </p>
              )}
            </div>
          )}
        </div>

        <div className="review-decision-zone">
          <ManualDecisionForm
            result={result}
            submissionLabel={submission.label}
            group={group}
            draft={draft}
            basis={basis}
            canCheckPaper={canCheckPaper}
            paper={paper}
            unlocked={unlocked}
            ready={ready}
            onTarget={onTarget}
            busy={busy}
            conflict={conflict}
            hasActions={actions.length > 0}
            onConfirmPaper={confirmPaper}
            onReset={() => reset()}
            change={change}
          />

          {paused ? (
            <button type="button" className="primary" disabled={busy} onClick={() => onPause()}>
              恢复复核 · {paused}
            </button>
          ) : missing ? (
            <p className="review-notice">缺页待补拍，请补传后重新批改。</p>
          ) : !onTarget ? (
            <p className="review-notice">请返回第 {result.page} 页核对笔迹后提交。</p>
          ) : !ready && !paper ? (
            <p className="review-notice">{failed ? '请重试加载或核对纸质原卷后手动给分。' : '正在加载原卷图像…'}</p>
          ) : (
            <WorkbenchActionList
              actions={actions}
              paperOverride={paper}
              mastery={mastery}
              editing={editing}
              readingDiff={hasDistinctCandidateReadings(result.reviewCandidates)}
              existingComments={existingComments}
              onRun={run}
            />
          )}

          {!paused && !editing && (
            <div className="review-secondary">
              {!mastery && basis.length > 0 && (
                <button type="button" disabled={!canAdjust} onClick={() => change({ mode: 'adjust' })}>
                  逐项调分
                </button>
              )}
              {!missing && (
                <button type="button" disabled={!enabled} onClick={() => change({ mode: 'manual' })}>
                  手动判分 <kbd>M</kbd>
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => setRequest(true)}>
                要求补拍
              </button>
              <button type="button" disabled={busy} onClick={() => onPause('暂挂')}>
                暂挂 <kbd>S</kbd>
              </button>
            </div>
          )}
        </div>

        <RetryRecheck item={result} disabled={busy || Boolean(paused) || conflict || editing} />
        <ReviewComparison
          item={result}
          basis={basis}
          showStepBasis={!editing && !result.recheck}
          hideCompositeParts={Boolean(brief)}
        />

        <ModalDialog
          open={request}
          onOpenChange={setRequest}
          title="要求补拍"
          description="复制后请自行发送给学生。此项将留在本次复核的待补拍队列。"
        >
          <p className="select-text">{message}</p>
          {copyError && <p role="alert">请手动复制上方内容。</p>}
          <button
            type="button"
            className="desk-primary mt-4"
            onClick={async () => {
              try {
                if (!copyError) await navigator.clipboard.writeText(message);
                setRequest(false);
                onPause('待补拍');
              } catch {
                setCopyError(true);
              }
            }}
          >
            {copyError ? '已手动复制，标记待补拍' : '复制请求并标记待补拍'}
          </button>
        </ModalDialog>
      </aside>
    </>
  );
}
