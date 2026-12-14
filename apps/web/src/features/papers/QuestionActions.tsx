import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatScore } from '@/lib/format';
import { Button } from '@/components/ui/primitives';
import { BatchProgress, SelectVisible } from './LibraryBatch';
import type { useQuestionManagement } from './useQuestionManagement';

export function QuestionReferences({ question }: { question: PoolQuestionView }) {
  const [open, setOpen] = useState(false);
  const refs = useQuery({
    queryKey: ['question-references', question.id],
    queryFn: () => api.getPoolQuestion(question.id),
    enabled: open,
  });
  return (
    <div className="text-xs leading-relaxed text-[var(--ink-secondary)]">
      试卷引用 {question.usageCount} 次，须先从相关试卷移除才能删题。
      <button type="button" className="py-1 underline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起引用' : '查看引用'}
      </button>
      {open && (refs.isLoading ? '正在查询…' : refs.isError ? (
        <button type="button" onClick={() => void refs.refetch()}>查询失败，重试</button>
      ) : refs.data?.papers.length ? (
        <ul>{refs.data.papers.map((ref) => (
          <li key={`${ref.paperId}-${ref.no}`}>
            <Link className="underline" to={`/papers/${ref.paperId}`}>{ref.title} · 第 {ref.no} 题</Link>
          </li>
        ))}</ul>
      ) : '未查到关联试卷，请刷新题库核对。')}
    </div>
  );
}

export function QuestionActions({ manage, items, selected, score, assemble }: {
  manage: ReturnType<typeof useQuestionManagement>;
  items: PoolQuestionView[];
  selected: PoolQuestionView[];
  score: number;
  assemble: () => void;
}) {
  const count = manage.selected.length;
  const hidden = selected.length - count;
  const protectedCount = manage.selected.filter((q) => q.usageCount > 0).length;
  const incomplete = selected.filter((q) => q.poolStatus === 'incomplete').length;
  const deleting = selected.some((q) => manage.batch.busy(q.id) && manage.batch.byId.get(q.id)?.action === '删除题目');
  return (
    <div data-slot="pool-assemble-bar" className="sticky top-0 z-20 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3">
          <label className="flex min-h-8 cursor-pointer items-center gap-2 font-medium">
            <SelectVisible label="全选本页" count={count} total={items.length} toggle={manage.togglePage} />
            全选本页（{items.length} 题）
          </label>
          <span aria-live="polite">已选 {selected.length} 题 · 合计 {formatScore(score)} 分</span>
          {selected.length > 0 && <button className="min-h-8 underline" onClick={manage.clear}>清空全部</button>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" className="px-2 max-sm:min-h-10"
            disabled={!manage.verifyCount} onClick={(e) => manage.prepare('verify', e.currentTarget)}>
            批量入库（{manage.verifyCount}）
          </Button>
          <Button size="sm" variant="secondary" className="px-2 text-[var(--verdict-wrong)] max-sm:min-h-10"
            disabled={!manage.deleteCount} onClick={(e) => manage.prepare('delete', e.currentTarget)}>
            删除（{manage.deleteCount}）
          </Button>
          <Button size="sm" variant="brand" className="px-2 max-sm:min-h-10"
            disabled={selected.length === incomplete || deleting} onClick={assemble}>一键组卷</Button>
        </div>
      </div>
      {hidden > 0 && <p className="mt-1">本页已选 {count} 题，入库和删除仅限本页。另 {hidden} 题仅参与组卷。</p>}
      {protectedCount > 0 && <p className="mt-1">本页 {protectedCount} 道已选题被试卷引用，删除时跳过。</p>}
      {incomplete > 0 && <p className="mt-1">{incomplete} 道待补全题将跳过入库和组卷，可组卷 {selected.length - incomplete} 题。</p>}
      <BatchProgress batch={manage.batch} />
    </div>
  );
}
