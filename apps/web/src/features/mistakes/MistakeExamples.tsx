import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { api, type EnrichedMistakeView } from '@/lib/api';
import { formatDeduplicatedMistakeSource } from '@/lib/mistakesApi';
import { MathText } from '@/components/MathText';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { Textarea } from '@/components/ui/primitives';

import { extractStudentName, buildMistakeSourceHref } from './clusters';
import type { MistakeDetail } from './useMistakeDetail';

export function MistakeExamples({ detail }: { detail: MistakeDetail }) {
  const {
    mistake, figureHolder, editing, editStem, setEditStem, editWrong, setEditWrong, editAnalysis,
    setEditAnalysis, patchMetaMutation, enrichedPrimary, wrongSamples, studentsHeadline,
  } = detail;
  return (
    <>
      {/* 2. 原题与高清配图（直接排版在白纸面上，零灰框套灰框） */}
      <section className="p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">原题内容</h3>
          {mistake.source?.questionNo && (
            <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
              第 {mistake.source.questionNo} 题
            </span>
          )}
        </div>

        {editing ? (
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                原题题干（LaTeX）*
              </label>
              <Textarea
                rows={4}
                value={editStem}
                onChange={(e) => setEditStem(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                典型错解摘录
              </label>
              <Textarea
                rows={2}
                value={editWrong}
                onChange={(e) => setEditWrong(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                标准解析与讲评要点
              </label>
              <Textarea
                rows={3}
                value={editAnalysis}
                onChange={(e) => setEditAnalysis(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-3 text-sm leading-relaxed text-[var(--ink-primary)]">
            <CompositeQuestionView
              questionId={mistake.questionId}
              stemLatex={mistake.stemLatex}
              figureImageUrl={
                figureHolder?.figureImageKey
                  ? api.mistakeFigureUrl(figureHolder.id, figureHolder.figureImageKey)
                  : null
              }
              figureSvg={figureHolder?.figureSvg}
              figureMode={figureHolder?.figureMode ?? 'auto'}
              figureKind={enrichedPrimary.figureKind}
              onFigureModeChange={
                figureHolder
                  ? (nextMode) =>
                      patchMetaMutation.mutate({
                        figureMode: nextMode,
                        figureTargetId: figureHolder.id,
                      })
                  : undefined
              }
              structuredOptions={enrichedPrimary.structuredOptions}
              optionsJson={enrichedPrimary.optionsJson}
              optionLayout={enrichedPrimary.optionLayout}
              parts={enrichedPrimary.parts}
            />
          </div>
        )}
      </section>

      {/* 3. 典型学生错解抽样（归集同题多位学生错解并支持直跳原答卷） */}
      {!editing && wrongSamples.length > 0 && (
        <section className="p-5 space-y-3" data-slot="cluster-wrong-samples">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
              典型学生错解抽样
            </h3>
            {studentsHeadline && (
              <span className="text-xs font-medium text-[var(--verdict-wrong)]">{studentsHeadline}</span>
            )}
          </div>

          <ul className="divide-y divide-[var(--border-default)]">
            {wrongSamples.map((member) => {
              const memberHref = buildMistakeSourceHref(member);
              const memberStudent = extractStudentName(member);
              const memberSource = formatDeduplicatedMistakeSource(member.source);
              return (
                <li key={member.id} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
                      <span className="font-medium text-[var(--ink-primary)]">
                        {memberStudent ?? memberSource ?? '课堂错解记录'}
                      </span>
                      {member.source?.className && (
                        <span className="text-[11px] text-[var(--ink-muted)]">
                          {member.source.className}
                        </span>
                      )}
                      {memberStudent && member.source?.batchTitle && (
                        <span className="truncate text-[11px] text-[var(--ink-muted)]">
                          {member.source.batchTitle}
                        </span>
                      )}
                      {member.source?.page && (
                        <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                          P{member.source.page}
                        </span>
                      )}
                    </div>
                    {memberHref && (
                      <Link
                        to={memberHref}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] text-[11px] font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                      >
                        跳回原答卷
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                  {member.studentWrongLatex.trim() ? (
                    <div className="border-l-2 border-[var(--verdict-wrong)] pl-3 text-xs leading-relaxed text-[var(--ink-primary)]">
                      <MathText text={member.studentWrongLatex} />
                    </div>
                  ) : (
                    <p className="border-l-2 border-[var(--border-strong)] pl-3 text-xs text-[var(--ink-muted)]">
                      未摘录错解文本，可查看下方切片或点击右侧跳回原答卷查看手写过程。
                    </p>
                  )}
                  {(member as EnrichedMistakeView).answerSliceUrl && (
                    <div className="pt-1">
                      <AnswerSlicePreview
                        src={(member as EnrichedMistakeView).answerSliceUrl}
                        label={`${memberStudent ? `${memberStudent} · ` : ''}原卷作答与辅助线切片`}
                        compact
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

    </>
  );
}
