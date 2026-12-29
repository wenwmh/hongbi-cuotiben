import { AttemptQuestion, useAttemptView, type AttemptFocus } from '../../mistakes/AttemptView';
import { useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { cn } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { StudentImageLightbox, type LightboxImageItem } from '../studentUi';
import {
  deriveMistakeLearningState,
  MASTER_UNVERIFIED_CONFIRM_TEXT,
  requiresMasteryConfirmation,
} from '../mistakeLearningState';
import { StudentHintBottomSheet } from '../StudentHintBottomSheet';
import { useCorrectionDraft } from './useCorrectionDraft';
import { CorrectionHistory } from './CorrectionHistory';
import { CorrectionForm } from './CorrectionForm';
import { WorkbookHeader } from './WorkbookHeader';
import { MistakeAnswer } from './MistakeAnswer';

export interface WorkbookProps {
  userId: string | null;
  mistake: StudentMistakeView;
  focus?: AttemptFocus;
  pageIndex: number;
  totalCount: number;
  hideMobileBackBar?: boolean;
  hiddenOnMobile?: boolean;
  recheckingIndex: number | null;
  onRecheckExisting: (mistakeId: string, index: number) => void;
  onBack: () => void;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  onToggleFavorite: () => void;
  onToggleMastered: () => void;
  patching: boolean;
  onCorrected: (
    updated: StudentMistakeView,
    meta?: { isAsyncAiReview?: boolean; verdictLabel?: string },
  ) => void;
}

export function MistakeWorkbookSheet({
  userId,
  mistake: current,
  focus,
  pageIndex,
  totalCount,
  hideMobileBackBar = false,
  hiddenOnMobile = false,
  recheckingIndex,
  onRecheckExisting,
  onBack,
  onNavigatePrev,
  onNavigateNext,
  onToggleFavorite,
  onToggleMastered,
  patching,
  onCorrected,
}: WorkbookProps) {
  const { mistake, controls, status, showWarning } = useAttemptView(userId, current, focus);
  const questionRef = useRef<HTMLElement>(null);
  const [analysisExpanded, setAnalysisExpanded] = useState<boolean>(() => mistake.corrected);
  const [masterConfirmOpen, setMasterConfirmOpen] = useState(false);

  const [lightboxItems, setLightboxItems] = useState<LightboxImageItem[]>([]);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const draft = useCorrectionDraft({ userId, mistake, recheckingIndex, onCorrected });
  const learningState = deriveMistakeLearningState(mistake);
  const needConfirmToMaster = requiresMasteryConfirmation(learningState);

  const handleMasterActionClick = () => {
    if (mistake.mastered || !needConfirmToMaster) {
      onToggleMastered();
      return;
    }
    setMasterConfirmOpen(true);
  };

  // 历次作答由共享组件提供，在学生页内统一切换按钮的纸面与选中态。
  const attemptStyle = cn(
    '[&_button[aria-pressed]]:min-h-[44px] [&_button[aria-pressed]]:border-[var(--border-default)]',
    '[&_button[aria-pressed=true]]:bg-[var(--action-primary)]',
    status && '[&>div]:border-[var(--border-default)] [&>div]:bg-[var(--bg-surface)]',
  );
  if (status) return <div className={attemptStyle}>{status}</div>;

  return (
    <div className="space-y-2.5">
      {/* 手机竖屏返回目录顶条（< 768px） */}
      {!hideMobileBackBar && (
        <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-1.5 md:hidden">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[4px] px-2 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            返回错题目录
          </button>
          {pageIndex >= 0 && totalCount > 0 ? (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {pageIndex + 1} / {totalCount}
            </span>
          ) : pageIndex < 0 ? (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              剩余 {totalCount} 题
            </span>
          ) : null}
        </div>
      )}

      {/* 错题、解析与订正共用同一张书页 */}
      <article
        data-slot="mistake-workbook-sheet"
        data-learning-state={learningState}
        className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-5 py-6 shadow-[var(--shadow-card)] sm:px-9 sm:py-8"
      >
        <WorkbookHeader
          mistake={mistake}
          patching={patching}
          learningState={learningState}
          onToggleFavorite={onToggleFavorite}
          handleMasterActionClick={handleMasterActionClick}
          controls={controls && <div className={attemptStyle}>{controls}</div>}
        />

        <div aria-hidden="true" className="mt-5 border-t border-[var(--border-default)]" />

        {/* ==================== 2. 原题（直接印在白纸上，零外框；数理图优先干净矢量） ==================== */}
        <section ref={questionRef} className="border-b border-[var(--border-default)] py-5">
          <div className="mb-2.5 text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
            原题
          </div>
          {showWarning && (
            <p className="mb-2 text-sm text-[var(--verdict-wrong)]">原作业历史题面不可还原，以下为当前错题内容，题干、选项和小问可能与当时不同。</p>
          )}
          <AttemptQuestion mistake={mistake} />
        </section>

        <MistakeAnswer
          mistake={mistake}
          hiddenOnMobile={hiddenOnMobile}
          analysisExpanded={analysisExpanded}
          onToggle={() => setAnalysisExpanded(value => !value)}
        />

        <section className="pt-5">
          <CorrectionHistory
            mistake={mistake}
            patching={patching}
            recheckingIndex={recheckingIndex}
            onRecheckExisting={onRecheckExisting}
            handleMasterActionClick={handleMasterActionClick}
            onPreview={items => {
              setLightboxItems(items);
              setLightboxOpen(true);
            }}
          />
          <StudentHintBottomSheet mistakeId={mistake.id} questionRef={questionRef} />
          <CorrectionForm mistake={mistake} draft={draft} />
        </section>

        {/* 页脚：活页页码与前后翻题（支持当前驻留题已移出当前筛选列表时的友好提示与顺畅跳下一题） */}
        {(totalCount > 1 || pageIndex < 0) && (
          <footer className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3.5">
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">
              {pageIndex < 0
                ? `当前题已订正 · 本筛选剩余 ${totalCount} 题`
                : `第 ${pageIndex + 1} 题，共 ${totalCount} 题`}
            </span>
            {(totalCount > 1 || (pageIndex < 0 && totalCount > 0)) && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!onNavigatePrev}
                  onClick={onNavigatePrev}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一题
                </button>
                <button
                  type="button"
                  disabled={!onNavigateNext}
                  onClick={onNavigateNext}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-35 sm:min-h-[32px] cursor-pointer"
                >
                  下一题
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </footer>
        )}
      </article>

      {/* 未通过订正复查时，点击自评已掌握弹出二次确认弹窗（防误点假清零） */}
      <ConfirmDialog
        open={masterConfirmOpen}
        onOpenChange={setMasterConfirmOpen}
        title="确认先自评为已掌握？"
        description={MASTER_UNVERIFIED_CONFIRM_TEXT}
        cancelLabel="先继续订正"
        confirmLabel="确认自评已掌握"
        tone="brand"
        loading={patching}
        onConfirm={() => {
          setMasterConfirmOpen(false);
          onToggleMastered();
        }}
      />

      <StudentImageLightbox
        items={lightboxItems}
        initialIndex={0}
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}
