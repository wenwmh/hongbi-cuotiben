import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useToast } from '@/app/providers';
import { Button, Field, ModalDialog, Textarea } from '@/components/ui/primitives';
import { addRosterNames } from '@/lib/internalGradingApi';

export function InternalRoster({ classId, name }: { classId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [skipped, setSkipped] = useState<string[]>([]);
  const client = useQueryClient();
  const { push } = useToast();
  const names = draft.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const save = useMutation({
    mutationFn: (list: string[]) => addRosterNames(classId, list),
    onSuccess: async (results, list) => {
      await client.invalidateQueries({ queryKey: ['class', classId, 'students'] });
      const errors = results.flatMap((row, i) => row.status === 'created' ? [] : [{
        name: list[i], reason: row.reason || '录入失败',
      }]);
      setDraft(errors.map(row => row.name).join('\n'));
      setSkipped(errors.map(row => row.name + ' · ' + row.reason));
      const count = results.length - errors.length;
      if (count) push(`已将 ${count} 名学生录入${name}`, 'success');
      if (!errors.length) setOpen(false);
    },
  });

  return <>
    <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
      <Plus className="h-4 w-4" />录入学生名单（内部批改）
    </Button>
    <ModalDialog open={open} onOpenChange={setOpen} preventClose={save.isPending}
      title={'录入学生名单 · ' + name} description="每行一个姓名。同班重名请在姓名后加学号区分。"
      widthClass="max-w-md"
      footer={<Button variant="primary" loading={save.isPending}
        disabled={!names.length || names.length > 200}
        onClick={() => save.mutate(names)}>录入 {names.length} 人</Button>}>
      <Field label="学生姓名" error={names.length > 200 ? '每次最多录入 200 人' : save.error?.message}>
        <Textarea rows={9} autoFocus value={draft} disabled={save.isPending}
          placeholder={'王小明\n李晓红'} onChange={e => { setDraft(e.target.value); setSkipped([]); }} />
      </Field>
      {skipped.length > 0 && <div role="alert" className="mt-3 text-sm">
        以下学生尚未录入
        <ul>{skipped.map((message, index) => <li key={index}>{message}</li>)}</ul>
      </div>}
    </ModalDialog>
  </>;
}
