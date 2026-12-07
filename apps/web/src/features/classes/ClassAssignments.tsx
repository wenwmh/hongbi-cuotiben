import { newRequestId } from '@/lib/requestId';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCheck, ExternalLink, Plus, ShieldCheck, Sparkles } from 'lucide-react';
import type { Assignment, AssignmentTurnIn, ClassRoom } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { Badge, Button, Card, Field, Input, ModalDialog, Textarea } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { prepareUploadPayloads, validateFileGroup } from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import { AttachmentLinks, FilePicker } from './AssignmentFields';

import { HomeworkReviewForm } from './HomeworkReviewForm';
import { HomeworkFeedback, homeworkStatus } from './HomeworkFeedback';

function PublishDialog({ room, close }: { room: ClassRoom; close: () => void }) {
  const client = useQueryClient();
  const { push } = useToast();
  const [requestId] = useState(() => newRequestId());
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [allowStudentAiHint, setAllowStudentAiHint] = useState(false);
  const publish = useMutation({
    mutationFn: async () => api.publishAssignment(room.id, {
      requestId,
      title,
      instructions,
      allowStudentAiHint,
      files: files.length ? await prepareUploadPayloads(files) : [],
    }),
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        void client.invalidateQueries({ queryKey: ['class', room.id, 'assignments'] });
      }
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['class', room.id, 'assignments'] });
      push('作业已发布', 'success');
      close();
    },
  });
  const filesInvalid = files.length > 0 && !validateFileGroup(files).ok;
  return (
    <ModalDialog open onClose={close} preventClose={publish.isPending} title="发布作业" description={room.name}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); publish.mutate(); }}>
        <fieldset disabled={publish.isPending} className="space-y-4">
          <Field label="作业标题" required><Input autoFocus required maxLength={200} value={title}
            onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="作业要求"><Textarea rows={4} maxLength={20000} value={instructions}
            onChange={(e) => setInstructions(e.target.value)} /></Field>
          <FilePicker files={files} onChange={setFiles} />
          <label className="flex items-start gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={allowStudentAiHint}
              onChange={(e) => setAllowStudentAiHint(e.target.checked)}
            />
            <span>
              <span className="font-medium">允许学生在发还后使用 AI 防泄题订正提示</span>
              <span className="mt-0.5 block text-xs text-[var(--ink-secondary)]">
                仅在老师发还作业后生效，只做逐级思路启发、不直接给答案；使用你的辅助模型额度，每名学生每日上限 15 次。
              </span>
            </span>
          </label>
        </fieldset>
        {publish.error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{publish.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={publish.isPending} onClick={close}>取消</Button>
          <Button type="submit" disabled={!title.trim() || filesInvalid} loading={publish.isPending}>确认发布</Button>
        </div>
      </form>
    </ModalDialog>
  );
}

