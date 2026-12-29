import { Link } from 'react-router-dom';
import { ExternalLink, ImageIcon } from 'lucide-react';
import type { ClassStudentMistakeItem } from '@hongbi/schema';
import { formatDateTime, formatQuestionHeading, formatScore } from '@/lib/format';
import { reviewVerdictMeta } from '@/lib/mistakesApi';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { Badge } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { useStudentProfile } from './useStudentProfile';

function buildStudentSubmissionHref(item: ClassStudentMistakeItem): string {
  const params = new URLSearchParams();
  params.set('resultId', item.questionResultId);
  if (item.page && Number.isInteger(item.page) && item.page >= 1) {
    params.set('page', String(item.page));
  }
  return `/batches/${encodeURIComponent(item.batchId)}/submissions/${encodeURIComponent(item.submissionId)}?${params.toString()}`;
}

export function StudentMistakeHistory({ profile }: {
  profile: ReturnType<typeof useStudentProfile>;
}) {
  const { profileData, profileItems } = profile;
  if (!profileData) return null;
  return (
    <div data-slot="student-mistake-profile" className="divide-y divide-[var(--border-default)]">
      {/* 顶部汇总统计条（1px 细线分隔，零框套框） */}
      <div
        data-slot="student-mistake-summary"
        className="grid grid-cols-3 divide-x divide-[var(--border-default)] bg-[var(--bg-subtle)]"
      >
        <div className="px-4 py-3.5">
          <p className="text-xs font-medium text-[var(--ink-secondary)]">累计错题</p>
          <p className="mt-1 font-mono-data text-xl font-bold tabular-nums text-[var(--ink-primary)]">
            {profileData.summary.totalCount}
          </p>
        </div>
        <div className="px-4 py-3.5">
          <p className="text-xs font-medium text-[var(--ink-secondary)]">已订正</p>
          <p className="mt-1 font-mono-data text-xl font-bold tabular-nums text-[var(--verdict-correct)]">
            {profileData.summary.correctedCount}
            {profileData.summary.masteredCount > 0 && (
              <span className="ml-1.5 font-sans text-xs font-normal text-[var(--ink-muted)]">
                含已掌握 {profileData.summary.masteredCount}
              </span>
            )}
          </p>
        </div>
        <div className="px-4 py-3.5">
          <p className="text-xs font-medium text-[var(--ink-secondary)]">待订正</p>
          <p
            className={cn(
              'mt-1 font-mono-data text-xl font-bold tabular-nums',
              profileData.summary.pendingCount > 0
                ? 'text-[var(--verdict-wrong)]'
                : 'text-[var(--ink-primary)]',
            )}
          >
            {profileData.summary.pendingCount}
          </p>
        </div>
      </div>

      {profileItems.length === 0 ? (
        <div className="px-5 py-12 text-center">
          <p className="text-sm font-medium text-[var(--ink-primary)]">本班暂无错题记录</p>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            该生在本班已批改的作业或测评中暂无错题，或答卷尚未关联至学生账号。
          </p>
        </div>
      ) : (
        <ol
          aria-label="学生错题列表"
          className="divide-y divide-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          {profileItems.map((item, idx) => {
            const subHref = buildStudentSubmissionHref(item);
            const aiVerdictUi = item.latestAiVerdict
              ? reviewVerdictMeta(item.latestAiVerdict)
              : null;
            return (
              <li key={item.questionResultId} className="p-5 space-y-3">
                {/* 题头与订正/AI 复批状态 */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-xs leading-snug text-[var(--ink-primary)]">
                      <span className="font-mono-data font-bold">
                        {idx + 1}. {formatQuestionHeading(item.questionNo)}
                      </span>
                      {item.title &&
                      item.title !== formatQuestionHeading(item.questionNo) &&
                      item.title !== `第 ${item.questionNo} 题` ? (
                        <span className="font-semibold"> · {item.title}</span>
                      ) : null}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-secondary)]">
                      <span className="font-mono-data">
                        得分 {formatScore(item.score)} / {formatScore(item.maxScore)}
                      </span>
                      <span className="inline-flex flex-wrap items-center gap-1">
                        <span>所属测评：</span>
                        <Link
                          to={subHref}
                          className="inline-flex max-sm:min-h-[40px] max-sm:inline-flex max-sm:items-center items-center gap-1 rounded-[3px] font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                        >
                          <span>{item.batchTitle}</span>
                          {item.page ? <span className="font-mono-data">（P{item.page}）</span> : null}
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </Link>
                      </span>
                      <span className="font-mono-data text-[var(--ink-muted)]">
                        {formatDateTime(item.createdAt)}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {!item.returned ? (
                      <Badge tone="neutral">未发还学生</Badge>
                    ) : item.studentMastered ? (
                      <Badge tone="correct">学生已掌握</Badge>
                    ) : item.studentCorrected ? (
                      <Badge tone="info">已订正 {item.correctionCount} 次</Badge>
                    ) : (
                      <Badge tone="review">待学生订正</Badge>
                    )}
                    {aiVerdictUi && (
                      <span
                        className={cn(
                          'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-xs font-medium leading-4',
                          aiVerdictUi.badgeClass,
                        )}
                      >
                        {aiVerdictUi.label}
                      </span>
                    )}
                  </div>
                </div>

                {/* 原题题干、配图、选项与复合小问 */}
                <CompositeQuestionView
                  questionId={item.questionId}
                  stemLatex={item.stemLatex}
                  emptyStemFallback="（原题题干暂缺，请点击所属测评查看原答卷）"
                  stemClassName="text-sm leading-relaxed text-[var(--ink-primary)]"
                  figureImageUrl={item.figureImageUrl}
                  figureSvg={item.figureSvg}
                  figureMode={item.figureMode}
                  figureKind={item.figureKind}
                  structuredOptions={item.structuredOptions}
                  optionsJson={item.optionsJson}
                  optionLayout={item.optionLayout}
                  parts={item.parts}
                />

                {/* 学生当时错误作答 */}
                {item.studentWrongLatex && (
                  <div className="border-l-2 border-[var(--verdict-wrong)] pl-3 text-xs space-y-0.5">
                    <p className="font-semibold text-[var(--verdict-wrong)]">当时错误作答</p>
                    <div className="text-[var(--ink-primary)]">
                      <MathText text={item.studentWrongLatex} />
                    </div>
                  </div>
                )}

                {/* 学生端订正与 AI 复批状态详情 */}
                {(item.studentCorrected || item.latestAiSummary || item.latestCorrectionNote) && (
                  <div className="border-l-2 border-[var(--verdict-correct)] pl-3 text-xs space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[var(--verdict-correct)]">
                        学生订正记录
                      </span>
                      {item.latestCorrectionHasImage && (
                        <span className="inline-flex items-center gap-0.5 text-xs text-[var(--ink-secondary)]">
                          <ImageIcon className="h-3 w-3" aria-hidden="true" />
                          含手写订正图
                        </span>
                      )}
                      {item.latestCorrectionAt && (
                        <span className="font-mono-data text-xs text-[var(--ink-muted)]">
                          {formatDateTime(item.latestCorrectionAt)}
                        </span>
                      )}
                    </div>
                    {item.latestCorrectionNote && (
                      <div className="text-[var(--ink-primary)]">
                        <MathText text={item.latestCorrectionNote} />
                      </div>
                    )}
                    {item.latestAiSummary && (
                      <div className="text-xs text-[var(--ink-secondary)]">
                        <span className="font-medium text-[var(--ink-primary)]">AI 复批反馈：</span>
                        <MathText text={item.latestAiSummary} />
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
