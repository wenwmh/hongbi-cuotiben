import { useEffect, useState } from 'react';
import { Camera, Check, Pause, PencilLine, X } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { ModalDialog } from '@/components/ui/primitives';
import { shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { resultPosition } from '../batches/resultPosition';
import { points, reason, primary, type Decision } from './decision';
import { initialDraft, visibleActions, type Change, type Draft, type ReviewAction } from './draft';
import { EvidenceViewer, InkDetail } from './EvidenceViewer';
import type { Task } from './useReviewSnapshot';

interface Props {
  task: Task;
  draft: Draft;
  change: (update: Change) => void;
  conflict: boolean;
  busy: boolean;
  paused?: string;
  onPause: (mode?: '暂挂' | '待补拍') => void;
  onDecide: (decision: Decision) => void;
}

export function DecisionPanel({ task, draft, change, conflict, paused, busy, onPause, onDecide }: Props) {
  const { result, submission } = task;
  const position = resultPosition(result, submission.pageCount);
  const [loaded, setLoaded] = useState(0);
  const [request, setRequest] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const ready = loaded === draft.page;
  const onTarget = position.pages.includes(draft.page);
  const missing = task.kind === '缺页待补拍';
  const enabled = !busy && !conflict && !paused && ready && onTarget && !missing;
  const basis = points(result);
  const actions = visibleActions(result, draft, enabled);
  const adjusting = draft.mode === 'adjust';
  const editing = adjusting || draft.mode === 'manual';
  const manualParts = draft.mode === 'manual' && Boolean(result.partResults?.length);
  const expanded = draft.mode === 'alternatives';
  const canAdjust = enabled && basis.length > 0;
  const prompt = result.reviewPrompt ||
    (primary(result) ? `同意初审给 ${result.score} 分吗？` : '这份作答应得几分？');
  const message = `${submission.label}，请补拍「第 ${result.questionNo} 题」所在的第 ${result.page} 页，保留完整题号、解题过程和答案。`;
  function run(action: ReviewAction) {
    if (!enabled) return;
    if (action.mode) change({ mode: action.mode });
    if (action.decision) onDecide(action.decision);
  }
  function reset() {
    change({ ...initialDraft(result, draft.page), reference: draft.reference, lens: draft.lens, zoom: draft.zoom });
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (busy || shouldIgnoreGlobalShortcut(event) || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'r') change({ reference: !draft.reference });
      else if (key === 'l') change({ lens: !draft.lens });
      else if (key === 'escape' && expanded) reset();
      else if (key === 'm' && enabled && !editing) change({ mode: 'manual' });
      else if (key === 's' && !editing && !paused) onPause('暂挂');
      else {
        const action = actions.find((item) => item.key && item.key === key);
        if (!action) return;
        run(action);
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  return <>
    <EvidenceViewer task={task} draft={draft} change={change} ready={ready} onReady={setLoaded} />
    <aside className="review-decision">
      <div className="review-between"><span className="review-risk">{task.kind}</span>
        <span>第 {result.questionNo} 题　/　{result.maxScore} 分</span>
      </div>
      <h2>{missing ? '请核对缺失页面' : prompt}</h2>
      {result.reviewPrompt && primary(result) && !missing && <p>同意初审给 {result.score} 分吗？</p>}
      {reason(result) && <MathText className="review-reason" text={reason(result)} />}
      <div className="review-compare">
        <div><small>AI 初审</small><b>{result.score ?? '待定'}{result.score != null && ' 分'}</b>
          <MathText text={result.primaryReading || result.studentAnswerLatex || result.comment} /></div>
        <div><small>独立复核</small><b>{result.recheck?.score ?? '待定'}{result.recheck?.score != null && ' 分'}</b>
          <MathText text={result.recheckReading || result.recheck?.comment || result.recheck?.issues?.[0]} emptyFallback="暂无独立复核意见" /></div>
      </div>
      {onTarget && ready && <section>
        <h3>原始笔迹</h3>
        <div className="review-ink"><InkDetail key={draft.page} task={task} page={draft.page} /></div>
      </section>}
      {basis.length === 0 ? <p>暂无分步依据 · 整题 {result.maxScore} 分</p> : <section>
        <div className="review-between">
          <h3>{adjusting || manualParts ? '调整采分点' : '评分依据'}</h3>
          {!editing && <button disabled={!canAdjust} onClick={() => change({ mode: 'adjust' })}>
            <PencilLine />逐项调分
          </button>}
        </div>
        {basis.map((point, index) => <div key={index} className="review-point">
          <MathText text={point.label} /><i />
          <span>{adjusting || manualParts ? <input aria-label={point.label} type="number" step={manualParts ? '0.01' : '0.5'} min={0} max={point.max}
            disabled={busy} value={draft.values[index]} onChange={(e) => change({ index, value: e.target.value })} />
            : point.score ?? '—'} / {point.max} 分</span>
        </div>)}
      </section>}
      {paused ? <button className="primary" disabled={busy} onClick={() => onPause()}>恢复复核 · {paused}</button>
      : missing ? <p>缺页待补拍，请补传后重新批改。</p>
      : !onTarget ? <p>请返回第 {result.page} 页核对笔迹后提交。</p>
      : !ready ? <p>原卷加载完成后可判分。</p>
      : <>
        {editing && <section className="review-form">
          {!adjusting && <label>手填得分
            <input type="number" min={0} max={result.maxScore} step="0.01" disabled={busy} value={draft.score}
              onChange={(e) => change({ score: e.target.value })} /> / {result.maxScore} 分
          </label>}
          <textarea disabled={busy} aria-label="评语" placeholder="填写评语（可选）" value={draft.comment}
            onChange={(e) => change({ comment: e.target.value })} />
          <div>{['过程完整', '注意符号', '补全推导', '核对单位'].map((note) =>
            <button disabled={busy} key={note} onClick={() => change({ comment: [draft.comment, note].filter(Boolean).join('。') })}>{note}</button>)}</div>
          {!actions.length && !busy && !conflict && <p role="alert">{adjusting ? '请按 0.5 分步进填写各项，合计不得超过满分。'
            : result.partResults?.length ? '请核对各小问得分，合计须与手填分相同。' : '请填写有效分数，最多两位小数。'}</p>}
        </section>}
        <div className="review-actions">
          {actions.map((action) => <button key={action.key} className={action.key === 'y' || editing ? 'primary' : ''}
            onClick={() => run(action)}>
            {action.key === 'y' && <Check />}{action.key === 'n' && <X />}
            {expanded ? <MathText text={action.label} /> : action.label}{action.key && <kbd>{action.key.toUpperCase()}</kbd>}
          </button>)}
          {draft.mode !== 'simple' && <button disabled={busy} onClick={reset}>
            {editing ? '取消调整' : '收起判法'}{expanded && <kbd>Esc</kbd>}
          </button>}
        </div>
      </>}
      {!paused && !editing && <div className="review-secondary">
        {!missing && <button disabled={!enabled} onClick={() => change({ mode: 'manual' })}>手动判分 <kbd>M</kbd></button>}
        <button disabled={busy} onClick={() => setRequest(true)}><Camera />要求补拍</button>
        <button disabled={busy} onClick={() => onPause('暂挂')}><Pause />暂挂 <kbd>S</kbd></button>
      </div>}
      <ModalDialog open={request} onOpenChange={setRequest} title="要求补拍" description="复制后请自行发送给学生。此项将留在本次复核的待补拍队列。">
        <p className="select-text">{message}</p>
        {copyError && <p role="alert">请手动复制上方内容。</p>}
        <button type="button" className="desk-primary mt-4" onClick={async () => {
          try {
            if (!copyError) await navigator.clipboard.writeText(message);
            setRequest(false);
            onPause('待补拍');
          } catch { setCopyError(true); }
        }}>{copyError ? '已手动复制，标记待补拍' : '复制请求并标记待补拍'}</button>
      </ModalDialog>
    </aside>
  </>;
}
