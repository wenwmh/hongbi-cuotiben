import { EditorPreview } from '../papers/PaperEditorFocusRail';
import { PenLine, Crop } from 'lucide-react';
import { api } from '@/lib/api';
import { formatScore, getQuestionKindLabel, isMathVectorFigureKind } from '@/lib/format';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import type { QuestionEditor } from './useQuestionEditor';

export function QuestionPreview({ editor }: { editor: QuestionEditor }) {
  const {
    focusLayout, redraws, paperId, pageCount, question, no, kind, optionLayout, stemLatex,
    answerLatex, analysisLatex, figureKind, figureSvg, figureCaption, figureMode, setFigureMode,
    setRecropOpen, setRedrawOpen, redrawTrigger, editedFigure, partsAnalysis, hasParts,
    isGraphicChoiceMode, figureModeMutation, previewOptions, previewStructuredOptions,
    parsedMaxScore, rubricSum, previewRubric, rubricSumMismatch,
  } = editor;
  const vectorOnly = isMathVectorFigureKind(figureKind) || isMathVectorFigureKind(question.figureKind);
  const anomaly = question.diagramSpec?.source_anomaly;
  return (
    <>
      {/* 右栏：单页纸面 KaTeX + 矢量图实时预览（无框套框） */}
      <EditorPreview focus={focusLayout}>
        <Card className="divide-y divide-[var(--border-default)]">
          <div className="space-y-3 p-5">
            <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-2.5">
              <span className="font-mono-data text-[18px] leading-snug font-bold text-[var(--ink-primary)]">
                第 {no || '?'} 题（{formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分）
              </span>
              <Badge tone="neutral">{getQuestionKindLabel(kind)}</Badge>
            </div>

            <CompositeQuestionView
              stemLatex={stemLatex}
              emptyStemFallback="在左侧输入题干 LaTeX 即时渲染…"
              paperId={paperId}
              paperQuestionId={question.id}
              questionId={question.questionId}
              figureImageUrl={
                question.figureImageKey
                  ? api.paperQuestionFigureUrl(paperId, question.id, question.figureImageKey)
                  : null
              }
              figureSvg={figureSvg}
              figureMode={figureMode}
              figureKind={figureKind}
              figureCaption={figureCaption}
              onFigureModeChange={(nextMode) => {
                editedFigure.current.add('figureMode');
                setFigureMode(nextMode);
                figureModeMutation.mutate(nextMode);
              }}
              structuredOptions={kind !== 'choice' || isGraphicChoiceMode ? [] : previewStructuredOptions}
              optionsJson={kind !== 'choice' || isGraphicChoiceMode ? [] : previewOptions}
              optionLayout={kind === 'choice' ? optionLayout : 'auto'}
              parts={partsAnalysis.normalized}
              showPartAnswers
              showPartRubric
              figureActions={
                <div className="flex flex-wrap items-center gap-2">
                  {!vectorOnly && pageCount > 0 && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={editor.sourceUnavailable}
                      onClick={() => setRecropOpen(true)}
                      className={cn(
                        'max-sm:min-h-[40px] border-[var(--brand-border)] bg-[var(--brand-tint)]/65 text-[var(--brand)] hover:bg-[var(--brand-tint)]',
                        SOLID_FOCUS_RING,
                      )}
                    >
                      <Crop className="h-3.5 w-3.5" />
                      {question.figureImageKey || figureSvg.trim() ? '重框配图' : '从原卷框选配图'}
                    </Button>
                  )}
                  {vectorOnly && typeof anomaly === 'string' && anomaly.trim() && (
                    <span className="text-xs text-[var(--verdict-review)]">原卷待核对：{anomaly}</span>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    ref={redrawTrigger}
                    disabled={redraws.pending.includes(question.id)}
                    onClick={() => setRedrawOpen(true)}
                    className={cn(
                      'max-sm:min-h-[40px] border-[var(--brand-border)] bg-[var(--bg-surface)] text-[var(--brand-ink)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <PenLine className="h-3.5 w-3.5 text-[var(--brand)]" />
                    AI 矢量重绘
                  </Button>
                </div>
              }
            />
          </div>

          {(answerLatex || analysisLatex) && (
            <div className="space-y-3 p-5 text-xs">
              {answerLatex && (
                <div className="border-l-2 border-[var(--verdict-correct)] pl-3 space-y-1">
                  <p className="font-semibold text-[var(--verdict-correct)]">
                    {hasParts ? '母题汇总答案' : '参考答案'}
                  </p>
                  <MathText text={answerLatex} />
                </div>
              )}

              {analysisLatex && (
                <div className="border-l-2 border-[var(--brand-border)] pl-3 space-y-1">
                  <p className="font-semibold text-[var(--ink-secondary)]">
                    {hasParts ? '母题总解析' : '解析'}
                  </p>
                  <MathText text={analysisLatex} />
                </div>
              )}
            </div>
          )}

          {previewRubric.length > 0 && (
            <div className="text-xs">
              <div className="flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-2.5">
                <span className="font-semibold text-[var(--ink-primary)]">采分点明细（Rubric）</span>
                <span
                  className={`font-mono-data text-[11px] ${
                    rubricSumMismatch ? 'text-[var(--verdict-review)] font-semibold' : 'text-[var(--ink-muted)]'
                  }`}
                >
                  合计 {formatScore(rubricSum)} / {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分
                </span>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                  <tr>
                    <th className="px-5 py-1.5">步骤</th>
                    <th className="px-3 py-1.5 w-16 text-right">分值</th>
                    <th className="px-5 py-1.5">判分细则</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {previewRubric.map((row, idx) => (
                    <tr key={row.id}>
                      <td className="px-5 py-2 text-[var(--ink-primary)]">
                        <span className="mr-1.5 font-mono-data text-[11px] text-[var(--ink-muted)]">
                          {idx + 1}.
                        </span>
                        <MathText text={row.step} />
                      </td>
                      <td className="px-3 py-2 text-right font-mono-data font-medium text-[var(--ink-primary)] whitespace-nowrap">
                        {formatScore(row.points)} 分
                      </td>
                      <td className="px-5 py-2 text-[var(--ink-secondary)]">
                        {row.rule ? <MathText text={row.rule} /> : <span className="text-[var(--ink-muted)]">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </EditorPreview>

    </>
  );
}
