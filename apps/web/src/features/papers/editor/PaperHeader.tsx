import { Link } from 'react-router-dom';
import { ArrowLeft, RotateCw, WifiOff } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import { PaperActions } from './PaperActions';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function PaperHeader({ model }: { model: PaperWorkspaceModel }) {
  const { meta } = model;
  const {
    papersPath, connection, editingMeta, setEditingMeta, metaTitle, setMetaTitle, metaSubject,
    setMetaSubject, setPendingDirtyAction, activeEditorHandleRef, paperQuery,
  } = model.data;
  const { outline, partCount } = model.outlineState;
  const { updateMetaMutation } = model.mutations;
  const { paper } = model;

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-2.5">
      <div className="flex items-center gap-3 min-w-0">
        <Link
          to={papersPath}
          aria-label="返回试卷"
          onClick={(e) => {
            if (activeEditorHandleRef.current?.isDirty()) {
              e.preventDefault();
              setPendingDirtyAction({ kind: 'navigate', to: papersPath });
            }
          }}
          className={cn(
            'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
            SOLID_FOCUS_RING,
          )}
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        {editingMeta ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="试卷名称"
              value={metaTitle}
              onChange={(e) => setMetaTitle(e.target.value)}
              className={cn('sm:h-7 max-sm:min-h-[40px] w-56 max-sm:w-full sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
            <Input
              aria-label="学科"
              value={metaSubject}
              onChange={(e) => setMetaSubject(e.target.value)}
              placeholder="学科"
              className={cn('sm:h-7 max-sm:min-h-[40px] w-24 max-sm:flex-1 sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
            <Button
              size="sm"
              variant="primary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              loading={updateMetaMutation.isPending}
              onClick={() => updateMetaMutation.mutate()}
            >
              保存
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              onClick={() => setEditingMeta(false)}
            >
              取消
            </Button>
          </div>
        ) : (
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="min-w-0 truncate font-display text-base font-semibold text-[var(--ink-primary)]">
                <button
                  type="button"
                  onClick={() => {
                    setMetaTitle(paper.title);
                    setMetaSubject(paper.subject);
                    setEditingMeta(true);
                  }}
                  title="点击编辑名称与学科"
                  className={cn(
                    'inline-flex max-sm:min-h-[40px] items-center max-w-full truncate rounded-[3px] text-left hover:text-[var(--brand)] cursor-pointer',
                    SOLID_FOCUS_RING,
                  )}
                >
                  {paper.title}
                </button>
              </h1>
              {paper.subject && <Badge tone="neutral">{paper.subject}</Badge>}
              <Badge tone={meta.tone} pulse={meta.pulse} className="bg-[var(--bg-subtle)]">
                {meta.label}
              </Badge>
              {connection === 'reconnecting' && (
                <div className="inline-flex items-center gap-1.5">
                  <Badge tone="review">
                    <WifiOff className="h-3 w-3" />
                    连接恢复中…
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={paperQuery.isFetching}
                    onClick={() => void paperQuery.refetch()}
                    className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[12px]', SOLID_FOCUS_RING)}
                  >
                    <RotateCw className="h-3 w-3" />
                    刷新状态
                  </Button>
                </div>
              )}
            </div>
            <p className="text-[12px] text-[var(--ink-muted)]">
              {paper.status === 'done'
                ? `共 ${outline.parentGroupCount} 大题 / ${partCount} 小问 · 全卷总分 ${formatScore(outline.totalScore)} 分`
                : model.progressText || '正在整理试卷题目和公式…'}
            </p>
          </div>
        )}
      </div>

      <PaperActions model={model} />
    </header>
  );
}
