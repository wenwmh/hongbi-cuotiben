import type { QuestionPart } from '@hongbi/schema';
import { Input, Textarea } from '@/components/ui/primitives';

export function EditQuestionParts({
  parts,
  onChange,
}: {
  parts: QuestionPart[];
  onChange: (next: QuestionPart[]) => void;
}) {
  if (!parts.length) return null;

  const updatePart = (index: number, patch: Partial<QuestionPart>) => {
    onChange(parts.map((part, idx) => (idx === index ? { ...part, ...patch } : part)));
  };

  return (
    <fieldset className="min-w-0 space-y-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/50 p-3">
      <legend className="px-1 text-[12px] font-semibold text-[var(--ink-secondary)]">
        复合题小问（共 {parts.length} 问）
      </legend>
      <div className="space-y-3">
        {parts.map((part, idx) => (
          <div
            key={part.id}
            data-slot="edit-question-part"
            className="space-y-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-[var(--ink-secondary)]">
                <span>小问编号</span>
                <Input
                  aria-label={`第 ${idx + 1} 小问编号`}
                  value={part.partNo}
                  onChange={(e) => updatePart(idx, { partNo: e.target.value })}
                  className="h-8 w-20 text-[12px]"
                />
              </label>
              <label className="flex items-center gap-1.5 text-[var(--ink-secondary)]">
                <span>分值</span>
                <Input
                  aria-label={`第 ${idx + 1} 小问分值`}
                  type="number"
                  min="0"
                  step="0.01"
                  value={String(part.maxScore)}
                  onChange={(e) => updatePart(idx, { maxScore: Number(e.target.value) })}
                  className="h-8 w-24 text-[12px]"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-[var(--ink-secondary)]">小问题干</span>
              <Textarea
                aria-label={`第 ${idx + 1} 小问题干`}
                rows={2}
                value={part.stemLatex}
                onChange={(e) => updatePart(idx, { stemLatex: e.target.value })}
                className="text-[13px]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[var(--ink-secondary)]">小问答案</span>
              <Textarea
                aria-label={`第 ${idx + 1} 小问答案`}
                rows={2}
                value={part.answerLatex}
                onChange={(e) => updatePart(idx, { answerLatex: e.target.value })}
                className="text-[13px]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[var(--ink-secondary)]">小问解析</span>
              <Textarea
                aria-label={`第 ${idx + 1} 小问解析`}
                rows={2}
                value={part.analysisLatex}
                onChange={(e) => updatePart(idx, { analysisLatex: e.target.value })}
                className="text-[13px]"
              />
            </label>
          </div>
        ))}
      </div>
    </fieldset>
  );
}
