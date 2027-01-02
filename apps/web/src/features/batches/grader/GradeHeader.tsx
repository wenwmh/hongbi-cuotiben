import { Link } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, RotateCw, ChevronRight, ChevronLeft, CheckCircle2, FileCode2, Radio,
  Keyboard,
} from 'lucide-react';
import { Badge, Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { IconButton } from '@/components/ui/icon-button';
import { SubmissionPdfMenu } from '../lesson-print/SubmissionPdfMenu';
import { ClearCelebration } from '@/components/ui/motion';
import { GradeStudentClaim } from './GradeStudentClaim';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function GradeHeader({ model }: { model: GradeWorkspaceModel }) {
  const { subMeta, isLiveGrading, remainingCount, regradingCount, totalLabel, isVerifiedClear } = model;
  const { batchId, setShortcutsHelpOpen, connection, filter, dirtyResultIdsRef } = model.route;
  const { setPromoteOpen, pdfMenuOpen, setPdfMenuOpen } = model.dialogs;
  const { batchQuery, subQuery, batch, isCurrentSubmission, results } = model.data;
  const { selectedResultId } = model.selection;
  const { siblingSubs, subIdx, nextReviewSub, buildSiblingSubmissionUrl, executeGuardedNavigation } = model.navigation;
  const { triggerGuardedPdf } = model.pdf;
  const { totalScoreFlashing } = model.viewer;
  const { lesson } = model.printing;
  const { submission } = model;

  return (
    <header
      data-slot="proof-docbar"
      className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 max-sm:h-auto max-sm:flex-col max-sm:items-stretch max-sm:gap-0 sm:gap-2 sm:px-5"
    >
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-3">
        <Link
          to={`/batches/${batchId}`}
          aria-label="返回批次"
          onClick={(e) => {
            if (dirtyResultIdsRef.current.size > 0) {
              e.preventDefault();
              executeGuardedNavigation(`/batches/${batchId}`);
            }
          }}
          className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center shrink-0 items-center gap-1 rounded-[4px] px-1.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">返回批次</span>
        </Link>

        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--border-default)]" />

        <h1 className="min-w-0 max-w-[96px] truncate font-display text-sm font-semibold text-[var(--ink-primary)] sm:max-w-[260px] sm:text-[15px]">
          {submission.label}
        </h1>
        {batch && (
          <GradeStudentClaim batchId={batch.id} classId={batch.classId} submission={submission} />
        )}

        {isCurrentSubmission && submission.status === 'done' && results.length > 0 && (
          <span data-slot="grade-review-progress" className="shrink-0 whitespace-nowrap text-[12px] tabular-nums text-[var(--ink-secondary)] sm:text-xs">
            已核 {results.length - remainingCount - regradingCount}/{results.length}
          </span>
        )}
        <span
          className={cn(
            'shrink-0 whitespace-nowrap rounded-[3px] px-0.5 font-mono-data text-[12px] font-semibold tabular-nums text-[var(--brand)] transition-colors sm:px-1 sm:text-sm',
            totalScoreFlashing && 'hb-score-flash',
          )}
        >
          {totalLabel}
        </span>

        {regradingCount > 0 && (
          <span className="shrink-0 whitespace-nowrap text-[12px] font-medium tabular-nums text-[var(--verdict-info)] sm:text-xs">
            {regradingCount} 题重批中
          </span>
        )}
        {remainingCount > 0 ? (
          <Link
            className="shrink-0 whitespace-nowrap font-mono-data text-[12px] font-semibold tabular-nums text-[var(--verdict-review)] hover:underline sm:text-xs"
            to={`/batches/${batchId}/review?resultId=${encodeURIComponent(selectedResultId ?? '')}`}
            title="进入人工复核台"
          >
            {remainingCount} 题待裁
          </Link>
        ) : isVerifiedClear ? (
          <ClearCelebration>
            <span className="hidden items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--verdict-correct)] sm:inline-flex">
              <CheckCircle2 className="h-3.5 w-3.5" />
              本卷已核清
            </span>
          </ClearCelebration>
        ) : submission.status !== 'done' ? (
          <Badge tone={subMeta.tone} pulse={subMeta.pulse}>
            {subMeta.label}
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:justify-between max-sm:overflow-x-auto max-sm:pb-1 sm:gap-2">
        {isLiveGrading && connection === 'connected' && (
          <Badge tone="info" pulse className="hidden sm:inline-flex">
            <Radio className="h-3 w-3" />
            实时同步
          </Badge>
        )}
        {connection === 'reconnecting' && (
          <div className="inline-flex items-center gap-1">
            <Badge tone="review">
              <Radio className="h-3 w-3" />
              <span className="hidden sm:inline">重连中…</span>
            </Badge>
            <Button
              size="sm"
              variant="ghost"
              disabled={subQuery.isFetching}
              onClick={() => {
                void subQuery.refetch();
                void batchQuery.refetch();
              }}
              className="h-7 px-2 text-xs"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">刷新状态</span>
            </Button>
          </div>
        )}

        {(isVerifiedClear || filter === 'needs_review') && nextReviewSub && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              executeGuardedNavigation(`/batches/${batchId}/submissions/${nextReviewSub.id}?filter=review`)
            }
          >
            <span className="hidden sm:inline">下一份待核卷（{nextReviewSub.label}）</span>
            <span className="sm:hidden">下一待核</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        )}

        {siblingSubs.length > 1 && subIdx >= 0 && (
          <div className="flex items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
            <button
              type="button"
              disabled={subIdx <= 0}
              onClick={() => executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx - 1].id))}
              className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
              aria-label="上一份答卷"
              title="上一份答卷 ([)"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="px-1.5 font-mono-data text-[12px] tabular-nums text-[var(--ink-secondary)]">
              {subIdx + 1}/{siblingSubs.length}
              <span className="hidden sm:inline"> 卷</span>
            </span>
            <button
              type="button"
              disabled={subIdx >= siblingSubs.length - 1}
              onClick={() => executeGuardedNavigation(buildSiblingSubmissionUrl(siblingSubs[subIdx + 1].id))}
              className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center px-1.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
              aria-label="下一份答卷"
              title="下一份答卷 (])"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {batch && submission.status === 'done' && !batch.paperId && results.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!isCurrentSubmission}
            onClick={() => {
              if (!isCurrentSubmission) return;
              setPromoteOpen(true);
            }}
            className="hidden md:inline-flex"
          >
            <FileCode2 className="h-3.5 w-3.5" />
            沉淀进题库
          </Button>
        )}

        {submission.status === 'done' && (
          <SubmissionPdfMenu
            open={pdfMenuOpen} setOpen={setPdfMenuOpen} current={isCurrentSubmission}
            submission={submission} lesson={lesson} triggerGuardedPdf={triggerGuardedPdf}
          />
        )}

        <IconButton
          aria-label="快捷键速查"
          tooltip="阅卷快捷键速查"
          shortcut="?"
          onClick={() => setShortcutsHelpOpen(true)}
          className="border border-[var(--border-default)] max-sm:min-h-[40px] max-sm:min-w-[40px]"
        >
          <Keyboard className="h-3.5 w-3.5" />
        </IconButton>
      </div>
    </header>
  );
}
