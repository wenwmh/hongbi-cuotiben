import { PaperEditorFocusRail } from '../PaperEditorFocusRail';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Plus, RotateCw, Camera, FileCode2 } from 'lucide-react';
import { PageViewer } from '@/components/PageViewer';
import { ContentSoftSwap } from '@/components/ui/motion';
import { Button, EmptyState } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from '../../paper-builder/editorFocus';
import { QuestionEditorPane } from '../../paper-builder/QuestionEditorPane';
import { PaperOutline } from './PaperOutline';
import type { PaperWorkspaceModel } from '../PaperEditorPage';

export function PaperSplit({ model }: { model: PaperWorkspaceModel }) {
  const {
    activeQ, pageUrl, hasVisualSourcePanel, isSourceRenderFailed, effectiveShowSourceViewer,
    guardDirtyAction, openSmartMerge, handleOutlineQuestionClick,
  } = model;
  const {
    paperId, queryClient, layout, redraws, editorLayout, addQuestionLock, setSelectedQid,
    focusPartRequest, recropRequest, setRecropRequest, editorRevision, setEditorRevision,
    setPhotoCaptureOpen, setSelectionAnchorQid, activeEditorHandleRef, source, page, setPage,
    narrowPane, setNarrowPane, questions,
  } = model.data;
  const { updateTemplateMutation, addQuestionMutation, retryMutation } = model.mutations;
  const { paper } = model;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-narrow-pane={narrowPane}>
      {source.notice}
      {/* 半屏/窄屏（<1024px）提供清晰的原卷对照 / 题目编辑切换条；纯 Word 卷或无原卷题库组卷自动隐藏 */}
      {hasVisualSourcePanel && (
        <div
          data-slot="paper-narrow-switcher"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-4 py-2 lg:hidden"
        >
          <SegmentedControl
            aria-label="窄屏原卷与编辑切换"
            size="xs"
            value={narrowPane}
            onValueChange={setNarrowPane}
            className="max-sm:[&_button]:min-h-[40px] max-sm:[&_button]:px-3 [&_button]:focus-visible:ring-[var(--brand)] [&_button]:focus-visible:ring-offset-1 [&_button]:focus-visible:ring-offset-[var(--bg-surface)]"
            options={[
              { value: 'editor', label: '题目编辑' },
              {
                value: 'viewer',
                label:
                  paper.pageCount > 0
                    ? `原卷对照（${paper.pageCount} 页）`
                    : isSourceRenderFailed
                      ? '原卷对照（渲染失败）'
                      : '原卷对照（渲染中）',
              },
            ]}
          />
          {activeQ && (
            <span className="truncate font-mono-data text-[12px] text-[var(--ink-muted)]">
              当前：第 {activeQ.no} 题
            </span>
          )}
        </div>
      )}

      <Group
        data-slot="paper-split-group"
        orientation="horizontal"
        defaultLayout={effectiveShowSourceViewer ? editorLayout.defaultLayout : undefined}
        onLayoutChanged={effectiveShowSourceViewer ? editorLayout.onLayoutChanged : undefined}
        className={cn(
          'min-h-0 flex-1 overflow-hidden',
          // react-resizable-panels v4 会把 Panel 的 className 挂在内层 div 上，外层 [data-panel] 仍占 flex-grow；
          // 在 <1024px 下直接控制外层 #paper-viewer / #paper-editor 的显隐，彻底避免出现空白分栏占位。
          hasVisualSourcePanel && narrowPane === 'viewer'
            ? 'max-lg:[&>#paper-editor]:!hidden max-lg:[&>#paper-viewer]:!flex'
            : 'max-lg:[&>#paper-viewer]:!hidden max-lg:[&>#paper-editor]:!flex',
          !effectiveShowSourceViewer && narrowPane === 'viewer' && 'lg:[&>#paper-viewer]:!hidden',
        )}
      >
        {/* 左：原试卷高清阅读（宽屏可一键收起，窄屏可通过顶部分段条切至原卷对照；无原卷题库组卷不展示空白面板） */}
        {hasVisualSourcePanel && (effectiveShowSourceViewer || narrowPane === 'viewer') && (
          <>
            <Panel
              id="paper-viewer"
              defaultSize="34%"
              minSize="20%"
              className="flex h-full min-w-0 flex-col"
            >
              <PageViewer
                documentKey={paper.id}
                imageUrl={pageUrl}
                page={page}
                totalPages={paper.pageCount}
                onPageChange={setPage}
                onImageAvailability={source.onImageAvailability}
                emptyState={isSourceRenderFailed ? 'failed' : 'waiting'}
                emptyAction={
                  isSourceRenderFailed ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={updateTemplateMutation.isPending}
                      loading={retryMutation.isPending}
                      onClick={() => retryMutation.mutate()}
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                      重新提取
                    </Button>
                  ) : undefined
                }
              />
            </Panel>
            {effectiveShowSourceViewer && (
              <Separator className="hb-resize-handle hidden lg:block" aria-label="拖拽调节原卷与编辑区宽度" />
            )}
          </>
        )}

        {/* 题号树状大纲栏 + 编辑预览区 */}
        <Panel
          id="paper-editor"
          defaultSize={effectiveShowSourceViewer ? '66%' : '100%'}
          minSize="40%"
          className="flex min-w-0 flex-col sm:flex-row overflow-hidden"
        >
          {layout.focus && (
            <PaperEditorFocusRail questions={questions} activeId={activeQ?.id}
              expanded={layout.expanded} onToggle={layout.toggleOutline} onSelect={handleOutlineQuestionClick} />
          )}
          <PaperOutline model={model} />
          {activeQ ? (
            <ContentSoftSwap
              swapKey={activeQ.id}
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            >
            <QuestionEditorPane
              focusLayout={layout.focus && !source.unavailable}
              sourceUnavailable={source.unavailable}
              onRequestSplit={(open) => guardDirtyAction({ kind: 'split_question', open })}
              redraws={redraws}
              key={`${activeQ.id}:${editorRevision}`}
              paperId={paper.id}
              subject={paper.subject}
              pageCount={paper.pageCount}
              currentPage={page}
              question={activeQ}
              nextQuestion={questions[questions.findIndex((x) => x.id === activeQ.id) + 1] ?? null}
              focusPartRequest={focusPartRequest}
              recropRequest={recropRequest}
              onConsumeRecropRequest={(seq) =>
                setRecropRequest((prev) => (prev?.seq === seq ? null : prev))
              }
              editorHandleRef={activeEditorHandleRef}
              onDeleted={(deletedId) => {
                const index = questions.findIndex((item) => item.id === deletedId);
                const next = questions[index + 1] ?? questions[index - 1];
                setSelectedQid(next?.id ?? null);
                setSelectionAnchorQid(null);
                if (next) {
                  requestAnimationFrame(() => {
                    const nextFocus = document.querySelector<HTMLElement>('#paper-outline-tree-list button[aria-current="true"]')
                      ?? document.querySelector<HTMLElement>('#paper-outline-tree-list');
                    nextFocus?.focus({ preventScroll: true });
                  });
                } else {
                  requestAnimationFrame(() => {
                    document.querySelector<HTMLElement>('[data-slot="paper-empty-actions"] button')?.focus({ preventScroll: true });
                  });
                }
              }}
              onStaleReload={async () => {
                await queryClient.refetchQueries({ queryKey: ['paper', paperId] });
                setEditorRevision((v) => v + 1);
              }}
              onSelectQuestion={(qid, rebuild) => {
                setSelectedQid(qid);
                setSelectionAnchorQid(qid);
                if (rebuild) setEditorRevision((v) => v + 1);
              }}
              onRequestMerge={openSmartMerge}
            />
            </ContentSoftSwap>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<FileCode2 className="h-6 w-6" />}
                title="试卷中暂无题目"
                action={
                  <div data-slot="paper-empty-actions" className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      variant="secondary"
                      className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                      onClick={() => setPhotoCaptureOpen(true)}
                    >
                      <Camera className="h-4 w-4 text-[var(--brand)]" />
                      拍照录题
                    </Button>
                    <Button
                      variant="primary"
                      className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
                      loading={addQuestionMutation.isPending || addQuestionLock.locked}
                      disabled={addQuestionMutation.isPending || addQuestionLock.locked}
                      onClick={() => addQuestionLock.trigger(() => addQuestionMutation.mutate())}
                    >
                      <Plus className="h-4 w-4" />
                      添加第一道题
                    </Button>
                  </div>
                }
              />
            </div>
          )}
        </Panel>
      </Group>
    </div>
  );
}
