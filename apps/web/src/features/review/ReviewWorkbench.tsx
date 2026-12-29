import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, ChevronRight, Keyboard, Undo2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { ModalDialog } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { shouldIgnoreGlobalShortcut } from '@/lib/shortcuts';
import { filters, pauseState, type Filter } from './decision';
import { ReportBlockers, reportGate } from './BatchReport';
import { DecisionPanel } from './DecisionPanel';
import { snapshotWarning, useDecisions } from './useDecisions';
import { useReviewDraft } from './useReviewDraft';
import { useReviewRoute } from './useReviewRoute';
import { useCanUndo, useReviewSnapshot, type Task } from './useReviewSnapshot';

export function ReviewWorkbench({ batchId }: { batchId: string }) {
  const route = useReviewRoute();
  const { tasks, batch, count, failed, loading, running, refresh } = useReviewSnapshot(batchId, route.student);
  const decisions = useDecisions(batchId);
  const [help, setHelp] = useState(false);
  const navigate = useNavigate();
  const client = useQueryClient();
  const gate = reportGate(batch);
  const report = useMutation({
    mutationFn: async () => {
      if (gate?.canGenerate !== false) await api.generateBatchSummary(batchId);
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['batch', batchId] });
      navigate('/batches/' + batchId + '?tab=stats');
    },
  });
  const busy = decisions.busy || report.isPending;
  const pauseOf = (item: Task) => item.result.reviewState ? pauseState(item.result) : decisions.pauses[item.result.id];
  function matches(item: Task, filter: Filter) {
    const pause = pauseOf(item);
    if (filter === '全部') return true;
    if (pause === '暂挂') return filter === '暂挂';
    return filter === (pause === '待补拍' ? '缺页待补拍' : item.kind);
  }
  const visible = tasks.filter((task) => matches(task, route.filter));
  const selected = visible.find((task) => task.result.id === route.selected)
    ?? visible.find((task) => !pauseOf(task)) ?? visible[0];
  const editor = useReviewDraft(selected, tasks);
  const { current, latest, blocker } = editor;
  const rejected = decisions.conflict && decisions.conflict.id === current?.result.id;
  const reassigned = editor.editing && latest && (latest.submission.studentId !== current?.submission.studentId
    || latest.submission.label !== current?.submission.label
    || latest.submission.renderedPageSetId !== current?.submission.renderedPageSetId);
  const conflict = Boolean(reassigned) || editor.changed || Boolean(editor.editing && rejected &&
    decisions.conflict?.version === current?.result.updatedAt);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const canUndo = useCanUndo(batch, decisions.undoTarget) && !busy;

  function discard() {
    editor.clear();
    decisions.clearConflict();
  }

  function undo() {
    if (!canUndo) return;
    if (editor.editing) setConfirmUndo(true);
    else decisions.undo((id) => route.select(id, '全部'));
  }

  function advance() {
    discard();
    const index = visible.findIndex((task) => task.result.id === current?.result.id);
    const order = [...visible.slice(index + 1), ...visible.slice(0, index)];
    const eligible = (task: Task) => task.result.id !== current?.result.id && !pauseOf(task);
    const local = order.find(eligible);
    const next = local ?? tasks.find(eligible) ?? order[0];
    route.select(next?.result.id, local ? route.filter : '全部');
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (shouldIgnoreGlobalShortcut(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() === 'z' && canUndo) {
        event.preventDefault();
        undo();
      }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  const complete = batch && gate?.canGenerate !== false && !decisions.busy && !count && !failed && !loading && !running && batch.submissions.length > 0
    && batch.submissions.every((submission) => submission.status === 'done');
  const error = decisions.error || report.error?.message || (!editor.editing && rejected && snapshotWarning);
  return <div className="review-work">
    <header className="review-top">
      <Link to={batch?.classId ? '/batches?classId=' + encodeURIComponent(batch.classId) : '/batches'}><ArrowLeft />返回案头</Link>
      <h1>人工复核台</h1>
      <Link className="review-batch" to={'/batches/' + batchId}>{batch?.title || '批次详情'}</Link>
      <SegmentedControl
        className="review-mode"
        aria-label="复核方式"
        value={route.student ? 'student' : 'question'}
        options={[
          { value: 'question', label: '同题跨卷', disabled: busy },
          { value: 'student', label: '按学生整卷', disabled: busy },
        ]}
        onValueChange={(value) => {
          const student = value === 'student';
          if (student !== route.student) route.select(current?.result.id, route.filter, student);
        }}
      />
      <span aria-live="polite">剩余 <b>{batch ? count : '—'}</b> 项</span>
      <button disabled={!canUndo} onClick={undo}><Undo2 />撤销 <kbd>Z</kbd></button>
      <button onClick={() => setHelp(true)}><Keyboard />快捷键</button>
    </header>
    {error && <p className="review-alert" role="alert">{error}</p>}
    {conflict && <div role="alert" className="review-alert flex flex-wrap items-center gap-2">
      <span>{snapshotWarning}</span>
      {reassigned && <span>答卷归属或原卷已更新，请放弃草稿后重新核对。</span>}
      {!latest && <span>当前题已离开待审队列或暂时无法同步。</span>}
      {latest && editor.changed && <span>最新得分为 {latest.result.score ?? '待定'} / {latest.result.maxScore} 分</span>}
      {editor.changed && latest && !editor.compatible && <span>采分点已变化，请保留所需内容后重新填写。</span>}
      {!reassigned && editor.compatible && latest && !pauseOf(latest) && latest.kind !== '缺页待补拍'
        ? <button disabled={busy} onClick={() => {
          editor.reconcile();
          decisions.clearConflict();
        }}>已核对，保留草稿</button>
        : <button disabled={busy} onClick={refresh}>重新同步</button>}
      <button disabled={busy} onClick={discard}>放弃草稿</button>
    </div>}
    {current && editor.draft ? <div className="review-body">
      <aside className="review-queue">
        <h2>待审队列</h2>
        <div className="review-filters">
          {filters.map((kind) => {
            const n = tasks.filter((task) => matches(task, kind)).length;
            return <button key={kind} disabled={busy || !n} aria-pressed={route.filter === kind}
              onClick={() => route.filter !== kind && route.select(undefined, kind)}>{kind}<span>{n}</span></button>;
          })}
        </div>
        <p>{route.student ? '按学生排序' : '按题号排序'}　/　{visible.length} 项</p>
        {visible.map((item) => <button key={item.result.id} disabled={busy}
          className="review-item"
          aria-current={current.result.id === item.result.id}
          onClick={() => current.result.id !== item.result.id && route.select(item.result.id)}>
          <span>Q{item.result.questionNo}</span>
          <div><b>{item.submission.label}</b><small>{pauseOf(item) ?? item.kind}</small></div>
          {current.result.id === item.result.id && <ChevronRight />}
        </button>)}
        {(failed || (!loading && tasks.length < count)) && <button onClick={refresh}>部分答卷未同步，重试</button>}
      </aside>
      <DecisionPanel key={JSON.stringify([batchId, batch?.classId, current.submission.id, current.submission.studentId,
        current.submission.label, current.submission.renderedPageSetId, current.result.id, editor.draft.page])}
        task={current} classId={batch?.classId} batchTitle={batch?.title}
        draft={editor.draft} change={editor.change} conflict={conflict}
        paused={pauseOf(current)} busy={busy || loading}
        onPause={(mode) => decisions.pause(current, mode, () => {
          if (mode) advance();
          else route.select(current.result.id, '全部');
        })}
        onDecide={(action) => decisions.submit(current, action, advance)} />
    </div> : <section className="review-empty">
      {complete ? <>
        <CheckCircle2 />
        <h2>已完成全部裁决</h2>
        <p>讲评报告仅供教师查看。返还成绩、开放答案请在批次详情中分别操作。</p>
        <button disabled={busy} className="primary" onClick={() => report.mutate()}>
          {report.isPending ? '正在生成…' : '生成讲评报告'}
        </button>
      </> : <>
        <h2>{loading || decisions.busy ? '正在同步答卷…' : failed ? '答卷加载失败' : running ? '正在批改中' : '请核对批次与待审答卷'}</h2>
        {!loading && gate && !gate.canGenerate && <ReportBlockers gate={gate} />}
        {!loading && !busy && <button disabled={busy} onClick={() => { route.select(undefined, '全部'); refresh(); }}>重新同步</button>}
      </>}
      <Link to={'/batches/' + batchId}>查看批次详情</Link>
    </section>}
    <footer className="review-status">
      <span>{batch?.submissions.length ?? 0} 份答卷　·　{tasks.length} 项已载入</span>
      <span><kbd>S</kbd> 暂挂　 <kbd>R</kbd> 对照　 <kbd>L</kbd> 局部放大　 <kbd>Z</kbd> 撤销</span>
      <span>{busy ? '正在同步…' : count ? '确认后自动下一项' : '已同步'}</span>
    </footer>
    <ConfirmDialog
      open={blocker.state === 'blocked' || confirmUndo}
      title="当前有未保存的改分或评语"
      description="继续操作将丢失当前题的分数、采分点和评语改动。"
      cancelLabel="继续编辑"
      confirmLabel={confirmUndo ? '放弃草稿并撤销' : '放弃草稿并离开'}
      confirmDisabled={busy || (confirmUndo && !canUndo)}
      onOpenChange={(open) => {
        if (open) return;
        setConfirmUndo(false);
        if (blocker.state === 'blocked') blocker.reset();
      }}
      onConfirm={() => {
        if (confirmUndo && !canUndo) return;
        discard();
        if (blocker.state === 'blocked') blocker.proceed();
        else if (confirmUndo) decisions.undo((id) => route.select(id, '全部'));
        setConfirmUndo(false);
      }}
    />
    <ModalDialog open={help} onOpenChange={setHelp} title="复核快捷键" description="仅在目标页原卷加载成功后启用判分快捷键。">
      <p>Y 确认初审　N 展开判法　1–3 选择当前可见判法　Esc 收起</p>
      <p>S 暂挂　M 手动判分　R 原题对照　L 局部放大　Z 撤销</p>
    </ModalDialog>
  </div>;
}
