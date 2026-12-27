import { ChevronRight, Scissors } from 'lucide-react';
import { api } from '@/lib/api';
import { AnswerRegionManagerBar, PositionWarningBanner } from '../batches/AnswerRegionManagerBar';
import { AnswerSlicePreview } from '@/components/CompositeQuestionView';
import { CompactStemSection } from '../batches/CompactReviewEvidence';
import { cn } from '@/components/ui/utils';
import { CollapseMotion } from '@/components/ui/motion';
import type { GradeCardProps } from './gradeCard';
import type { GradeDraft } from './useGradeDraft';
import type { GradeEvidence } from './useGradeEvidence';

export function GradeInk({ card, draft, evidence }: {
  card: GradeCardProps;
  draft: GradeDraft;
  evidence: GradeEvidence;
}) {
  const {
    item, selected, activeRegionIndex = null, deletingRegionIndex = null, onJumpPage,
    onSelectRegion,
  } = card;
  const { inkOpen, setInkOpen, inkTrigger, stemOpen, setStemOpen } = draft;
  const {
    distinctPages, isObjective, positionWarning, hasInk, deferInk, regionActionsDisabled, recropDisabled,
    recrop, recropReplaceAll, handleCardDeleteRegion, recognizedStemLatex, hasStemBlock,
    paperFigureImageUrl,
  } = evidence;
  return (
    <>
      {positionWarning && (
        <PositionWarningBanner
          warning={positionWarning}
          onLocateOriginal={() => {
            const targetPage = distinctPages[0] ?? item.page ?? 1;
            onJumpPage(targetPage);
          }}
          onRecrop={hasInk && !deferInk ? undefined : recrop}
          recropDisabled={recropDisabled}
        />
      )}

      {/* 5. 学生原卷作答切片（大题/存疑题/定位待确认题紧凑展示；清晰选择/填空题默认收起至下方轻按钮） */}
      {hasInk && !deferInk ? (
        <div onClick={(e) => e.stopPropagation()} className="space-y-1.5 border-t border-[var(--border-default)]/55 pt-1.5">
          {isObjective && <p className="text-xs text-[var(--ink-muted)]">正常涂改不扣分</p>}
          <AnswerSlicePreview
            src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
            label="学生原卷作答与辅助线切片"
            compact
            className="[&_img]:max-h-28"
            onRecrop={recrop}
            recropDisabled={recropDisabled}
          />
          {item.answerRegions && item.answerRegions.length > 0 && (
            <AnswerRegionManagerBar
              regions={item.answerRegions}
              activeRegionIndex={selected ? activeRegionIndex : null}
              deletingIndex={deletingRegionIndex}
              disabled={regionActionsDisabled}
              onSelectRegion={onSelectRegion ? (idx, page) => onSelectRegion(item, idx, page) : undefined}
              onDeleteRegion={handleCardDeleteRegion}
              onRecropReplaceAll={recropReplaceAll}
            />
          )}
        </div>
      ) : !hasInk && selected && recrop ? (
        <button
          type="button"
          disabled={recropDisabled}
          className="inline-flex min-h-7 items-center gap-1 text-xs text-[var(--brand-ink)] hover:text-[var(--brand)] disabled:pointer-events-none disabled:opacity-45 max-sm:min-h-10 cursor-pointer"
          onClick={(event) => {
            event.stopPropagation();
            recrop();
          }}
        >
          <Scissors className="size-3.5" /> 框选作答切片
        </button>
      ) : null}

      {/* 6. 客观题（选择/填空）轻辅助展开条 + 默认收拢原题/按需切片 */}
      {((isObjective && hasStemBlock) || (hasInk && deferInk)) && (
        <div
          data-slot="compact-auxiliary-toggles"
          onClick={(e) => e.stopPropagation()}
          className="space-y-1.5 border-t border-[var(--border-default)]/50 pt-1.5"
        >
          <div className="flex flex-wrap items-center gap-3">
            {isObjective && hasStemBlock && (
              <button
                type="button"
                aria-expanded={stemOpen}
                onClick={() => setStemOpen((v) => !v)}
                className="inline-flex min-h-7 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10 cursor-pointer"
              >
                <ChevronRight
                  className={cn('size-3.5 motion-safe:transition-transform', stemOpen && 'rotate-90')}
                />
                {stemOpen ? '收起原题' : '查看原题'}
              </button>
            )}
            {hasInk && deferInk && (
              <button
                ref={inkTrigger}
                type="button"
                aria-label={inkOpen ? '收起原卷切片' : '查看原卷切片'}
                aria-expanded={inkOpen}
                onClick={() => setInkOpen((open) => !open)}
                className="inline-flex min-h-7 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] max-sm:min-h-10 cursor-pointer"
              >
                {inkOpen ? '收起原卷笔迹 ▾' : '按需查看原卷笔迹 ▸'}
              </button>
            )}
          </div>
          {isObjective && hasStemBlock && (
            <CompactStemSection
              isObjective
              paperQuestion={item.paperQuestion ?? null}
              recognizedStemLatex={recognizedStemLatex}
              figureImageUrl={paperFigureImageUrl}
              expanded={stemOpen}
              onToggle={() => setStemOpen((v) => !v)}
            />
          )}
          {hasInk && deferInk && (
            <CollapseMotion open={inkOpen} triggerRef={inkTrigger}>
              <div className="space-y-1.5">
                <AnswerSlicePreview
                  src={api.resultSliceUrl(item.id, { cacheBust: item.answerSliceKey || item.updatedAt })}
                  label="学生原卷作答与辅助线切片"
                  compact
                  className="[&_img]:max-h-28"
                  onRecrop={recrop}
                  recropDisabled={recropDisabled}
                />
                {item.answerRegions && item.answerRegions.length > 0 && (
                  <AnswerRegionManagerBar
                    regions={item.answerRegions}
                    activeRegionIndex={selected ? activeRegionIndex : null}
                    deletingIndex={deletingRegionIndex}
                    disabled={regionActionsDisabled}
                    onSelectRegion={onSelectRegion ? (idx, page) => onSelectRegion(item, idx, page) : undefined}
                    onDeleteRegion={handleCardDeleteRegion}
                    onRecropReplaceAll={recropReplaceAll}
                  />
                )}
              </div>
            </CollapseMotion>
          )}
        </div>
      )}

      {/* 7. 解答题/大题原题（默认收起为单行摘要，点击展开全文） */}
      {!isObjective && hasStemBlock && (
        <CompactStemSection
          isObjective={false}
          paperQuestion={item.paperQuestion ?? null}
          recognizedStemLatex={recognizedStemLatex}
          figureImageUrl={paperFigureImageUrl}
          expanded={stemOpen}
          onToggle={() => setStemOpen((v) => !v)}
        />
      )}
    </>
  );
}
