import { RuleChoice } from '@/features/settings/RuleChoice';
import { ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { Button, Field, Select, Textarea } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import type { TeacherDeskModel } from '../BatchesPage';

export function GradingOptions({ model, formPrefix }: { formPrefix: string; model: TeacherDeskModel }) {
  const {
    createMode, createAdvancedOpen, setCreateAdvancedOpen, providerId, setProviderId,
    setHighResOverride, setSolveBeforeGradeOverride, setRecheckModeOverride, referenceText,
    setReferenceText, instructions, setInstructions,
  } = model.form;
  const {
    gradeTemplatesQuery, usableProviders, asgnProviders, effectiveDefaultGradeId,
    asgnEffectiveDefaultGradeId, assigningForAnotherTeacher, highRes, solveBeforeGrade, recheckMode,
    createPromptOptions, asgnPromptOptions,
  } = model.options;
  const { isCreateSubmitting } = model.create;

  const { setAsgnPromptTemplateOverride, setPromptTemplateOverride } = model.form;
  const { asgnGradeTemplates, gradeTemplates, asgnPromptTemplateId, promptTemplateId } = model.options;
  const createTemplates = createMode === 'assignment' ? asgnGradeTemplates : gradeTemplates;
  const createTemplateId = createMode === 'assignment' ? asgnPromptTemplateId : promptTemplateId;
  const setCreateTemplateOverride = (id: string | null) => {
    if (createMode === 'assignment' && assigningForAnotherTeacher) {
      setAsgnPromptTemplateOverride(id ?? undefined);
    } else {
      setPromptTemplateOverride(id);
    }
  };
  return (
    <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55">
      <button
        type="button"
        aria-expanded={createAdvancedOpen}
        onClick={() => setCreateAdvancedOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
          <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
          <span>本次批改 · {gradeTemplatesQuery.isError ? '要求加载失败，请展开重试' : createTemplates.find((t) => t.id === createTemplateId)?.name ?? (createMode === 'assignment' && assigningForAnotherTeacher ? '沿用任课教师的批改要求' : '沿用教学偏好')}</span>
        </span>
        {createAdvancedOpen ? (
          <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" />
        ) : (
          <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
        )}
      </button>

      {createAdvancedOpen && (
        <div className="space-y-3 border-t border-[var(--border-default)] px-3.5 py-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="批改模型（可选）">
              <Select
                aria-label="批改模型"
                value={providerId}
                onValueChange={setProviderId}
                options={[
                  { value: '', label: '沿用默认批改模型' },
                  ...(createMode === 'assignment' ? asgnProviders : usableProviders).map((p) => ({
                    value: p.id,
                    label: `${p.name}（${p.model}）`,
                  })),
                ]}
              />
            </Field>

            <Field label="批改要求">
              <Select
                aria-label="批改要求"
                value={createTemplateId ?? ''}
                options={createMode === 'assignment' ? asgnPromptOptions : createPromptOptions}
                onValueChange={(val) => setCreateTemplateOverride(val || null)}
              />
              {gradeTemplatesQuery.isError && (
                <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-[var(--verdict-wrong)]">
                  <span>自定义模板列表加载失败</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void gradeTemplatesQuery.refetch()}
                  >
                    重试
                  </Button>
                </div>
              )}
            </Field>
          </div>

          <RuleChoice
            templates={createTemplates}
            selectedId={createTemplateId}
            defaultId={createMode === 'assignment' && assigningForAnotherTeacher ? '' : createMode === 'assignment' ? asgnEffectiveDefaultGradeId : effectiveDefaultGradeId}
            defaultLabel={createMode === 'assignment' && assigningForAnotherTeacher ? '沿用任课教师的批改要求' : '沿用默认要求'}
            onSelect={setCreateTemplateOverride}
            disabled={isCreateSubmitting}
          />

          <div className="divide-y divide-[var(--border-default)]/70 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-high-res-label`}
                checked={highRes}
                onCheckedChange={(v) => setHighResOverride(Boolean(v))}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-high-res-label`} className="font-medium">
                  高清原卷识别
                </span>
                <span className="block text-[12px] text-[var(--ink-muted)]">
                  看清复杂连笔手写、几何辅助线与小字角标
                </span>
              </span>
            </label>

            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-solve-label`}
                checked={solveBeforeGrade}
                onCheckedChange={(v) => setSolveBeforeGradeOverride(Boolean(v))}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-solve-label`} className="font-medium">
                  先独立求解，再统一评分
                </span>
                <span className="block text-[12px] text-[var(--ink-muted)]">
                  无参考答案时先建立批次共享评分标准，避免不同答卷尺度漂移
                </span>
              </span>
            </label>

            <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
              <Checkbox
                aria-labelledby={`${formPrefix}-recheck-label`}
                checked={recheckMode === 'smart'}
                onCheckedChange={(v) => setRecheckModeOverride(v ? 'smart' : 'off')}
                className="mt-0.5"
              />
              <span>
                <span id={`${formPrefix}-recheck-label`} className="font-medium">
                  高分题与存疑题自动复核
                </span>
                <span className="block text-[12px] text-[var(--ink-muted)]">
                  对解答题、高分题与存疑题二次独立核验，有分歧时交由教师裁定
                </span>
              </span>
            </label>
          </div>

          {createMode === 'assignment' && (
            <>
              <Field id="assignment-instructions" label="补充批改要求（可选）">
                <Textarea
                  rows={2}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="例如：未写单位扣 1 分；方程题须验根。"
                  className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                />
              </Field>
              <Field id="assignment-reference-text" label="参考答案文本（可选）">
                <Textarea
                  rows={2}
                  value={referenceText}
                  onChange={(e) => setReferenceText(e.target.value)}
                  placeholder="未关联题库试卷时，可直接粘贴简明参考答案或评分细则。"
                  className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
                />
              </Field>
            </>
          )}
        </div>
      )}
    </div>
  );
}
