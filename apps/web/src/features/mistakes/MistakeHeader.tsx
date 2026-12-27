import { Link } from 'react-router-dom';
import {
  Check,
  ExternalLink,
  Image as ImageIcon,
  Pencil,
  Plus,
  Save,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { matchTierBadgeClass } from '@/lib/mistakesApi';
import { formatDateTime } from '@/lib/format';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import type { MistakeDetail } from './useMistakeDetail';

export function MistakeHeader({ detail }: { detail: MistakeDetail }) {
  const {
    cluster, topics, inWorksheet, deleting, onToggleWorksheet, onRequestDelete, mistake,
    isClusterFavorited, editing, setEditing, editTitle, setEditTitle, setEditStem, setEditWrong,
    setEditAnalysis, saveBodyMutation, patchMetaMutation, handleSaveBody, primarySourceHref,
    primarySourceSummary, maxAttemptCount,
  } = detail;
  return (
    <>
      {/* 1. 题头、共性失分人数与快捷操作 */}
      <header className="p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {editing ? (
              <Input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                aria-label="编辑错题标题"
                className="font-serif text-base font-semibold max-sm:text-[16px]"
              />
            ) : (
              <h2 className="font-serif text-lg font-semibold leading-snug text-[var(--ink-primary)]">
                {mistake.title}
              </h2>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ink-secondary)]">
              {cluster.errorCount >= 2 ? (
                <Badge tone="wrong">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  共 {cluster.errorCount} 人失分
                </Badge>
              ) : cluster.errorCount === 1 && cluster.studentNames.length > 0 ? (
                <Badge tone="brand">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  1 人失分 · {cluster.studentNames[0]}
                </Badge>
              ) : null}

              {cluster.classNames.map((cnName) => (
                <Badge key={cnName} tone="neutral">
                  {cnName}
                </Badge>
              ))}

              {maxAttemptCount > 1 && (
                <Badge tone="wrong" data-slot="attempt-count-badge">
                  累计错 {maxAttemptCount} 次
                </Badge>
              )}

              {mistake.paperQuestionId && <Badge tone="info">已关联题库原题</Badge>}

              {cluster.hasFigure && (
                <Badge tone="info">
                  <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                  含配图
                </Badge>
              )}

              {cluster.bestMatchMeta && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[11px] font-medium leading-4',
                    matchTierBadgeClass(cluster.bestMatchMeta.tier),
                  )}
                >
                  {cluster.bestMatchMeta.label} {cluster.bestMatchMeta.score}%
                </span>
              )}

              <span className="font-mono-data text-[var(--ink-muted)]">
                归集于 {formatDateTime(cluster.latestCreatedAt)}
              </span>

              {primarySourceHref && mistake.source && (
                <Link
                  to={primarySourceHref}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand-ink)] transition-colors hover:border-[var(--brand-border)] hover:bg-[var(--brand-tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                  title={`跳回原批改答卷：${primarySourceSummary || mistake.source.batchId}${mistake.source.questionNo ? ` · 第 ${mistake.source.questionNo} 题` : ''}${mistake.source.page ? `（第 ${mistake.source.page} 页）` : ''}`}
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  <span>
                    查看原答卷
                    {primarySourceSummary ? ` · ${primarySourceSummary}` : ''}
                    {mistake.source.page ? `（P${mistake.source.page}）` : ''}
                  </span>
                </Link>
              )}
            </div>
          </div>

          <div className="no-print flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant={inWorksheet ? 'brand' : 'secondary'}
              className="max-sm:min-h-[40px]"
              onClick={onToggleWorksheet}
            >
              {inWorksheet ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {inWorksheet ? '已入练习卷' : '加入练习卷'}
            </Button>

            {editing ? (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[40px]"
                  onClick={() => setEditing(false)}
                >
                  <X className="h-3.5 w-3.5" />
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  className="max-sm:min-h-[40px]"
                  loading={saveBodyMutation.isPending}
                  onClick={handleSaveBody}
                >
                  <Save className="h-3.5 w-3.5" />
                  保存
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                onClick={() => {
                  setEditTitle(mistake.title);
                  setEditStem(mistake.stemLatex);
                  setEditWrong(mistake.studentWrongLatex);
                  setEditAnalysis(mistake.analysisLatex);
                  setEditing(true);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                编辑
              </Button>
            )}

            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => patchMetaMutation.mutate({ favorite: !isClusterFavorited })}
            >
              <Star
                className={`h-3.5 w-3.5 ${
                  isClusterFavorited ? 'fill-[var(--verdict-review)] text-[var(--verdict-review)]' : ''
                }`}
              />
              {isClusterFavorited ? '已收藏' : '收藏'}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={deleting}
              aria-label="删除错题"
              title="删除错题"
              className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-wrong)]"
              onClick={(event) => {
                if (deleting) return;
                onRequestDelete(cluster, event.currentTarget);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* 专题快速勾选 */}
        {topics.length > 0 && (
          <div className="no-print flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">专题：</span>
            {topics.map((t) => {
              const has = cluster.members.some((m) => m.topicIds.includes(t.id));
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={has}
                  onClick={() =>
                    patchMetaMutation.mutate({ toggleTopic: { topicId: t.id, remove: has } })
                  }
                  className={cn(
                    'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    has
                      ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                      : 'border-[var(--border-default)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {t.title}
                </button>
              );
            })}
          </div>
        )}
      </header>

    </>
  );
}
