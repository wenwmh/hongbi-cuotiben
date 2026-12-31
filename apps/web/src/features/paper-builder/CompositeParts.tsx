import type { PaperQuestion, QuestionPart } from '@hongbi/schema';
import { Plus, Trash2, AlertCircle } from 'lucide-react';
import { formatScore, QUESTION_KIND_LABEL } from '@/lib/format';
import { Badge, Button, Input, Select, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { analyzePartDrafts } from './questionFields';
import type { QuestionEditor } from './useQuestionEditor';
import { PartFigures } from './PartFigures';

export function CompositeParts({ editor }: { editor: QuestionEditor }) {
  const {
    question, setMaxScoreText, partDrafts, setPartDrafts, highlightedPartId, partsAnalysis,
    hasParts, saveMutation, addPartRow,
  } = editor;
  return (
    <>
      {/* 复合大题小问（parts[]）原生结构化编辑区 */}
      <section
        aria-label="复合小问编辑区"
        data-slot="composite-parts-editor"
        className={cn('border-t border-[var(--border-default)]', hasParts ? 'pt-3 space-y-2' : 'pt-2')}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs">
            <span className={hasParts ? 'font-semibold text-[var(--ink-primary)]' : 'text-[var(--ink-secondary)]'}>
              复合小问
            </span>
            {hasParts ? (
              <Badge tone="info">
                {partDrafts.length} 小问 · 合计 {formatScore(partsAnalysis.totalScore)} 分
              </Badge>
            ) : (
              <span className="text-[var(--ink-muted)]">单题无需拆分</span>
            )}
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={partDrafts.length >= 20 || saveMutation.isPending}
            onClick={addPartRow}
            className={cn('sm:h-6 max-sm:min-h-[40px] px-2 text-[12px]', SOLID_FOCUS_RING)}
          >
            <Plus className="h-3 w-3" />
            添加小问
          </Button>
        </div>

        {hasParts && partsAnalysis.firstError && (
          <div
            role="alert"
            className="flex items-center gap-1.5 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-2.5 py-1.5 text-[12px] text-[var(--verdict-wrong)]"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{partsAnalysis.firstError}</span>
          </div>
        )}

        {hasParts && (
          <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
            {partDrafts.map((part, idx) => (
              <div
                key={part.id}
                id={`part-editor-${part.id}`}
                data-part-editor-id={part.id}
                className={cn(
                  'py-3 space-y-2 transition-colors',
                  highlightedPartId === part.id && 'bg-[var(--brand-tint)]/55 px-2 -mx-2 rounded-[4px]',
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label={`小问 ${idx + 1} 编号`}
                    value={part.partNo}
                    onChange={(e) =>
                      setPartDrafts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, partNo: e.target.value } : x)),
                      )
                    }
                    className={cn('sm:h-7 w-20 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                  />
                  <Select
                    aria-label={`小问 ${part.partNo} 题型`}
                    value={part.kind}
                    onChange={(e) =>
                      setPartDrafts((prev) =>
                        prev.map((x, i) =>
                          i === idx ? { ...x, kind: e.target.value as QuestionPart['kind'] } : x,
                        ),
                      )
                    }
                    className={cn('sm:h-7 w-24 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                  >
                    {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
                      ([k, lbl]) => (
                        <option key={k} value={k}>
                          {lbl}
                        </option>
                      ),
                    )}
                  </Select>
                  <div className="flex items-center gap-1">
                    <Input
                      aria-label={`小问 ${part.partNo} 分值`}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.5"
                      value={part.maxScoreText}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setPartDrafts((prev) => {
                          const updated = prev.map((x, i) =>
                            i === idx ? { ...x, maxScoreText: nextVal } : x,
                          );
                          setMaxScoreText(String(analyzePartDrafts(updated).totalScore));
                          return updated;
                        });
                      }}
                      className={cn(
                        'sm:h-7 w-20 max-sm:min-h-[40px] px-2 text-right font-mono-data sm:text-xs max-sm:text-[16px] [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
                        SOLID_FOCUS_RING,
                      )}
                    />
                    <span className="text-[12px] text-[var(--ink-muted)]">分</span>
                  </div>
                  <button
                    type="button"
                    aria-label={`删除小问 ${part.partNo}`}
                    onClick={() =>
                      setPartDrafts((prev) => {
                        const updated = prev.filter((_, i) => i !== idx);
                        if (updated.length > 0) {
                          setMaxScoreText(String(analyzePartDrafts(updated).totalScore));
                        }
                        return updated;
                      })
                    }
                    className={cn(
                      'ml-auto inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] p-1 text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)] cursor-pointer',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                <Textarea
                  aria-label={`小问 ${part.partNo} 题干`}
                  rows={2}
                  value={part.stemLatex}
                  onChange={(e) =>
                    setPartDrafts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, stemLatex: e.target.value } : x)),
                    )
                  }
                  placeholder={`输入第 ${part.partNo} 问设问内容（不再重复抄母题公共条件）…`}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
                <PartFigures editor={editor} part={part} idx={idx} />
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      htmlFor={`q-${question.id}-part-${part.id}-answer`}
                      className="block text-[12px] text-[var(--ink-secondary)]"
                    >
                      小问参考答案
                    </label>
                    <Textarea
                      id={`q-${question.id}-part-${part.id}-answer`}
                      aria-label={`小问 ${part.partNo} 参考答案`}
                      rows={2}
                      value={part.answerLatex}
                      onChange={(e) =>
                        setPartDrafts((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, answerLatex: e.target.value } : x)),
                        )
                      }
                      placeholder="输入本小问参考答案（支持公式）"
                      className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor={`q-${question.id}-part-${part.id}-analysis`}
                      className="block text-[12px] text-[var(--ink-secondary)]"
                    >
                      小问解析要点
                    </label>
                    <Textarea
                      id={`q-${question.id}-part-${part.id}-analysis`}
                      aria-label={`小问 ${part.partNo} 解析`}
                      rows={2}
                      value={part.analysisLatex}
                      onChange={(e) =>
                        setPartDrafts((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, analysisLatex: e.target.value } : x)),
                        )
                      }
                      placeholder="输入本小问解析要点（可选）"
                      className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

    </>
  );
}
