import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Camera, Check, Pause, PencilLine, X } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { ModalDialog } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { resultPosition } from '../batches/resultPosition';
import { masteryChoices, masteryLabels, points, reason, primary, type Decision } from './decision';
import { initialDraft, visibleActions, type Change, type Draft, type ReviewAction } from './draft';
import { EvidenceViewer, InkDetail, type ImageState } from './EvidenceViewer';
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

export function DecisionPanel({ task, classId, batchTitle, draft, change, conflict, paused, busy, onPause, onDecide }: Props) {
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
    queryKey: ['classes', 'review', classId], queryFn: api.listClasses, enabled: canCheckPaper && Boolean(classId),
  });
  const group = classId ? classes.data?.find((item) => item.id === classId)?.name ?? '班级 ' + classId
    : batchTitle || '自由批改';
  const mastery = result.maxScore === 0;
  const basis = points(result);
  const actions = visibleActions(result, draft, enabled || (unlocked && paper));
  const adjusting = draft.mode === 'adjust';
  const editing = adjusting || draft.mode === 'manual';
  const manualParts = draft.mode === 'manual' && Boolean(result.partResults?.length);
  const expanded = draft.mode === 'alternatives';
  const canAdjust = enabled && basis.length > 0;
  const prompt = mastery ? '这道题掌握得怎么样？' : result.reviewPrompt ||
    (primary(result) ? `同意初审给 ${result.score} 分吗？` : '这份作答应得几分？');
  const message = `${submission.label}，请补拍「第 ${result.questionNo} 题」所在的第 ${result.page} 页，保留完整题号、解题过程和答案。`;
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
      else if (key === 'escape' && expanded) reset();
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

  return <>
    <EvidenceViewer task={task} draft={draft} change={change} state={imageState} onPage={(page) => {
      if (paperVersion) reset(page);
      else change({ page });
    }} onState={(state) => {
      if (paperVersion) reset();
      setImageState(state);
    }} />
    <aside className="review-decision">
      <div className="review-between"><span className="review-risk">{task.kind}</span>
        <span>第 {result.questionNo} 题　/　{mastery ? '掌握情况' : result.maxScore + ' 分'}</span>
      </div>
      <h2>{missing ? '请核对缺失页面' : canCheckPaper ? '电子原卷加载失败' : prompt}</h2>
      {!mastery && result.reviewPrompt && primary(result) && !missing && !failed && <p>同意初审给 {result.score} 分吗？</p>}
      {reason(result) && <MathText className="review-reason" text={reason(result)} />}
      <div className="review-compare">
        <div><small>AI 初审</small><b>{mastery ? masteryLabels[result.verdict] : result.score == null ? '待定' : result.score + ' 分'}</b>
          <MathText text={result.primaryReading || result.studentAnswerLatex || result.comment} /></div>
        <div><small>独立复核</small><b>{mastery ? masteryLabels[result.recheck?.verdict ?? 'review'] : result.recheck?.score == null ? '待定' : result.recheck.score + ' 分'}</b>
          <MathText text={result.recheckReading || result.recheck?.comment || result.recheck?.issues?.[0]} emptyFallback="暂无独立复核意见" /></div>
      </div>
      {onTarget && ready && <section>
        <h3>原始笔迹</h3>
        <div className="review-ink"><InkDetail key={draft.page} task={task} page={draft.page} /></div>
      </section>}
      {canCheckPaper && <section className="review-form">
        <h3>对照纸质原卷手判</h3>
        <label className="mt-2 flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 shrink-0" style={{ width: 16, height: 16, marginLeft: 0 }} checked={paper} disabled={!unlocked} onChange={(event) => confirmPaper(event.target.checked)} />
          <span>电子图暂不可用，我已核对纸质原卷上的班级、学生、页码和题号
            <strong className="block break-all">{group} · {submission.label} · 第 {draft.page} 页 · 第 {result.questionNo} 题</strong>
          </span>
        </label>
      </section>}
      {mastery ? result.partResults?.map((part, index) =>
        <div className="review-point" key={part.partId || part.partNo}>
          <MathText text={part.partNo} /><i />
          {manualParts ? <select aria-label={part.partNo + ' 掌握情况'} value={draft.values[index] || 'review'}
            disabled={!unlocked || (!ready && !paper)}
            onChange={event => change({ index, value: event.target.value })}>
            <option disabled value="review">请选择</option>
            {[...masteryChoices, 'blank' as const].map(choice =>
              <option key={choice} value={choice}>{masteryLabels[choice]}</option>)}
          </select> : masteryLabels[part.verdict]}
        </div>) : basis.length === 0 ? <p>暂无分步依据 · 整题 {result.maxScore} 分</p> : <section>
        <div className="review-between">
          <h3>{adjusting || manualParts ? '调整采分点' : '评分依据'}</h3>
          {!editing && <button disabled={!canAdjust} onClick={() => change({ mode: 'adjust' })}>
            <PencilLine />逐项调分
          </button>}
        </div>
        {basis.map((point, index) => <div key={index} className="review-point">
          <MathText text={point.label} /><i />
          <span>{adjusting || manualParts ? <input aria-label={point.label} type="number" step={manualParts ? '0.01' : '0.5'} min={0} max={point.max}
            disabled={busy || !onTarget || (!ready && !paper)} value={draft.values[index]} onChange={(e) => change({ index, value: e.target.value })} />
            : point.score ?? '—'} / {point.max} 分</span>
        </div>)}
      </section>}
      {paused ? <button className="primary" disabled={busy} onClick={() => onPause()}>恢复复核 · {paused}</button>
      : missing ? <p>缺页待补拍，请补传后重新批改。</p>
      : !onTarget ? <p>请返回第 {result.page} 页核对笔迹后提交。</p>
      : !ready && !paper ? <p>{failed ? '请重试加载或核对纸质原卷后手动给分。' : '原卷加载完成后可判分。'}</p>
      : <>
        {editing && <section className="review-form">
          {!mastery && !adjusting && <label>手填得分
            <input type="number" min={0} max={result.maxScore} step="0.01" disabled={busy} value={draft.score}
              onChange={(e) => change({ score: e.target.value })} /> / {result.maxScore} 分
          </label>}
          <textarea disabled={busy} aria-label="评语" placeholder="填写评语（可选）" value={draft.comment}
            onChange={(e) => change({ comment: e.target.value })} />
          <div>{['过程完整', '注意符号', '补全推导', '核对单位'].map((note) =>
            <button disabled={busy} key={note} onClick={() => change({ comment: [draft.comment, note].filter(Boolean).join('。') })}>{note}</button>)}</div>
          {!actions.length && !busy && !conflict && <p role="alert">{mastery ? '请选择各小问的掌握情况。' : adjusting ? '请按 0.5 分步进填写各项，合计不得超过满分。'
            : result.partResults?.length ? '请核对各小问得分，合计须与手填分相同。' : '请填写有效分数，最多两位小数。'}</p>}
        </section>}
        <div className="review-actions">
          {actions.map((action) => <button key={action.key || action.label} className={action.key === 'y' || editing ? 'primary' : ''}
            onClick={() => run(action)}>
            {action.key === 'y' && !mastery && <Check />}{action.key === 'n' && <X />}
            {paper && !mastery ? '确认并提交纸质原卷手判' : expanded ? <MathText text={action.label} /> : action.label}{action.key && <kbd>{action.key.toUpperCase()}</kbd>}
          </button>)}
          {draft.mode !== 'simple' && <button disabled={busy} onClick={() => reset()}>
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
