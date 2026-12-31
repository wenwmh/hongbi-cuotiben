import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as Popover from '@radix-ui/react-popover';
import type { Submission, User } from '@hongbi/schema';
import { claimSubmission, isInternalUsername } from '@/lib/internalGradingApi';
import { Input } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

export function ClaimStudent({ sub, students, classId }: {
  sub: Submission;
  students?: User[];
  classId: string;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const current = students?.find(student => student.id === sub.studentId);
  const matches = students?.filter(student =>
    [student.displayName, student.username].some(name => name?.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const claim = useMutation({
    mutationFn: (studentId: string | null) => claimSubmission(sub.id, { studentId }),
    onSuccess: async () => {
      setOpen(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['batch', sub.batchId], exact: true }),
        client.invalidateQueries({ queryKey: ['batch', sub.batchId, 'stats'] }),
        client.invalidateQueries({ queryKey: ['batch', sub.batchId, 'report'] }),
        client.invalidateQueries({ queryKey: ['submission', sub.id] }),
        client.invalidateQueries({ queryKey: ['class-student-mistakes', classId] }),
      ]);
    },
    onError: (error) => push(error.message, 'error'),
  });
  const action = sub.studentId ? '改绑' : '认领';
  const boundName = current?.displayName || current?.username || '已关联';
  const triggerText = sub.studentId
    ? (boundName === sub.label ? '已绑本班' : `已绑：${boundName}`)
    : '未绑定学生';
  return (
    <Popover.Root open={open} onOpenChange={next => { setOpen(next); setQuery(''); }}>
      <Popover.Trigger disabled={!students || claim.isPending} className="hb-link mt-0.5 text-xs"
        aria-label={sub.label + ' · ' + action + '学生'}>
        {triggerText} · {action} ▾
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={4} aria-label={action + '学生'}
          className="z-50 w-60 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 text-sm shadow-lg">
          <Input aria-label="搜索本班学生" placeholder="输入姓名或学号" value={query} onChange={e => setQuery(e.target.value)} />
          <div className="mt-1 max-h-56 overflow-y-auto">
            {matches?.map(student => (
              <button key={student.id} disabled={claim.isPending || student.id === sub.studentId}
                className="block w-full rounded px-2 py-2 text-left hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                onClick={() => claim.mutate(student.id)}>
                {student.displayName || student.username}
                {student.displayName && !isInternalUsername(student.username) && <small> · {student.username}</small>}
              </button>
            ))}
            {!matches?.length && <p className="p-2">{students?.length ? '未找到学生' : '请先在班级页录入名单'}</p>}
          </div>
          {sub.studentId && <button className="hb-link p-2" disabled={claim.isPending}
            onClick={() => claim.mutate(null)}>解除绑定</button>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
