import { newRequestId } from '@/lib/requestId';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { StudentAssignment } from '@hongbi/schema';
import { Badge, Button, Card, Field, ModalDialog, Textarea } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import { api, ApiError } from '@/lib/api';
import { prepareUploadPayloads, validateFileGroup } from '@/lib/files';
import { formatDateTime } from '@/lib/format';
import { AttachmentLinks, FilePicker } from './AssignmentFields';

import { HomeworkFeedback, homeworkStatus } from './HomeworkFeedback';
import { HomeworkHintDialog } from './HomeworkHintDialog';
import type { HintTarget } from './HomeworkHintDialog';

function AnswerDialog({ assignment, close }: { assignment: StudentAssignment; close: () => void }) {
  const client = useQueryClient();
  const { push } = useToast();
  const prior = assignment.submission;
  const [requestId] = useState(() => newRequestId());
  const [answer, setAnswer] = useState(prior?.answer ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [keepOriginal, setKeepOriginal] = useState(Boolean(prior?.files.length));
  const keepFiles = keepOriginal && files.length === 0;
  const save = useMutation({
    mutationFn: async () => api.submitAssignment(assignment.id, {
      requestId, answer, keepFiles, previousRequestId: prior?.requestId ?? null,
      files: files.length ? await prepareUploadPayloads(files) : [],
    }),
    onSuccess: (submission) => {
      client.setQueryData<StudentAssignment[]>(['my-assignments'], (list) =>
        list?.map((a) => a.id === assignment.id ? { ...a, submission } : a));
      void client.invalidateQueries({ queryKey: ['my-assignments'] });
      push('作业已提交', 'success');
      close();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        void client.invalidateQueries({ queryKey: ['my-assignments'] });
      }
    },
  });
  const filesInvalid = files.length > 0 && !validateFileGroup(files).ok;
  return (
    <ModalDialog open onClose={close} preventClose={save.isPending} title={prior ? '修改提交' : '提交作业'} description={assignment.title}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <fieldset className="space-y-4" disabled={save.isPending}>
          <Field label="我的答案" hint="可以填写文字、上传附件，或同时提交两者。">
            <Textarea autoFocus rows={5} maxLength={20000} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          </Field>
          {Boolean(prior?.files.length) && <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={files.length > 0}
              checked={keepFiles} onChange={(e) => setKeepOriginal(e.target.checked)} />保留原附件（选择新文件会替换原附件）</label>
            <AttachmentLinks record={prior!} type="turn-ins" />
          </div>}
          <FilePicker files={files} onChange={setFiles} />
        </fieldset>
        {save.error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{save.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={save.isPending} onClick={close}>取消</Button>
          <Button type="submit" disabled={filesInvalid || (!answer.trim() && !keepFiles && !files.length)} loading={save.isPending}>确认提交</Button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function StudentAssignmentsPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { push } = useToast();
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });
  const list = useQuery({ queryKey: ['my-assignments'], queryFn: api.myAssignments, refetchOnWindowFocus: 'always', refetchInterval: 15000 });
  const [selected, setSelected] = useState<StudentAssignment | null>(null);
  const [hintSession, setHintSession] = useState<{ assignment: StudentAssignment; target: HintTarget } | null>(null);
  function endSession() {
    client.setQueryData(['me'], null);
    client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    navigate('/login', { replace: true });
  }
  const logout = useMutation({
    mutationFn: api.logout, onSuccess: endSession,
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) endSession();
      else push(err.message, 'error');
    },
  });
  return (
    <main className="mx-auto min-h-screen max-w-3xl space-y-5 px-4 py-8 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div><h1 className="font-display text-xl font-semibold">我的作业</h1>
          <p className="mt-1 text-xs text-[var(--ink-secondary)]">{me.data?.username}</p></div>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" loading={list.isFetching} onClick={() => void list.refetch()}>刷新作业</Button>
          <Button size="sm" variant="secondary" loading={logout.isPending} onClick={() => logout.mutate()}>退出登录</Button>
        </div>
      </header>
      {list.isError ? <p role="alert">{list.error.message}</p> : list.isPending ? <p>正在加载作业…</p>
        : !list.data.length ? <Card className="p-8 text-center text-sm">暂无班级作业</Card> :
          list.data.map((a) => (
            <Card key={a.id} className="space-y-3 p-5">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0"><p className="text-xs text-[var(--ink-secondary)]">{a.className} · {formatDateTime(a.createdAt)}</p>
                  <h2 className="mt-1 break-words font-display text-lg font-semibold">{a.title}</h2></div>
                <Badge tone={a.submission ? 'correct' : 'review'}>{a.submission?.reviews.length ? homeworkStatus(a.submission) : a.submission ? '已交' : '待提交'}</Badge>
              </div>
              {a.instructions && <p className="whitespace-pre-wrap break-words text-sm">{a.instructions}</p>}
              <AttachmentLinks record={a} type="assignments" />
              {a.submission && <details className="border-t pt-3 text-sm">
                <summary className="cursor-pointer">我的提交 · {formatDateTime(a.submission.submittedAt)}</summary>
                <div className="mt-2 space-y-2">
                  {a.submission.answer && <p className="whitespace-pre-wrap break-words">{a.submission.answer}</p>}
                  <AttachmentLinks record={a.submission} type="turn-ins" />
                </div>
              </details>}
              {a.submission && (
                <HomeworkFeedback
                  turnIn={a.submission}
                  onAskHint={a.allowStudentAiHint ? (target) => setHintSession({ assignment: a, target }) : undefined}
                />
              )}
              <Button size="sm" variant={a.submission ? 'secondary' : 'primary'} onClick={() => setSelected(a)}>
                {a.submission ? '修改提交' : '提交作业'}
              </Button>
            </Card>
          ))}
      {selected && <AnswerDialog assignment={selected} close={() => setSelected(null)} />}
      {hintSession && (
        <HomeworkHintDialog
          assignment={hintSession.assignment}
          target={hintSession.target}
          close={() => setHintSession(null)}
        />
      )}
    </main>
  );
}
