import { Link } from 'react-router-dom';
import {
  ArrowLeft, RotateCw, FileSpreadsheet, FolderArchive, Download, Link2, Trash2, Wifi, WifiOff,
  ChevronDown, SlidersHorizontal, FileCode2, BookMarked, MoreHorizontal,
} from 'lucide-react';
import { assessmentNames } from '../desk/AssessmentFields';
import { api } from '@/lib/api';
import { batchReviewApi } from '@/lib/batchReviewApi';
import { Badge, Button, buttonVariants } from '@/components/ui/primitives';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { formatAssessmentDisplayTitle } from '../BatchesPage';
import type { useSubmissionActions } from './useSubmissionActions';
import type { useBatchStrategy } from './useBatchStrategy';
import type { useBatchPapers } from './useBatchPapers';
import type { useBatchExports } from './useBatchExports';
import type { LoadedBatch } from './useBatchDetail';

export function BatchHeader({ detail, actions, strategy, papers, downloads }: {
  detail: LoadedBatch;
  actions: ReturnType<typeof useSubmissionActions>;
  strategy: ReturnType<typeof useBatchStrategy>;
  papers: ReturnType<typeof useBatchPapers>;
  downloads: ReturnType<typeof useBatchExports>;
}) {
  const {
    batchId, connection, batchQuery, statsQuery, association, assignmentDetail, assignmentReady,
    batch, summary,
  } = detail;
  const { setDeleteBatchOpen, retryFailedLock, retryFailedBatchMutation } = actions;
  const { openStrategy } = strategy;
  const { openLinkPaper, setPromoteModalOpen } = papers;
  const { exportMenuOpen, setExportMenuOpen, exporting, handleExportMistakeWorksheets, handleExport } = downloads;

  const exportLabel = exporting
    ? exporting === 'csv'
      ? '导出 CSV…'
      : exporting === 'zip-detailed'
        ? '打包讲评 ZIP…'
        : exporting === 'mistakes-zip'
          ? '打包错题巩固卷…'
          : '打包 ZIP…'
    : '导出成绩与批注';

  return (
    <header className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)]">
      <div className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Link
            to="/batches"
            className="inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
            aria-label="返回作业与阅卷"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-serif text-[20px] sm:text-[22px] font-semibold tracking-tight text-[var(--ink-primary)]">
                {formatAssessmentDisplayTitle(assignmentDetail?.title ?? batch.title, batch.createdAt)}
              </h1>
              {connection === 'connected' && summary.running > 0 && (
                <Badge tone="info" pulse>
                  <Wifi className="h-3 w-3" />
                  实时批改同步
                </Badge>
              )}
              {connection === 'reconnecting' && (
                <div className="inline-flex items-center gap-1.5">
                  <Badge tone="review">
                    <WifiOff className="h-3 w-3" />
                    重连中…
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={batchQuery.isFetching}
                    onClick={() => {
                      void batchQuery.refetch();
                      void statsQuery.refetch();
                      association.refresh();
                    }}
                    className="h-6 px-2 text-xs"
                  >
                    <RotateCw className="h-3 w-3" />
                    刷新状态
                  </Button>
                </div>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--ink-muted)]">
              <span>{association.description}</span>
              {batch.assessmentSource && <span>· {assessmentNames[batch.assessmentSource]}</span>}
              {batch.assessmentDate && <time>· {batch.assessmentDate}</time>}
              <span aria-hidden="true" className="text-[var(--border-strong)]">·</span>
              {batch.paper ? (
                <Link to={`/papers/${batch.paper.id}`} className="truncate text-[var(--brand)] hover:underline">
                  {batch.paper.title}
                </Link>
              ) : (
                <span>未关联试卷</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary.needsReview > 0 ? (
            <Link
              to={`/batches/${batchId}/review`}
              className={cn(buttonVariants({ variant: 'primary', size: 'sm' }), 'max-sm:min-h-[40px]')}
            >
              人工复核台 · {summary.needsReview} 项
            </Link>
          ) : summary.failed > 0 ? (
            <Button
              size="sm"
              variant="primary"
              className="max-sm:min-h-[40px]"
              disabled={retryFailedBatchMutation.isPending || retryFailedLock.locked}
              loading={retryFailedBatchMutation.isPending || retryFailedLock.locked}
              onClick={() => retryFailedLock.trigger(() => retryFailedBatchMutation.mutate())}
            >
              <RotateCw className="h-3.5 w-3.5" />
              重试失败卷（{summary.failed}）
            </Button>
          ) : null}

          <DropdownMenu open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant={summary.needsReview === 0 && summary.failed === 0 && summary.done > 0 ? 'primary' : 'secondary'}
                className="max-sm:min-h-[40px]"
                disabled={Boolean(exporting) || summary.done === 0}
                loading={Boolean(exporting)}
              >
                <Download className="h-3.5 w-3.5" />
                {exportLabel}
                <ChevronDown className="h-3 w-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[260px]">
              <DropdownMenuLabel>全班成绩与红笔卷导出</DropdownMenuLabel>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'csv')}
                  onClick={(e) => { e.preventDefault(); setExportMenuOpen(false); void handleExport('csv'); }}
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  导出成绩表 (.csv)
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'zip', 'compact')}
                  onClick={(e) => { e.preventDefault(); setExportMenuOpen(false); void handleExport('zip', 'compact'); }}
                >
                  <FolderArchive className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  打包全部红笔批注卷 (.zip)
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <a
                  href={api.batchExportUrl(batch.id, 'zip', 'detailed')}
                  onClick={(e) => { e.preventDefault(); setExportMenuOpen(false); void handleExport('zip', 'detailed'); }}
                >
                  <FolderArchive className="h-3.5 w-3.5 text-[var(--brand)]" />
                  导出讲评批注卷 ZIP（附扣分理由）
                </a>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <a
                  href={batchReviewApi.mistakeWorksheetsZipUrl(batch.id)}
                  onClick={(e) => { e.preventDefault(); setExportMenuOpen(false); void handleExportMistakeWorksheets(); }}
                >
                  <BookMarked className="h-3.5 w-3.5 text-[var(--brand)]" />
                  批量导出个人错题巩固卷 (.zip)
                </a>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="secondary"
                aria-label="更多批次操作"
                className="max-sm:min-h-[40px]"
              >
                <MoreHorizontal className="h-4 w-4" />
                <span className="hidden sm:inline">更多</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[190px]">
              {summary.needsReview > 0 && summary.failed > 0 && (
                <DropdownMenuItem
                  disabled={retryFailedBatchMutation.isPending || retryFailedLock.locked}
                  onSelect={() => retryFailedLock.trigger(() => retryFailedBatchMutation.mutate())}
                >
                  <RotateCw className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  重试失败卷（{summary.failed}）
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={openStrategy}>
                <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                批改策略
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={openLinkPaper}>
                <Link2 className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                {batch.paper ? '切换关联试卷' : '关联结构化试卷'}
              </DropdownMenuItem>
              {!batch.paperId && summary.done > 0 && (
                <DropdownMenuItem onSelect={() => setPromoteModalOpen(true)}>
                  <FileCode2 className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  沉淀进题库
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!assignmentReady || summary.running > 0}
                className="text-[var(--verdict-wrong)] focus:text-[var(--verdict-wrong)]"
                onSelect={() => setDeleteBatchOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除整个阅卷任务
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
}
