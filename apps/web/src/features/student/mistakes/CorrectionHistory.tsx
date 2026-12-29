import { useMemo } from 'react';
import { CheckCheck, PenLine } from 'lucide-react';
import { studentApi } from '@/lib/studentApi';
import { formatDateTime } from '@/lib/format';
import { reviewVerdictMeta } from '@/lib/mistakesApi';
import { Button, cn } from '@/components/ui/primitives';
import { MathText } from '@/components/MathText';
import { SafeImage } from '@/components/SafeImage';
import { type LightboxImageItem } from '../studentUi';
import { AI_PASS_DISCLAIMER } from '../mistakeLearningState';
import type { WorkbookProps } from './MistakeWorkbookSheet';

export function CorrectionHistory({
  mistake, patching, recheckingIndex, onRecheckExisting, handleMasterActionClick, onPreview,
}: Pick<WorkbookProps, 'mistake' | 'patching' | 'recheckingIndex' | 'onRecheckExisting'> & {
  handleMasterActionClick: () => void;
  onPreview: (items: LightboxImageItem[]) => void;
}) {
  const reversedCorrections = useMemo(() => [...mistake.corrections].reverse(), [mistake.corrections]);
  const showReviewDetails = !mistake.source || mistake.source.showAnswers;
  const triggerRecheckExisting = (index: number) => {
    onRecheckExisting(mistake.id, index);
  };

  return (
    <>
      <div className="mb-3.5 flex items-center justify-between">
        <span className="text-[12px] font-medium tracking-[0.14em] text-[var(--ink-muted)]">
          订正与复批
        </span>
        <span className="font-mono-data text-xs text-[var(--ink-muted)]">
          {mistake.corrections.length > 0
            ? `历次订正 ${mistake.corrections.length} 条`
            : '尚无订正记录'}
        </span>
      </div>

      {/* 历次订正记录（1px 细横线分隔，彻底拆掉框套框） */}
      {reversedCorrections.length > 0 && (
        <ol className="mb-6 divide-y divide-[var(--border-default)] border-b border-[var(--border-default)]">
          {reversedCorrections.map((corr) => {
            const imgUrl = corr.hasImage
              ? studentApi.myCorrectionImageUrl(mistake.id, corr.index)
              : null;
            const verdictUi = corr.aiReview ? reviewVerdictMeta(corr.aiReview.verdict) : null;

            return (
              <li key={`${corr.index}-${corr.createdAt}`} className="space-y-2.5 py-4 first:pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2 text-[var(--ink-muted)]">
                    <span className="font-mono-data font-medium text-[var(--ink-primary)]">
                      第 {corr.index + 1} 次订正
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-data">{formatDateTime(corr.createdAt)}</span>
                  </div>
                  {!corr.aiReview && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="min-h-[44px] rounded-[4px] px-2.5 text-[12px] sm:min-h-[30px]"
                      loading={recheckingIndex === corr.index}
                      disabled={recheckingIndex !== null}
                      onClick={() => triggerRecheckExisting(corr.index)}
                    >
                      <PenLine className="h-3 w-3 text-[var(--brand)]" />
                      AI 复批
                    </Button>
                  )}
                </div>

                {corr.answer && (
                  <div className="max-w-full overflow-x-auto font-editorial-serif text-[14.5px] leading-[1.9] text-[var(--ink-primary)]">
                    <MathText text={corr.answer} />
                  </div>
                )}

                {corr.note && (
                  <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                    反思心得：{corr.note}
                  </p>
                )}

                {imgUrl && (
                  <button
                    type="button"
                    aria-label={`放大查看第 ${corr.index + 1} 次订正照片`}
                    onClick={() => {
                      onPreview([
                        {
                          url: imgUrl,
                          title: `第 ${corr.index + 1} 次订正照片`,
                        },
                      ]);
                    }}
                    className="group inline-block overflow-hidden rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
                  >
                    <SafeImage
                      src={imgUrl}
                      alt={`第 ${corr.index + 1} 次订正照片`}
                      compact
                      fallbackLabel="订正照片加载失败"
                      fallbackClassName="min-w-[160px] rounded-none border-0"
                      className="max-h-48 w-auto max-w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                    />
                  </button>
                )}

                {corr.aiReview && verdictUi && (
                  <div
                    className={cn(
                      'space-y-2 rounded-[4px] px-3.5 py-2.5 text-xs',
                      corr.aiReview.verdict === 'correct'
                        ? 'bg-[var(--verdict-correct-tint)]'
                        : corr.aiReview.verdict === 'partial'
                          ? 'bg-[var(--verdict-review-tint)]'
                          : 'bg-[var(--verdict-wrong-tint)]',
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-[12px] font-semibold',
                            verdictUi.badgeClass,
                          )}
                        >
                          {verdictUi.label}
                        </span>
                        <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                          AI 复批 · {formatDateTime(corr.aiReview.checkedAt)}
                        </span>
                        {corr.aiReview.verdict === 'correct' && (
                          <span className="text-[12px] text-[var(--ink-secondary)]">
                            （{AI_PASS_DISCLAIMER}）
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {corr.aiReview.suggestMastered && !mistake.mastered && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={patching}
                            className="min-h-[44px] rounded-[4px] px-2.5 text-[12px]"
                            onClick={handleMasterActionClick}
                          >
                            <CheckCheck className="h-3 w-3" />
                            一键标为已掌握
                          </Button>
                        )}
                        <button
                          type="button"
                          disabled={recheckingIndex !== null}
                          onClick={() => triggerRecheckExisting(corr.index)}
                          className="inline-flex min-h-[44px] items-center px-1.5 py-1 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-50 sm:min-h-[30px] cursor-pointer"
                        >
                          {recheckingIndex === corr.index ? '复批中…' : '重新复批'}
                        </button>
                      </div>
                    </div>

                    {showReviewDetails && (
                      <div className="max-w-full overflow-x-auto leading-relaxed text-[var(--ink-primary)]">
                        <MathText className="font-editorial-serif" text={corr.aiReview.summary} />
                      </div>
                    )}

                    {showReviewDetails && corr.aiReview.missingPoints.length > 0 && (
                      <div className="space-y-1">
                        <p className="text-[12px] font-medium text-[var(--ink-secondary)]">
                          待完善要点：
                        </p>
                        <ul className="list-disc space-y-0.5 pl-4 text-[12px] text-[var(--ink-secondary)]">
                          {corr.aiReview.missingPoints.map((pt, ptIdx) => (
                            <li key={ptIdx} className="max-w-full overflow-x-auto">
                              <MathText className="font-editorial-serif" text={pt} />
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}