function CollectionDialog({
  assignment,
  onUpdated,
  close,
}: {
  assignment: Assignment;
  onUpdated: (next: Assignment) => void;
  close: () => void;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const [editing, setEditing] = useState<{ username: string; result: AssignmentTurnIn } | null>(null);
  const [preventReviewClose, setPreventReviewClose] = useState(false);
  const toggleHint = useMutation({
    mutationFn: (enabled: boolean) => api.updateAssignment(assignment.id, { allowStudentAiHint: enabled }),
    onSuccess: (updated) => {
      client.setQueryData<Assignment[]>(['class', assignment.classId, 'assignments'], (rows) =>
        rows?.map((a) => (a.id === updated.id ? updated : a)));
      onUpdated(updated);
      push(updated.allowStudentAiHint ? '已开启发还后学生 AI 订正提示' : '已关闭学生 AI 订正提示', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });
  const roster = useQuery({
    queryKey: ['class', assignment.classId, 'students'],
    queryFn: () => api.listClassStudents(assignment.classId),
    refetchOnMount: 'always',
  });
  const submissions = useQuery({
    queryKey: ['assignment', assignment.id, 'turn-ins'],
    queryFn: () => api.listTurnIns(assignment.id),
    refetchInterval: 15000,
    refetchOnMount: 'always',
  });
  const [linkedBatchId, setLinkedBatchId] = useState<string | null>(assignment.gradingBatchId);
  const activeBatchId = assignment.gradingBatchId ?? linkedBatchId;
  const gradingBatch = useQuery({
    queryKey: ['batch', activeBatchId],
    queryFn: () => api.getBatch(activeBatchId!),
    enabled: Boolean(activeBatchId),
    refetchInterval: (query) =>
      query.state.data?.submissions.some((s) => s.status === 'queued' || s.status === 'grading') ? 3000 : false,
  });

  const batchGrade = useMutation({
    mutationFn: () => api.gradeAssignmentBatch(assignment.id),
    onSuccess: (res) => {
      if (res.batchId) {
        setLinkedBatchId(res.batchId);
        if (assignment.gradingBatchId !== res.batchId) {
          const updated = { ...assignment, gradingBatchId: res.batchId };
          client.setQueryData<Assignment[]>(['class', assignment.classId, 'assignments'], (rows) =>
            rows?.map((a) => (a.id === updated.id ? updated : a)));
          onUpdated(updated);
        }
      }
      void submissions.refetch();
      if (res.batchId) void client.invalidateQueries({ queryKey: ['batch', res.batchId] });
      const parts = [];
      if (res.queuedCount > 0) parts.push(`已送批 ${res.queuedCount} 份`);
      if (res.alreadyStartedCount > 0) parts.push(`${res.alreadyStartedCount} 份已在阅卷台`);
      if (res.failed.length > 0) parts.push(`${res.failed.length} 份失败`);
      push(parts.length ? parts.join('，') : '暂无待初批的作业', res.failed.length > 0 ? 'error' : 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const batchReturn = useMutation({
    mutationFn: () => api.returnAssignmentBatch(assignment.id, { comment: '', includeNeedsReview: false }),
    onSuccess: (res) => {
      void submissions.refetch();
      if (activeBatchId) void client.invalidateQueries({ queryKey: ['batch', activeBatchId] });
      if (res.returnedCount > 0) {
        const extra = res.skippedNeedsReviewCount > 0 ? `（${res.skippedNeedsReviewCount} 份含存疑项待复核）` : '';
        push(`已批量发还 ${res.returnedCount} 份作业${extra}`, 'success');
      } else if (res.skippedNeedsReviewCount > 0) {
        push(`有 ${res.skippedNeedsReviewCount} 份已完成但含存疑项，请先到阅卷台核清后再发还`, 'error');
      } else {
        push('暂无已出分待发还的作业', 'info');
      }
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const byStudent = new Map(submissions.data?.map((s) => [s.studentId, s]));
  const gradingSubById = new Map(gradingBatch.data?.submissions.map((s) => [s.id, s]));
  const members = roster.data ?? [];
  const pending = members.filter((s) => !byStudent.has(s.id));
  const received = members.flatMap((s) => {
    const result = byStudent.get(s.id);
    return result ? [{ username: s.username, result }] : [];
  });
  const batchGradeableCount = received.filter(({ result }) => {
    if (homeworkStatus(result) === '已发还') return false;
    if (!result.files.length && !result.answer.trim()) return false;
    if (!result.gradingSubmissionId) return true;
    const sub = gradingSubById.get(result.gradingSubmissionId);
    return sub?.status === 'failed' && sub.pageCount === 0;
  }).length;
  const batchReturnableCount = received.filter(({ result }) => {
    if (homeworkStatus(result) === '已发还' || !result.gradingSubmissionId) return false;
    const sub = gradingSubById.get(result.gradingSubmissionId);
    return sub?.status === 'done' && sub.needsReviewCount === 0;
  }).length;
  const needsReviewDoneCount = received.filter(({ result }) => {
    if (homeworkStatus(result) === '已发还' || !result.gradingSubmissionId) return false;
    const sub = gradingSubById.get(result.gradingSubmissionId);
    return sub?.status === 'done' && sub.needsReviewCount > 0;
  }).length;
  if (editing) {
    const current = byStudent.get(editing.result.studentId);
    const next = received.find(({ result }) => result.id !== editing.result.id && homeworkStatus(result) !== '已发还');
    return <ModalDialog open onClose={close} preventClose={preventReviewClose} title={assignment.title} description="批改作业" widthClass="max-w-2xl">
      <HomeworkReviewForm key={editing.result.requestId} username={editing.username} turnIn={editing.result}
        next={Boolean(next)} stale={Boolean(current && (current.requestId !== editing.result.requestId || homeworkStatus(current) === '已发还'))}
        onGuardClose={setPreventReviewClose}
        back={() => { setPreventReviewClose(false); setEditing(null); void submissions.refetch(); }}
        returned={(saved) => {
          client.setQueryData<AssignmentTurnIn[]>(['assignment', assignment.id, 'turn-ins'],
            (rows) => rows?.map((r) => r.id === saved.id ? saved : r));
          void submissions.refetch();
          push('已发还给 ' + editing.username, 'success');
          setPreventReviewClose(false);
          setEditing(next ?? null);
        }} />
    </ModalDialog>;
  }
  return (
    <ModalDialog open onClose={close} title={assignment.title} description="作业收交情况" widthClass="max-w-2xl">
      <div className="space-y-5">
        {assignment.instructions && <p className="whitespace-pre-wrap break-words text-sm">{assignment.instructions}</p>}
        <AttachmentLinks record={assignment} type="assignments" />
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2.5 text-sm">
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck size={15} className={assignment.allowStudentAiHint ? 'text-[var(--verdict-correct)]' : 'text-[var(--ink-muted)]'} />
              发还后学生 AI 防泄题提示：{assignment.allowStudentAiHint ? '已开启' : '已关闭'}
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">
              仅学生收到发还反馈后可用，不直接给答案，每人每日最多 15 次。
            </p>
          </div>
          <Button
            size="sm"
            variant={assignment.allowStudentAiHint ? 'secondary' : 'primary'}
            loading={toggleHint.isPending}
            onClick={() => toggleHint.mutate(!assignment.allowStudentAiHint)}
          >
            {assignment.allowStudentAiHint ? '关闭 AI 提示' : '开启 AI 提示'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">收交名单</h3>
            {activeBatchId && (
              <a
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--brand)] underline"
                target="_blank"
                rel="noopener noreferrer"
                href={`/batches/${activeBatchId}`}
              >
                打开整班阅卷台 <ExternalLink size={12} />
              </a>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={batchGradeableCount === 0 || batchReturn.isPending}
              loading={batchGrade.isPending}
              onClick={() => batchGrade.mutate()}
            >
              <Sparkles size={13} />
              一键批量 AI 初批（{batchGradeableCount} 份）
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={batchReturnableCount === 0 || batchGrade.isPending}
              loading={batchReturn.isPending}
              onClick={() => batchReturn.mutate()}
            >
              <CheckCheck size={13} />
              一键批量发还（{batchReturnableCount} 份）
            </Button>
            <Button size="sm" variant="secondary" loading={roster.isFetching || submissions.isFetching}
              onClick={() => {
                void roster.refetch();
                void submissions.refetch();
                if (activeBatchId) void gradingBatch.refetch();
              }}>刷新名单</Button>
          </div>
        </div>
        {needsReviewDoneCount > 0 && (
          <p className="text-xs text-[var(--ink-secondary)]">
            另有 {needsReviewDoneCount} 份已完成 AI 初批但含存疑项，一键发还将自动跳过，请在整班阅卷台核清后再发还。
          </p>
        )}
        {roster.isError || submissions.isError ? <p role="alert">{(roster.error ?? submissions.error)?.message}</p>
          : !roster.data || !submissions.data ? <p>正在加载名单…</p> : <>
            <section className="space-y-2">
              <h4 className="text-sm font-semibold">已交（{received.length}）</h4>
              {received.map(({ username, result }) => {
                const aiSub = result.gradingSubmissionId ? gradingSubById.get(result.gradingSubmissionId) : undefined;
                return (
                <div key={result.id} className="relative rounded-md border px-3 py-2 text-sm">
                  <details>
                    <summary className="min-h-7 cursor-pointer pr-20 leading-7">
                      <strong>{username}</strong>
                      <span className="ml-3 text-xs text-[var(--ink-secondary)]">{homeworkStatus(result)}</span>
                      {aiSub && homeworkStatus(result) !== '已发还' && (
                        <span className="ml-2 inline-block">
                          {aiSub.status === 'done' ? (
                            <Badge tone={aiSub.needsReviewCount > 0 ? 'review' : 'correct'}>
                              AI {aiSub.totalScore ?? '—'}/{aiSub.maxScore ?? '—'}
                              {aiSub.needsReviewCount > 0 ? ` · 存疑 ${aiSub.needsReviewCount}` : ''}
                            </Badge>
                          ) : aiSub.status === 'failed' ? (
                            <Badge tone="wrong">初批失败</Badge>
                          ) : (
                            <Badge tone="review">AI 批改中</Badge>
                          )}
                        </span>
                      )}
                      {result.files.length === 0 && Boolean(result.answer.trim()) && (
                        <span className="ml-2 text-xs text-[var(--ink-muted)]">文字作答</span>
                      )}
                      <span className="ml-3 text-xs text-[var(--ink-muted)]">{formatDateTime(result.submittedAt)}</span>
                    </summary>
                    <div className="mt-3 space-y-2">
                      {result.answer && <p className="whitespace-pre-wrap break-words">{result.answer}</p>}
                      <AttachmentLinks record={result} type="turn-ins" />
                      <HomeworkFeedback turnIn={result} />
                    </div>
                  </details>
                  {homeworkStatus(result) !== '已发还' && (
                    <Button size="sm" variant="secondary" className="absolute right-3 top-2"
                      aria-label={`批改 ${username}`} onClick={() => setEditing({ username, result })}>批改</Button>
                  )}
                </div>
                );
              })}
            </section>
            <section className="space-y-2">
              <h4 className="text-sm font-semibold">未交（{pending.length}）</h4>
              <p className="break-words text-sm text-[var(--ink-secondary)]">{pending.map((s) => s.username).join('、')}</p>
            </section>
          </>}
      </div>
    </ModalDialog>
  );
}

export function ClassAssignments({ room }: { room: ClassRoom }) {
  const list = useQuery({ queryKey: ['class', room.id, 'assignments'], queryFn: () => api.listAssignments(room.id) });
  const [publishing, setPublishing] = useState(false);
  const [selected, setSelected] = useState<Assignment | null>(null);
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b px-5 py-3">
        <h3 className="text-sm font-semibold">班级作业</h3>
        <Button size="sm" onClick={() => setPublishing(true)}><Plus size={15} />发布作业</Button>
      </div>
      {list.isError ? <div className="space-x-3 p-5 text-sm"><span role="alert">{list.error.message}</span>
        <Button size="sm" variant="secondary" onClick={() => void list.refetch()}>重试</Button></div>
        : list.isPending || !list.data.length ?
          <p className="px-5 py-8 text-center text-xs text-[var(--ink-muted)]">{list.isPending ? '加载中…' : '本班还没有作业'}</p> :
          <ul className="divide-y">
            {list.data.map((a) => <li key={a.id} className="flex items-center justify-between gap-4 px-5 py-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="break-words text-sm font-medium">{a.title}</p>
                  {a.allowStudentAiHint && <Badge tone="correct">AI 订正提示已开</Badge>}
                </div>
                <p className="mt-1 text-xs text-[var(--ink-muted)]">{formatDateTime(a.createdAt)} 发布</p>
              </div>
              <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setSelected(a)}>查看收交</Button>
            </li>)}
          </ul>}
      {publishing && <PublishDialog room={room} close={() => setPublishing(false)} />}
      {selected && <CollectionDialog assignment={selected} onUpdated={setSelected} close={() => setSelected(null)} />}
    </Card>
  );
}
