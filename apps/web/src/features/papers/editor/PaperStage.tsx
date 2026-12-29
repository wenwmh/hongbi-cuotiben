import { RotateCw, Check } from 'lucide-react';
import { PageViewer } from '@/components/PageViewer';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { Badge, Button } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import { PaperSplit } from './PaperSplit';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function PaperStage({ model }: { model: PaperWorkspaceModel }) {
  const { pageUrl, isDocxOnly } = model;
  const { papersPath, navigate, extractNarrowPane, setExtractNarrowPane, page, setPage } = model.data;
  const { promoteDraftToLibraryMutation, updateTemplateMutation, retryMutation } = model.mutations;
  const { paper } = model;

  return (
    <>
      {isDocxOnly && paper.status === 'done' && (
        <div
          data-slot="docx-paper-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/75 px-5 py-1.5 text-xs text-[var(--ink-secondary)]"
        >
          <div className="flex items-center gap-2">
            <Badge tone="info">Word 原生直导</Badge>
            <span>Word 原生导入试卷，可直接编辑题目或拍照补录新题。</span>
          </div>
        </div>
      )}

      {paper.sourceKind === 'draft' && (
        <div
          data-slot="draft-paper-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/75 px-5 py-2 text-xs"
        >
          <div className="flex items-center gap-2 text-[var(--ink-primary)]">
            <Badge tone="review">草稿试卷</Badge>
            <span>核对后可转为正式试卷。待确认题目需在题库单独入库。</span>
          </div>
          <Button
            size="sm"
            variant="brand"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            loading={promoteDraftToLibraryMutation.isPending}
            onClick={() => promoteDraftToLibraryMutation.mutate()}
          >
            <Check className="h-3.5 w-3.5" />
            转为正式卷
          </Button>
        </div>
      )}

      {/* 主体：左原卷图 + 题号索引条 + 中 LaTeX 编辑 + 右 KaTeX/SVG 预览 */}
      {paper.status === 'failed' ? (
        <div className="flex flex-1 items-center justify-center overflow-y-auto p-6">
          <div className="mx-auto w-full max-w-2xl">
            <ErrorDiagnosticPanel
              variant="card"
              title="试卷提取未能完成"
              error={paper.error}
              submissionLabel={paper.title}
              actions={
                <>
                  <Button
                    variant="secondary"
                    className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                    onClick={() => navigate(papersPath)}
                  >
                    返回试卷
                  </Button>
                  <Button
                    variant="primary"
                    className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                    disabled={updateTemplateMutation.isPending}
                    loading={retryMutation.isPending}
                    onClick={() => retryMutation.mutate()}
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    重新提取
                  </Button>
                </>
              }
            />
          </div>
        </div>
      ) : paper.status !== 'done' ? (
        paper.pageCount > 0 ? (
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            data-slot="paper-extracting-split"
            data-narrow-pane={extractNarrowPane}
          >
            {/* 窄屏（<1024px）提供提取进度 / 原卷预览顶部切换条 */}
            <div
              data-slot="paper-extract-narrow-switcher"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-4 py-2 lg:hidden"
            >
              <SegmentedControl
                aria-label="窄屏提取进度与原卷切换"
                size="xs"
                value={extractNarrowPane}
                onValueChange={setExtractNarrowPane}
                className="max-sm:[&_button]:min-h-[40px] max-sm:[&_button]:px-3 [&_button]:focus-visible:ring-[var(--brand)] [&_button]:focus-visible:ring-offset-1 [&_button]:focus-visible:ring-offset-[var(--bg-surface)]"
                options={[
                  { value: 'progress', label: '提取进度' },
                  { value: 'viewer', label: `原卷预览（${paper.pageCount} 页）` },
                ]}
              />
              <span className="truncate font-mono-data text-[12px] text-[var(--ink-muted)]">
                第 {page} / {paper.pageCount} 页
              </span>
            </div>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                className={cn(
                  'min-h-0 min-w-0 flex-col border-r border-[var(--border-default)] lg:flex lg:w-[50%]',
                  extractNarrowPane === 'viewer' ? 'flex w-full' : 'hidden',
                )}
              >
                <PageViewer
                  documentKey={paper.id}
                  imageUrl={pageUrl}
                  page={page}
                  totalPages={paper.pageCount}
                  onPageChange={setPage}
                />
              </div>
              <div
                className={cn(
                  'min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-5 sm:p-8 lg:flex lg:items-center lg:justify-center',
                  extractNarrowPane === 'progress' ? 'flex items-start justify-center lg:items-center' : 'hidden',
                )}
              >
                <TaskProgressPanel
                  mode="extract"
                  status={paper.status}
                  className="[&_li_p+p]:hidden"
                  progressText={model.progressText}
                  pageCount={paper.pageCount}
                  startedAt={resolveTaskStartedAt(paper.createdAt, paper.updatedAt)}
                  backLabel="返回列表，后台继续处理"
                  onBack={() => navigate(papersPath)}
                />
              </div>
            </div>
          </div>
        ) : (
          <div
            data-slot="paper-extracting-centered"
            className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] p-6 sm:p-8"
          >
            <TaskProgressPanel
              mode="extract"
              status={paper.status}
              className="[&_li_p+p]:hidden"
              progressText={model.progressText}
              pageCount={0}
              startedAt={resolveTaskStartedAt(paper.createdAt, paper.updatedAt)}
              backLabel="返回列表，后台继续处理"
              onBack={() => navigate(papersPath)}
            />
          </div>
        )
      ) : (
        <PaperSplit model={model} />
      )}
    </>
  );
}
