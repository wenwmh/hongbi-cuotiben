import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { AssignmentTurnIn } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { Button, Field, Input, Textarea } from '@/components/ui/primitives';
import { AttachmentLinks } from './AssignmentFields';
import { HomeworkFeedback } from './HomeworkFeedback';

interface Props {
  turnIn: AssignmentTurnIn;
  username: string;
  next: boolean;
  stale: boolean;
  back: () => void;
  returned: (saved: AssignmentTurnIn) => void;
  onGuardClose?: (prevent: boolean) => void;
}

export function HomeworkReviewForm({ turnIn, username, next, stale, back, returned, onGuardClose }: Props) {
  const [comment, setComment] = useState('');
  const [score, setScore] = useState('');
  const [include, setInclude] = useState(false);
  const start = useMutation({ mutationFn: () => api.gradeHomeworkFiles(turnIn.id, turnIn.requestId) });
  const subId = start.data?.submissionId ?? turnIn.gradingSubmissionId;
  const grading = useQuery({
    queryKey: ['homework-grading', subId], queryFn: () => api.getSubmission(subId!), enabled: Boolean(subId),
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) => ['queued', 'grading'].includes(query.state.data?.status ?? '') ? 2000 : false,
  });
  const batchId = start.data?.batchId ?? grading.data?.batchId;
  const canInclude = grading.data?.status === 'done' && Boolean(grading.data.results.length);
  const send = useMutation({
    mutationFn: () => api.returnHomework(turnIn.id, {
      revisionId: turnIn.requestId, comment, score: score === '' ? null : Number(score),
      includeGrading: include && canInclude,
      gradingUpdatedAt: include && canInclude ? grading.data?.updatedAt : undefined,
    }),
    onSuccess: returned,
    onError: () => { if (subId) void grading.refetch(); },
  });
  const shouldGuard =
    send.isPending || start.isPending || (!stale && Boolean(comment.trim() || score !== '' || include));
  useEffect(() => {
    onGuardClose?.(shouldGuard);
    return () => onGuardClose?.(false);
  }, [onGuardClose, shouldGuard]);
  const error = send.error ?? start.error ?? grading.error;
  return <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); send.mutate(); }}>
    <div className="flex items-center justify-between gap-2">
      <div><strong>{username}</strong><span className="ml-3 text-xs text-[var(--ink-muted)]">{formatDateTime(turnIn.submittedAt)} 提交</span></div>
      <Button variant="secondary" size="sm" onClick={back} disabled={send.isPending}>返回名单</Button>
    </div>
    {turnIn.answer && <p className="whitespace-pre-wrap break-words rounded-md bg-[var(--bg-subtle)] p-3 text-sm">{turnIn.answer}</p>}
    <AttachmentLinks type="turn-ins" record={turnIn} />
    {(turnIn.files.length > 0 || Boolean(turnIn.answer.trim())) && <div className="space-y-2 text-sm">
      {subId && batchId
        ? <a className="text-[var(--brand)] underline" target="_blank" rel="noopener noreferrer"
            href={`/batches/${batchId}/submissions/${subId}`}>打开阅卷台 ↗</a>
        : <Button variant="secondary" size="sm" loading={start.isPending} disabled={stale || send.isPending}
            onClick={() => start.mutate()}>{turnIn.files.length > 0 ? '开始 AI 初批' : '将文字作答送 AI 初批'}</Button>}
      {grading.data?.status === 'failed' && <p>AI 初批失败，可在阅卷台重试或直接填写评语。</p>}
      {subId && !canInclude && grading.data && ['queued', 'grading'].includes(grading.data.status) && <p>AI 正在批改…</p>}
      {canInclude && <label className="flex items-center gap-2">
        <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
        发还逐题反馈（共 {grading.data?.results.length} 题，合计 {grading.data?.totalScore ?? '—'} 分）
      </label>}
    </div>}
    <HomeworkFeedback turnIn={turnIn} />
    <fieldset className="space-y-3" disabled={send.isPending || stale}>
      <Field label="评语"><Textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={20000} /></Field>
      <Field label="分数（选填）"><Input type="number" min={0} max={100000} step="any" value={score}
        onChange={(e) => setScore(e.target.value)} /></Field>
    </fieldset>
    {stale && <p role="alert">提交已更新，请返回名单查看。</p>}
    {error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{error.message}</p>}
    <div className="flex justify-end">
      <Button type="submit" loading={send.isPending} disabled={stale || start.isPending || (!comment.trim() && score === '' && !(include && canInclude))}>
        {next ? '发还并批下一份' : '发还作业'}
      </Button>
    </div>
  </form>;
}
