import { newRequestId } from '@/lib/requestId';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import type { Assignment, AssignmentTurnIn, ClassRoom } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { Button, Card, Field, Input, ModalDialog, Textarea } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { prepareUploadPayloads } from '@/lib/files';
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
  const publish = useMutation({
    mutationFn: async () => api.publishAssignment(room.id, {
      requestId, title, instructions, files: files.length ? await prepareUploadPayloads(files) : [],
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
  return (
    <ModalDialog open onClose={close} preventClose={publish.isPending} title="发布作业" description={room.name}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); publish.mutate(); }}>
        <fieldset disabled={publish.isPending} className="space-y-4">
          <Field label="作业标题" required><Input autoFocus required maxLength={200} value={title}
            onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="作业要求"><Textarea rows={4} maxLength={20000} value={instructions}
            onChange={(e) => setInstructions(e.target.value)} /></Field>
          <FilePicker onChange={setFiles} />
        </fieldset>
        {publish.error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{publish.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={publish.isPending} onClick={close}>取消</Button>
          <Button type="submit" disabled={!title.trim()} loading={publish.isPending}>确认发布</Button>
        </div>
      </form>
    </ModalDialog>
  );
}

function CollectionDialog({ assignment, close }: { assignment: Assignment; close: () => void }) {
  const client = useQueryClient();
  const { push } = useToast();
  const [editing, setEditing] = useState<{ username: string; result: AssignmentTurnIn } | null>(null);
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
  const byStudent = new Map(submissions.data?.map((s) => [s.studentId, s]));
  const members = roster.data ?? [];
  const pending = members.filter((s) => !byStudent.has(s.id));
  const received = members.flatMap((s) => {
    const result = byStudent.get(s.id);
    return result ? [{ username: s.username, result }] : [];
  });
  if (editing) {
    const current = byStudent.get(editing.result.studentId);
    const next = received.find(({ result }) => result.id !== editing.result.id && homeworkStatus(result) !== '已发还');
    return <ModalDialog open onClose={close} title={assignment.title} description="批改作业" widthClass="max-w-2xl">
      <HomeworkReviewForm key={editing.result.requestId} username={editing.username} turnIn={editing.result}
        next={Boolean(next)} stale={Boolean(current && (current.requestId !== editing.result.requestId || homeworkStatus(current) === '已发还'))}
        back={() => { setEditing(null); void submissions.refetch(); }}
        returned={(saved) => {
          client.setQueryData<AssignmentTurnIn[]>(['assignment', assignment.id, 'turn-ins'],
            (rows) => rows?.map((r) => r.id === saved.id ? saved : r));
          void submissions.refetch();
          push('已发还给 ' + editing.username, 'success');
          setEditing(next ?? null);
        }} />
    </ModalDialog>;
  }
  return (
    <ModalDialog open onClose={close} title={assignment.title} description="作业收交情况" widthClass="max-w-2xl">
      <div className="space-y-5">
        {assignment.instructions && <p className="whitespace-pre-wrap break-words text-sm">{assignment.instructions}</p>}
        <AttachmentLinks record={assignment} type="assignments" />
        <div className="flex items-center justify-between border-t pt-4">
          <h3 className="font-semibold">收交名单</h3>
          <Button size="sm" variant="secondary" loading={roster.isFetching || submissions.isFetching}
            onClick={() => { void roster.refetch(); void submissions.refetch(); }}>刷新名单</Button>
        </div>
        {roster.isError || submissions.isError ? <p role="alert">{(roster.error ?? submissions.error)?.message}</p>
          : !roster.data || !submissions.data ? <p>正在加载名单…</p> : <>
            <section className="space-y-2">
              <h4 className="text-sm font-semibold">已交（{received.length}）</h4>
              {received.map(({ username, result }) => (
                <div key={result.id} className="relative rounded-md border px-3 py-2 text-sm">
                  <details>
                    <summary className="min-h-7 cursor-pointer pr-16 leading-7">
                      <strong>{username}</strong>
                      <span className="ml-3 text-xs text-[var(--ink-secondary)]">{homeworkStatus(result)}</span>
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
              ))}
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
              <div className="min-w-0"><p className="break-words text-sm font-medium">{a.title}</p>
                <p className="mt-1 text-xs text-[var(--ink-muted)]">{formatDateTime(a.createdAt)} 发布</p></div>
              <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setSelected(a)}>查看收交</Button>
            </li>)}
          </ul>}
      {publishing && <PublishDialog room={room} close={() => setPublishing(false)} />}
      {selected && <CollectionDialog assignment={selected} close={() => setSelected(null)} />}
    </Card>
  );
}
