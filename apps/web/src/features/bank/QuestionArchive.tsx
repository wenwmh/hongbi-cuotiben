import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { exportQuestionArchive, importQuestionArchive } from '@/lib/taxonomyApi';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { listQuestions } from './catalog';

const limit = 200;

export function QuestionArchive({ selected = [] }: { selected?: string[] }) {
  const file = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const page = useQuery({
    queryKey: ['pool-questions', { poolStatus: 'all', summary: true, limit, offset }, 'archive'],
    queryFn: ({ signal }) => listQuestions({ poolStatus: 'all', summary: true, limit, offset }, signal),
    enabled: open && !selected.length,
  });
  const ids = selected.length ? selected : page.data?.items.map(q => q.id) ?? [];
  const transfer = useMutation({
    mutationFn: async (source: File | string[]) => {
      if (Array.isArray(source)) {
        await exportQuestionArchive(source);
        return '已开始下载 ' + source.length + ' 道题的归档包';
      }
      if (!source.size) throw new Error('归档包为空，请重新选择文件');
      if (source.size > 46_000_000) throw new Error('归档包超过 46 MB，请分批导出后再导入');
      const result = await importQuestionArchive(source);
      refreshSharedQuestion(client);
      return '已导入 ' + result.questionIds.length + ' 道题，其中 ' + result.incomplete + ' 道待补全';
    },
    onSuccess: () => setOpen(false),
  });
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Button size="sm" variant="secondary" disabled={transfer.isPending}
        onClick={() => { transfer.reset(); setOffset(0); setOpen(true); }}>
        导出题库归档包 (ZIP)
      </Button>
      <Button size="sm" variant="secondary" disabled={transfer.isPending} onClick={() => file.current?.click()}>
        导入题库归档包 (ZIP)
      </Button>
      <input ref={file} type="file" hidden accept=".zip,application/zip" aria-label="选择题库归档包"
        onChange={event => {
          const chosen = event.target.files?.[0];
          event.target.value = '';
          if (chosen) transfer.mutate(chosen);
        }} />
      {!open && transfer.isPending && <span role="status">正在导入…</span>}
      {!open && transfer.data && <span role="status">{transfer.data}</span>}
      {!open && transfer.error && <span role="alert">{transfer.error.message}</span>}
      {open && (
        <ModalDialog open title="导出题库归档包" onClose={() => { setOpen(false); transfer.reset(); }}
          preventClose={transfer.isPending}>
          <div className="space-y-3 text-sm">
            {selected.length ? <p>将导出勾选的 {selected.length} 道题。</p> : (
              <>
                {page.isLoading && <p role="status">正在读取题库…</p>}
                {page.error && <p role="alert">{page.error.message}</p>}
                {page.data && (page.data.total ? (
                  <>
                    <p>共 {page.data.total} 道题，按最近更新时间导出第 {offset + 1} 至 {offset + ids.length} 题。</p>
                    {page.data.total > limit && (
                      <div className="flex gap-2">
                        <Button variant="secondary" disabled={!offset || transfer.isPending}
                          onClick={() => setOffset(offset - limit)}>上一组</Button>
                        <Button variant="secondary" disabled={offset + limit >= page.data.total || transfer.isPending}
                          onClick={() => setOffset(offset + limit)}>下一组</Button>
                      </div>
                    )}
                  </>
                ) : <p>题库暂无题目</p>)}
              </>
            )}
            {ids.length > limit && <p role="alert">每包最多 200 题，请分批勾选。</p>}
            {transfer.error && <p role="alert">{transfer.error.message}</p>}
            <Button disabled={!ids.length || ids.length > limit || transfer.isPending}
              onClick={() => transfer.mutate(ids)}>{transfer.isPending ? '正在打包…' : '下载归档包'}</Button>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
