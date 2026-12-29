import { Link } from 'react-router-dom';
import {
  Printer,
  RotateCw,
  ChevronDown,
  Scissors,
  Merge,
  Trash2,
  SlidersHorizontal,
  Scale,
  ExternalLink,
} from 'lucide-react';
import { formatQuestionHeading } from '@/lib/format';
import { Button } from '@/components/ui/primitives';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeWrites } from './useGradeWrites';
import type { GradeEvidence } from './useGradeEvidence';

export function GradeTools({ card, draft, writes, evidence }: {
  card: GradeCardProps;
  draft: GradeDraft;
  writes: GradeWrites;
  evidence: GradeEvidence;
}) {
  const {
    item, nextItem, aiCallScope, onQuickRegrade, onOpenCustomRegrade, onOpenCalibrate,
    onRequestSplit, onRequestMergeWithNext, onRequestDelete,
  } = card;
  const { hasUnsavedEdits } = draft;
  const { isRegrading, busy } = writes;
  const { questionTitle } = evidence;
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)]/50 pt-1.5"
    >
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-muted)]">
        {item.aiMeta ? (
          <span>{aiCallScope === 'single_regrade' ? '单题重批' : '整卷批改'}</span>
        ) : (
          <span>改分自动同步总分与错题本</span>
        )}
        {item.mistakeId && (
          <Link
            to={`/mistakes?id=${encodeURIComponent(item.mistakeId)}`}
            className="inline-flex items-center gap-1 border-b border-[var(--brand)]/35 pb-px text-[11px] font-medium text-[var(--brand)] hover:border-[var(--brand)]"
          >
            已入错题本
            <ExternalLink className="h-2.5 w-2.5" />
          </Link>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {card.lesson && (
          <Button
            size="sm"
            variant="ghost"
            aria-disabled={Boolean(card.lesson.reason)}
            title={card.lesson.reason ?? '导出当前题的四页讲评与复练'}
            onClick={card.lesson.openLesson}
            className="h-6 max-sm:min-h-[40px] px-2 text-[12px] text-[var(--ink-secondary)] aria-disabled:cursor-help aria-disabled:opacity-60"
          >
            <Printer className="h-3 w-3" />
            单题讲评 PDF
          </Button>
        )}
        {item.teacherOverridden && item.status === 'ok' && item.score !== null && onOpenCalibrate && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || hasUnsavedEdits}
            title={
              hasUnsavedEdits
                ? '请先保存或取消当前未提交的改分、评语或采分点草稿后再发起校准'
                : '以本题人工改判结果为标尺，重新校准本批次同题其余答卷'
            }
            onClick={() => onOpenCalibrate(item)}
            className="h-6 max-sm:min-h-[40px] px-2 text-[11px] text-[var(--brand)] hover:bg-[var(--brand-tint)]"
          >
            <Scale className="h-3 w-3" />
            以此题校准全班
          </Button>
        )}
        <div className="inline-flex items-center">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            title="一键以高清原图和本批模板立即重批此题（不锁整卷）"
            onClick={() => onQuickRegrade(item)}
            className="h-6 max-sm:min-h-[40px] rounded-r-none px-2 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <RotateCw className={`h-3 w-3 ${isRegrading ? 'animate-spin' : ''}`} />
            {isRegrading ? '重批中' : 'AI 重批此题'}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !onOpenCustomRegrade}
                aria-label={`${questionTitle}更多重批选项`}
                title={
                  onOpenCustomRegrade
                    ? '带补充口径或临时切换模板重批'
                    : '批次信息同步完成后可选择批改模板重批'
                }
                className="h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-l-none px-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <ChevronDown className="h-3 w-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onOpenCustomRegrade?.(item)}>
                <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                带补充口径 / 换模板重批…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="ml-0.5 inline-flex items-center gap-0.5 border-l border-[var(--border-default)] pl-1.5">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            title="将本题原地拆分为多个小问（如 19 → 19(1), 19(2)）"
            onClick={() => onRequestSplit(item)}
            className="h-6 max-sm:min-h-[40px] px-1.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <Scissors className="h-3 w-3" />
            拆小问
          </Button>
          {nextItem && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || nextItem.status === 'regrading'}
              title={`将${questionTitle}与${formatQuestionHeading(nextItem.questionNo)}合并`}
              onClick={() => onRequestMergeWithNext(item, nextItem)}
              className="h-6 max-sm:min-h-[40px] px-1.5 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <Merge className="h-3 w-3" />
              合下题
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            title="删除此误识别题"
            aria-label={`删除${questionTitle}`}
            onClick={() => onRequestDelete(item)}
            className="h-6 max-sm:min-h-[40px] max-sm:min-w-[40px] px-1.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
          >
            <Trash2 className="h-3 w-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}
