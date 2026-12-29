import { Group, Panel, Separator } from 'react-resizable-panels';
import { Plus, Rows3 } from 'lucide-react';
import { PageViewer } from '@/components/PageViewer';
import { TaskProgressPanel, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { Switch } from '@/components/ui/controls';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SameQuestionNav } from '../SameQuestionNav';
import './grader.css';
import { QuestionNav } from './QuestionNav';
import { ResultList } from './ResultList';
import type { GradeWorkspaceModel } from '../SubmissionGradePage';

export function GradeSplit({ model }: { model: GradeWorkspaceModel }) {
  const { imageUrl, isLiveGrading, remainingCount } = model;
  const {
    batchId, navigate, queryClient, push, autoAdvanceOnReview, setAutoAdvanceOnReview, cardsScrollRef,
    focusAnchorSeq, splitLayout, narrowPane, filter, setActionHost, compactConfirmed,
    setCompactConfirmed, singleQuestion, setSingleQuestion, dirtyResultIdsRef, setSpeedSession, sameQuestionScope, setSameQuestionScope,
  } = model.route;
  const { setAddOpen, setAddPage, setAddFieldErrors, setAddFormError } = model.dialogs;
  const { isCurrentSubmission, results } = model.data;
  const { filteredResults, selectedResult, safePage } = model.selection;
  const { sameQuestionEntries, handleGuardedFilterChange, jumpToSameQuestion } = model.navigation;
  const { handleViewerPageChange, handleSelectAnchor, pageAnchors, pageAnswerRegions, preloadUrls } = model.viewer;
  const { submission } = model;

  return (
    <>
      {/* 主舞台：批改中且尚无已渲染页图时居中展示 4 阶段进度台；其余保持左原卷 + 右校样边批栏 */}
      {isLiveGrading && results.length === 0 && submission.pageCount === 0 ? (
        <div
          data-slot="submission-grading-centered"
          className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] p-6 sm:p-8"
        >
          <TaskProgressPanel
            mode="grade"
            status={submission.status}
            progressText={submission.progressText}
            pageCount={0}
            startedAt={resolveTaskStartedAt(submission.createdAt, submission.updatedAt)}
            backLabel="返回批次详情，后台继续批改"
            onBack={() => navigate(`/batches/${batchId}`)}
          />
        </div>
      ) : (
        <Group
          data-slot="grade-split-group"
          orientation="horizontal"
          defaultLayout={splitLayout.defaultLayout}
          onLayoutChanged={splitLayout.onLayoutChanged}
          className={cn(
            'min-h-0 flex-1 overflow-hidden',
            narrowPane === 'viewer'
              ? 'max-lg:[&>#cards]:!hidden max-lg:[&>#viewer]:!flex'
              : 'max-lg:[&>#viewer]:!hidden max-lg:[&>#cards]:!flex',
          )}
        >
          <Panel id="viewer" defaultSize="56%" minSize="30%" className="min-w-0">
            <div className="h-full w-full" onMouseDownCapture={model.selection.preserveDraftFocus}>
              <PageViewer
                documentPending={!isCurrentSubmission}
                documentKey={submission.id}
                imageUrl={imageUrl}
                page={safePage}
                totalPages={Math.max(1, submission.pageCount)}
                onPageChange={handleViewerPageChange}
                pageAnchors={pageAnchors}
                answerRegions={pageAnswerRegions}
                onSelectAnchor={handleSelectAnchor}
                onSelectRegion={handleSelectAnchor}
                focusAnchorSeq={focusAnchorSeq}
                preloadUrls={preloadUrls}
              />
            </div>
          </Panel>

          <Separator className="hb-resize-handle hidden lg:block" aria-label="拖拽调节左右分栏宽度" />

          <Panel
            id="cards"
            style={{ overflow: 'hidden' }}
            defaultSize="44%"
            minSize="28%"
            className="flex min-w-0 flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] lg:min-w-[340px]"
          >
            {/* 边批栏顶条：题目筛选 + 紧凑开关 + 补漏题 */}
            {!(isLiveGrading && results.length === 0) && (
              <div className="shrink-0 space-y-1.5 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl
                    aria-label="题目筛选"
                    size="xs"
                    value={filter}
                    onValueChange={(next) => handleGuardedFilterChange(next)}
                    className="max-sm:min-h-[40px] max-sm:[&_button]:min-h-[36px]"
                    options={[
                      { value: 'all', label: `全部（${results.length}）` },
                      {
                        value: 'needs_review',
                        label: `存疑（${remainingCount}）`,
                      },
                      {
                        value: 'wrong',
                        label: `失分（${results.filter((r) => ['wrong', 'partial', 'blank'].includes(r.verdict)).length}）`,
                      },
                    ]}
                  />
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(!singleQuestion || filteredResults.length > 1) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-pressed={!singleQuestion}
                        onClick={() => {
                          if (dirtyResultIdsRef.current.size || queryClient.isMutating({ mutationKey: ['grade-result', submission.id] })) {
                            push('请先保存当前改动，等待保存完成后再切换视图', 'info');
                            return;
                          }
                          setSingleQuestion(!singleQuestion);
                          setCompactConfirmed(null);
                        }}
                      >
                        <Rows3 className="size-4" />
                        {singleQuestion ? '整卷列表' : '逐题核分'}
                      </Button>
                    )}
                    {!singleQuestion && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-pressed={compactConfirmed ?? false}
                        title={compactConfirmed
                          ? '关闭紧凑已核题，恢复全部题目完整展开'
                          : '将非当前且已定分无异议的题目折叠为单行，聚焦存疑与分歧题'}
                        className="aria-pressed:border-[var(--brand)] aria-pressed:bg-[var(--brand-tint)] aria-pressed:text-[var(--brand)]"
                        onClick={() => setCompactConfirmed((v) => !v)}
                      >
                        紧凑已核题
                      </Button>
                    )}
                    {submission.status === 'done' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!isCurrentSubmission}
                        className="shrink-0 max-sm:min-h-[40px]"
                        onClick={() => {
                          if (!isCurrentSubmission) return;
                          setAddPage(String(safePage));
                          setAddFieldErrors({});
                          setAddFormError(undefined);
                          setAddOpen(true);
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        补漏题
                      </Button>
                    )}
                  </div>
                </div>
                <div
                  data-slot="grade-filter-meta-row"
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-[12px] leading-snug text-[var(--ink-muted)]"
                >
                  <label className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[var(--ink-secondary)] cursor-pointer select-none">
                    <Switch
                      className="rounded-[4px] [&>span]:rounded-[3px]"
                      checked={autoAdvanceOnReview}
                      onCheckedChange={setAutoAdvanceOnReview}
                    />
                    <span>改判后自动跳下一道存疑题</span>
                  </label>
                  <span
                    data-slot="grade-shortcut-hint"
                    className="hidden xl:inline font-mono-data text-[12px] whitespace-nowrap text-[var(--ink-muted)]"
                  >
                    J/K 切题 · R 过程分 · ⌘Z 撤销
                  </span>
                </div>
                {isCurrentSubmission && selectedResult && singleQuestion && <QuestionNav model={model} />}
                {isCurrentSubmission && selectedResult && sameQuestionEntries.length > 1 && (
                  <SameQuestionNav
                    questionNo={selectedResult.questionNo}
                    entries={sameQuestionEntries}
                    currentSubmissionId={submission.id}
                    scope={sameQuestionScope}
                    onScopeChange={setSameQuestionScope}
                    onStartSpeedGrading={() => {
                      if (dirtyResultIdsRef.current.size || queryClient.isMutating({ mutationKey: ['grade-result'] })) {
                        push('请先保存当前改动，等待保存完成后再快判', 'info');
                        return;
                      }
                      setSpeedSession({ batchId: submission.batchId, questionNo: selectedResult.questionNo, entries: sameQuestionEntries });
                    }}
                    onJump={(entry) => jumpToSameQuestion(entry, false)}
                  />
                )}
              </div>
            )}

            <div
              ref={cardsScrollRef}
              data-slot="grade-cards-scroll"
              onBlurCapture={(event) => {
                // 弹窗自动聚焦取消按钮时，分数、步骤和评语都应留在本地等候裁决。
                if (singleQuestion && model.route.pendingLeaveTarget?.kind === 'question') event.stopPropagation();
              }}
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-surface)]',
                isLiveGrading && results.length === 0
                  ? 'flex items-center justify-center p-5'
                  : submission.status === 'failed' || filteredResults.length === 0
                    ? 'p-5'
                    : 'divide-y divide-[var(--border-default)] pb-20 scroll-pb-20',
              )}
            >
              <ResultList model={model} />
            </div>
            <div ref={setActionHost} data-slot="grade-confirm-anchor" className="shrink-0 empty:hidden" />
          </Panel>
        </Group>
      )}
    </>
  );
}
