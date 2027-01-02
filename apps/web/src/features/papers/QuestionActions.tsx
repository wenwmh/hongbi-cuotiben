import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FileText } from 'lucide-react';
import type { PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { formatScore } from '@/lib/format';
import { FloatingBulkBar } from '@/components/FloatingBulkBar';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { BatchProgress, SelectVisible } from './LibraryBatch';
import { isAssemblablePoolQuestion } from '../bank/catalog';
import type { useQuestionManagement } from './useQuestionManagement';

export function QuestionReferencePill({
  usageCount,
  open,
  onToggle,
}: {
  usageCount: number;
  open: boolean;
  onToggle: () => void;
}) {
  if (usageCount <= 0) return null;
  return (
    <button
      type="button"
      aria-expanded={open}
      title="查看引用该题的试卷"
      onClick={onToggle}
      className={cn(
        'inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 max-sm:min-h-[40px] max-sm:px-2.5 text-[11px] font-medium transition-colors cursor-pointer',
        open
          ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
          : 'border-[var(--border-default)] bg-[var(--bg-subtle)]/75 text-[var(--ink-secondary)] hover:border-[var(--brand-border)] hover:text-[var(--brand-ink)]',
      )}
    >
      <FileText className="h-3 w-3 shrink-0" />
      <span>引用 {usageCount} 次</span>
    </button>
  );
}

export function QuestionReferences({
  question,
  open,
}: {
  question: PoolQuestionView;
  open: boolean;
}) {
  const refs = useQuery({
    queryKey: ['question-references', question.id],
    queryFn: () => api.getPoolQuestion(question.id),
    enabled: open,
  });
  if (!open) return null;
  return (
    <div
      data-slot="question-references-panel"
      className="rounded-[4px] border border-[var(--border-default)]/80 bg-[var(--bg-subtle)]/50 px-2.5 py-1.5 text-xs text-[var(--ink-secondary)]"
    >
      {refs.isLoading ? (
        <span>正在查询关联试卷…</span>
      ) : refs.isError ? (
        <button type="button" className="underline cursor-pointer" onClick={() => void refs.refetch()}>
          查询失败，点击重试
        </button>
      ) : refs.data?.papers.length ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-[11px] text-[var(--ink-muted)]">关联试卷：</span>
          {refs.data.papers.map((ref) => (
            <Link
              key={`${ref.paperId}-${ref.no}`}
              className="text-[var(--brand-ink)] underline-offset-2 hover:underline"
              to={`/papers/${ref.paperId}`}
            >
              《{ref.title}》· 第 {ref.no} 题
            </Link>
          ))}
        </div>
      ) : (
        <span>未查到关联试卷，请刷新题库核对。</span>
      )}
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
  const incomplete = selected.filter((q) => q.poolStatus === 'incomplete').length;
  const unverified = selected.filter((q) => !isAssemblablePoolQuestion(q)).length;
  const readyCount = selected.length - unverified;
  const deleting = selected.some((q) => manage.batch.busy(q.id) && manage.batch.byId.get(q.id)?.action === '删除题目');
  return (
    <div data-slot="pool-assemble-bar" className={cn(
      'sticky top-0 z-20 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs',
      selected.length > 0 && '[&~:last-child]:mb-16 max-sm:[&~:last-child]:mb-32',
    )}>
      <label className="inline-flex min-h-8 cursor-pointer items-center gap-2 font-medium max-sm:min-h-[40px]">
        <SelectVisible label="全选本页" count={count} total={items.length} toggle={manage.togglePage} />
        全选本页（{items.length} 题）
      </label>
      <FloatingBulkBar count={selected.length} unit="题" detail={` · 合计 ${formatScore(score)} 分`}
        clearLabel="清空全部" onClear={manage.clear}>
        <Button size="sm" variant="ghost" className="px-2 text-white/90 hover:bg-white/10 hover:text-white max-sm:min-h-[40px]"
          disabled={!manage.verifyCount} onClick={(e) => manage.prepare('verify', e.currentTarget)}>
          批量入库（{manage.verifyCount}）
        </Button>
        <Button size="sm" variant="ghost" className="px-2 text-[var(--verdict-wrong-border)] hover:bg-white/10 hover:text-[var(--verdict-wrong-bg)] max-sm:min-h-[40px]"
          disabled={!manage.deleteCount} onClick={(e) => manage.prepare('delete', e.currentTarget)}>
          删除（{manage.deleteCount}）
        </Button>
        <Button size="sm" variant="primary"
          className="bg-[var(--bg-surface)] px-3 font-semibold text-[var(--ink-primary)] hover:bg-[var(--brand-tint)] max-sm:min-h-[40px]"
          disabled={readyCount === 0 || deleting} onClick={assemble}>一键组卷</Button>
      </FloatingBulkBar>
      {hidden > 0 && <p className="mt-1">本页已选 {count} 题，入库和删除仅限本页。另 {hidden} 题仅参与组卷。</p>}
      {unverified > 0 && (
        <p className="mt-1">
          {incomplete > 0 ? `${incomplete} 道待补全题将跳过入库和组卷，` : ''}
          {unverified - incomplete > 0 ? `${unverified - incomplete} 道待确认题需先入库，` : ''}
          可组卷 {readyCount} 题。
        </p>
      )}
      <BatchProgress batch={manage.batch} />
    </div>
  );
}
