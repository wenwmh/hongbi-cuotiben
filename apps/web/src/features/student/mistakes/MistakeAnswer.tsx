import { AttemptFeedback, hasAttemptFeedback } from '../../mistakes/AttemptView';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { type EnrichedStudentMistakeView } from '@/lib/studentApi';
import { MathText } from '@/components/MathText';
import { StudentAnswerSlice } from '../StudentAnswerSlice';

export function MistakeAnswer({
  mistake, hiddenOnMobile, analysisExpanded, onToggle,
}: {
  mistake: StudentMistakeView;
  hiddenOnMobile: boolean;
  analysisExpanded: boolean;
  onToggle: () => void;
}) {
  const enrichedMistake = mistake as EnrichedStudentMistakeView;
  const allowShowAnswers = mistake.source ? mistake.source.showAnswers : true;
  const hasVisibleAnalysis = allowShowAnswers && hasAttemptFeedback(mistake);

  return (
    <section className="border-b border-[var(--border-default)] py-5">
      <div className="mb-2.5 flex items-center gap-2 text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
        <span>我的作答与批改点评</span>
        <span className="rounded-[3px] border border-[var(--verdict-wrong-border)] px-1.5 py-0 text-[12px] tracking-normal text-[var(--verdict-wrong)]">
          原卷错解
        </span>
      </div>

      {mistake.studentWrongLatex ? (
        <div className="max-w-full overflow-x-auto border-l-2 border-[var(--verdict-wrong-border)] pl-3.5 font-editorial-serif text-[14.5px] leading-[1.9] text-[var(--ink-primary)]">
          <MathText text={mistake.studentWrongLatex} />
        </div>
      ) : !enrichedMistake.answerSliceUrl ? (
        <p className="text-xs text-[var(--ink-muted)]">未记录当时作答原文</p>
      ) : null}

      {enrichedMistake.answerSliceUrl && (
        <StudentAnswerSlice src={enrichedMistake.answerSliceUrl} hiddenOnMobile={hiddenOnMobile} />
      )}

      {/* 严格遵守 showAnswers=false 防泄题；有解析时用浅朱砂纸块点明（无刺眼粗红框），支持折叠防偷看 */}
      {!allowShowAnswers ? (
        <p className="mt-3 text-xs text-[var(--ink-muted)]">
          本次作业暂未公开参考解析，请先独立推导完成订正。
        </p>
      ) : hasVisibleAnalysis ? (
        <div
          data-slot="mistake-diagnostic-tint"
          className="mt-3.5 rounded-[4px] bg-[var(--verdict-wrong-tint)] px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--verdict-wrong)]">
              症结点破与标准解析
            </span>
            <button
              type="button"
              aria-expanded={analysisExpanded}
              onClick={onToggle}
              className="inline-flex min-h-[44px] items-center gap-1 py-1 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {analysisExpanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  <span>收起标准解析</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  <span>查看标准解析</span>
                </>
              )}
            </button>
          </div>
          {analysisExpanded && (
            <div className="mt-2 max-w-full overflow-x-auto border-t border-[var(--verdict-wrong-border)]/60 pt-2 font-editorial-serif text-[13.5px] leading-[1.85] text-[var(--ink-primary)]">
              <AttemptFeedback mistake={mistake} />
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
