import { Plus, X } from 'lucide-react';
import { Button, DialogActionBar, Field, Input, ModalDialog, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import type { QuestionEditor } from './useQuestionEditor';

export function SplitQuestionDialog({ editor }: { editor: QuestionEditor }) {
  const {
    question, splitOpen, setSplitOpen, splitDrafts, setSplitDrafts, splitFieldErrors,
    setSplitFieldErrors, splitFormError, setSplitFormError, splitLock, splitMutation,
  } = editor;
  return (
    <>
      {/* 原地拆题弹窗 */}
      <ModalDialog
        open={splitOpen}
        preventClose={splitMutation.isPending || splitLock.locked}
        onOpenChange={(open) => {
          if (!open && (splitMutation.isPending || splitLock.locked)) return;
          setSplitOpen(open);
          if (!open) {
            setSplitFieldErrors({});
            setSplitFormError(undefined);
          }
        }}
        title={`原地拆题 · 第 ${question.no} 题`}
        description="将大题拆为多个独立小问，题号紧邻插入并自动重建整卷 LaTeX。"
        widthClass="max-w-2xl"
        footer={
          <DialogActionBar error={splitFormError}>
            <Button
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={splitMutation.isPending || splitLock.locked}
              onClick={() => {
                setSplitOpen(false);
                setSplitFieldErrors({});
                setSplitFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="paper-split-form"
              variant="brand"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              loading={splitMutation.isPending || splitLock.locked}
            >
              确认拆分为 {splitDrafts.length} 题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="paper-split-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (splitLock.lockedRef.current) return;
            const errors: Record<string, string> = {};
            let firstInvalidId: string | null = null;
            const recordErr = (key: string, elId: string, msg: string) => {
              if (!errors[key]) errors[key] = msg;
              if (!firstInvalidId) firstInvalidId = elId;
            };
            const parts: Array<{ no: string; maxScore: number; stemLatex: string; answerLatex: string }> = [];
            splitDrafts.forEach((d, idx) => {
              const qNo = d.no.trim();
              const ms = Number(d.maxScore);
              const stem = d.stemLatex.trim();
              if (!qNo) recordErr(`${idx}:no`, `paper-split-${idx}-no`, '请填写小问题号');
              if (!Number.isFinite(ms) || ms <= 0) {
                recordErr(`${idx}:maxScore`, `paper-split-${idx}-max`, '满分须大于 0');
              }
              if (!stem) recordErr(`${idx}:stem`, `paper-split-${idx}-stem`, '请填写小问题干 LaTeX');
              parts.push({
                no: qNo,
                maxScore: ms,
                stemLatex: stem,
                answerLatex: d.answerLatex.trim(),
              });
            });
            setSplitFieldErrors(errors);
            setSplitFormError(undefined);
            if (firstInvalidId) {
              const targetId = firstInvalidId;
              window.setTimeout(() => document.getElementById(targetId)?.focus(), 0);
              return;
            }
            splitLock.trigger(() => splitMutation.mutate(parts));
          }}
          className="space-y-3"
        >
          {splitDrafts.map((d, idx) => (
            <div key={idx} className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3 space-y-2">
              <div className="flex items-start gap-2">
                <div className="flex-1">
                  <Field
                    id={`paper-split-${idx}-no`}
                    label={`小问 ${idx + 1} 题号`}
                    required
                    error={splitFieldErrors[`${idx}:no`]}
                  >
                    <Input
                      value={d.no}
                      onChange={(e) => {
                        setSplitDrafts((prev) => prev.map((x, i) => (i === idx ? { ...x, no: e.target.value } : x)));
                        setSplitFieldErrors((prev) => {
                          if (!prev[`${idx}:no`]) return prev;
                          const next = { ...prev };
                          delete next[`${idx}:no`];
                          return next;
                        });
                      }}
                      className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </Field>
                </div>
                <div className="w-24">
                  <Field
                    id={`paper-split-${idx}-max`}
                    label="满分"
                    required
                    error={splitFieldErrors[`${idx}:maxScore`]}
                  >
                    <Input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={d.maxScore}
                      onChange={(e) => {
                        setSplitDrafts((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, maxScore: e.target.value } : x)),
                        );
                        setSplitFieldErrors((prev) => {
                          if (!prev[`${idx}:maxScore`]) return prev;
                          const next = { ...prev };
                          delete next[`${idx}:maxScore`];
                          return next;
                        });
                      }}
                      className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
                    />
                  </Field>
                </div>
                {splitDrafts.length > 2 && (
                  <button
                    type="button"
                    aria-label={`移除小问 ${idx + 1}`}
                    onClick={() => {
                      setSplitDrafts((prev) => prev.filter((_, i) => i !== idx));
                      setSplitFieldErrors({});
                    }}
                    className={cn(
                      'mt-6 inline-flex max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <Field
                id={`paper-split-${idx}-stem`}
                label="小问题干 LaTeX"
                required
                error={splitFieldErrors[`${idx}:stem`]}
              >
                <Textarea
                  rows={2}
                  value={d.stemLatex}
                  placeholder={idx === 1 ? '请补充第 (2) 问内容' : undefined}
                  onChange={(e) => {
                    setSplitDrafts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, stemLatex: e.target.value } : x)),
                    );
                    setSplitFieldErrors((prev) => {
                      if (!prev[`${idx}:stem`]) return prev;
                      const next = { ...prev };
                      delete next[`${idx}:stem`];
                      return next;
                    });
                  }}
                  className={cn('font-mono-data sm:text-xs max-sm:text-[16px] bg-white', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field label="参考答案（可选）">
                <Input
                  value={d.answerLatex}
                  onChange={(e) =>
                    setSplitDrafts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, answerLatex: e.target.value } : x)),
                    )
                  }
                  className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px] bg-white', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>
          ))}
          <Button
            size="sm"
            variant="secondary"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            disabled={splitDrafts.length >= 10}
            onClick={() => {
              const base = question.no.replace(/[（(]\d+[)）]$/, '');
              setSplitDrafts((prev) => [
                ...prev,
                { no: `${base}(${prev.length + 1})`, maxScore: '2', stemLatex: '', answerLatex: '' },
              ]);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            再加 1 道小问
          </Button>
        </form>
      </ModalDialog>

    </>
  );
}
