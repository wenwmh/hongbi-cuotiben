import { Plus, Trash2, AlertCircle, ChevronRight, ListChecks } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Badge, Button, Input, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import type { QuestionEditor } from './useQuestionEditor';

export function RubricFields({ editor }: { editor: QuestionEditor }) {
  const {
    question, figureSvg, setFigureSvg, figureTikz, setFigureTikz, figureCaption, setFigureCaption,
    rubricDrafts, setRubricDrafts, rubricOpen, setRubricOpen, editedFigure, saveMutation,
    parsedMaxScore, rubricAnalysis, rubricSum, rubricSumMismatch, addRubricRow,
  } = editor;
  return (
    <>
      {/* 采分点（Rubric）编辑区：解答题默认展开，客观题可按需折叠/添加 */}
      <section
        aria-label="采分点编辑区"
        className="border-t border-[var(--border-default)] pt-3 space-y-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={rubricOpen}
            onClick={() => setRubricOpen((v) => !v)}
            className={cn(
              'inline-flex max-sm:min-h-[40px] items-center gap-1.5 rounded-[3px] text-xs font-medium text-[var(--ink-primary)] hover:text-[var(--brand)] cursor-pointer',
              SOLID_FOCUS_RING,
            )}
          >
            <ChevronRight
              className={`h-3.5 w-3.5 text-[var(--ink-muted)] transition-transform duration-150 ${
                rubricOpen ? 'rotate-90' : ''
              }`}
            />
            <ListChecks className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>采分点（Rubric）</span>
            {rubricDrafts.length > 0 && <Badge tone="neutral">{rubricDrafts.length} 步</Badge>}
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`font-mono-data text-[11px] ${
                rubricSumMismatch
                  ? 'font-semibold text-[var(--verdict-review)]'
                  : 'text-[var(--ink-secondary)]'
              }`}
            >
              采分点合计 {formatScore(rubricSum)} 分 / 本题满分{' '}
              {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={rubricDrafts.length >= 30 || saveMutation.isPending}
              onClick={addRubricRow}
              className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[11px]', SOLID_FOCUS_RING)}
            >
              <Plus className="h-3 w-3" />
              添加采分点
            </Button>
          </div>
        </div>

        {rubricAnalysis.firstError && (
          <div
            role="alert"
            className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-[11px] text-[var(--verdict-wrong)]"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{rubricAnalysis.firstError}</span>
          </div>
        )}

        {rubricSumMismatch && (
          <div
            role="status"
            className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[11px] text-[var(--verdict-review)]"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              采分点合计（{formatScore(rubricSum)} 分）与本题满分（
              {formatScore(parsedMaxScore)} 分）不一致，可核对分值，仍可直接保存。
            </span>
          </div>
        )}

        {rubricOpen && (
          <div className="pt-0.5">
            {rubricDrafts.length === 0 ? (
              <p className="rounded-[6px] border border-dashed border-[var(--border-default)] px-3 py-2 text-[11px] text-[var(--ink-muted)]">
                暂未设置采分点。点击「添加采分点」可拆解解答题步骤分，AI 阅卷将逐项输出过程分。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                {rubricDrafts.map((row, idx) => (
                  <div
                    key={row.id}
                    className={`py-2.5 space-y-1.5 ${
                      rubricAnalysis.invalidRowIndices.has(idx)
                        ? 'border-l-2 border-l-[var(--verdict-wrong)] pl-2'
                        : ''
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="w-5 shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                        {idx + 1}.
                      </span>
                      <Input
                        aria-label={`采分点 ${idx + 1} 步骤描述`}
                        disabled={saveMutation.isPending}
                        value={row.step}
                        onChange={(e) =>
                          setRubricDrafts((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, step: e.target.value } : x)),
                          )
                        }
                        placeholder="步骤描述（支持 $LaTeX$，如：列出判别式 $\Delta \ge 0$）"
                        className={cn('sm:h-7 max-sm:min-h-[40px] flex-1 sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                      <div className="flex items-center gap-1 shrink-0">
                        <Input
                          aria-label={`采分点 ${idx + 1} 分值`}
                          disabled={saveMutation.isPending}
                          type="number"
                          min="0"
                          step="0.01"
                          value={row.pointsText}
                          onChange={(e) =>
                            setRubricDrafts((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, pointsText: e.target.value } : x)),
                            )
                          }
                          className={cn('sm:h-7 max-sm:min-h-[40px] w-16 text-right font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                        />
                        <span className="text-[11px] text-[var(--ink-muted)]">分</span>
                      </div>
                      <button
                        type="button"
                        disabled={saveMutation.isPending}
                        aria-label={`删除采分点 ${idx + 1}`}
                        onClick={() => setRubricDrafts((prev) => prev.filter((_, i) => i !== idx))}
                        className={cn(
                          'inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] disabled:opacity-40 cursor-pointer',
                          SOLID_FOCUS_RING,
                        )}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="pl-6">
                      <Input
                        aria-label={`采分点 ${idx + 1} 判分细则`}
                        disabled={saveMutation.isPending}
                        value={row.rule}
                        onChange={(e) =>
                          setRubricDrafts((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, rule: e.target.value } : x)),
                          )
                        }
                        placeholder="判分细则（可选，如：等价变形即可给分，漏等号扣 1 分）"
                        className={cn('sm:h-7 max-sm:min-h-[40px] sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <details className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs">
        <summary
          className={cn(
            'cursor-pointer rounded-[3px] font-medium text-[var(--ink-primary)] max-sm:py-2',
            SOLID_FOCUS_RING,
          )}
        >
          重绘矢量配图源码（SVG / TikZ，不抠脏图）
        </summary>
        <div className="mt-2.5 space-y-2">
          <div>
            <label htmlFor={`q-${question.id}-fig-caption`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
              图注（可选）
            </label>
            <Input
              id={`q-${question.id}-fig-caption`}
              value={figureCaption}
              onChange={(e) => {
                editedFigure.current.add('figureCaption');
                setFigureCaption(e.target.value);
              }}
              className={cn('sm:h-7 max-sm:min-h-[40px] bg-white sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
          </div>
          <div>
            <label htmlFor={`q-${question.id}-fig-svg`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
              SVG 矢量源码（网页渲染）
            </label>
            <Textarea
              id={`q-${question.id}-fig-svg`}
              rows={4}
              value={figureSvg}
              onChange={(e) => {
                editedFigure.current.add('figureSvg');
                setFigureSvg(e.target.value);
              }}
              placeholder="<svg viewBox='0 0 240 160' ...>...</svg>"
              className={cn('bg-white font-mono-data sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
          </div>
          <div>
            <label htmlFor={`q-${question.id}-fig-tikz`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
              TikZ 源码（导出 .tex 使用）
            </label>
            <Textarea
              id={`q-${question.id}-fig-tikz`}
              rows={3}
              value={figureTikz}
              onChange={(e) => {
                editedFigure.current.add('figureTikz');
                setFigureTikz(e.target.value);
              }}
              placeholder="\begin{tikzpicture}...\end{tikzpicture}"
              className={cn('bg-white font-mono-data sm:text-[11px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
            />
          </div>
        </div>
      </details>
    </>
  );
}
