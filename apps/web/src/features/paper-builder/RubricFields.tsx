import { Plus, Trash2, AlertCircle, ChevronRight, ListChecks } from 'lucide-react';
import { formatScore } from '@/lib/format';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import type { QuestionEditor } from './useQuestionEditor';

export function RubricFields({ editor }: { editor: QuestionEditor }) {
  const {
    question,
    rubricDrafts, setRubricDrafts, rubricOpen, setRubricOpen, saveMutation,
    parsedMaxScore, rubricAnalysis, rubricSum, rubricSumMismatch, addRubricRow,
  } = editor;
  return (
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
          <span>采分点</span>
          {rubricDrafts.length > 0 && <Badge tone="neutral">{rubricDrafts.length} 步</Badge>}
        </button>
        <div className="flex flex-wrap items-center gap-2">
          {editor.hasParts && rubricDrafts.length === 0 ? (
            <span className="text-[12px] text-[var(--ink-muted)]">复合题默认按各小问独立赋分</span>
          ) : (editor.kind === 'choice' || editor.kind === 'fill' || editor.kind === 'boolean') &&
            rubricDrafts.length === 0 &&
            !rubricOpen ? (
            <span className="text-[12px] text-[var(--ink-muted)]">客观题默认按标准答案判分</span>
          ) : (
            <span
              className={`font-mono-data text-[12px] ${
                rubricSumMismatch
                  ? 'font-semibold text-[var(--verdict-review)]'
                  : 'text-[var(--ink-secondary)]'
              }`}
            >
              采分点合计 {formatScore(rubricSum)} 分 / 本题满分{' '}
              {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分
            </span>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={rubricDrafts.length >= 30 || saveMutation.isPending}
            onClick={addRubricRow}
            className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[12px]', SOLID_FOCUS_RING)}
          >
            <Plus className="h-3 w-3" />
            添加采分点
          </Button>
        </div>
      </div>

      {rubricAnalysis.firstError && (
        <div
          role="alert"
          className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-[12px] text-[var(--verdict-wrong)]"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{rubricAnalysis.firstError}</span>
        </div>
      )}

      {rubricSumMismatch && (
        <div
          role="status"
          className="flex items-center gap-1.5 rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-2.5 py-1.5 text-[12px] text-[var(--verdict-review)]"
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
            <p className="rounded-[6px] border border-dashed border-[var(--border-default)] px-3 py-2 text-[12px] text-[var(--ink-muted)]">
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
                    <span className="w-5 shrink-0 font-mono-data text-[12px] text-[var(--ink-muted)]">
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
                      placeholder="步骤描述（支持公式，如：列出判别式 $\Delta \ge 0$）"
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
                      <span className="text-[12px] text-[var(--ink-muted)]">分</span>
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
                      className={cn('sm:h-7 max-sm:min-h-[40px] sm:text-[12px] max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
