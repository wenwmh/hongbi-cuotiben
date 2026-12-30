import { RuleChoice } from '@/features/settings/RuleChoice';
import { ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { ListSyncError } from '@/components/ListSyncError';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Button, DialogActionBar, Field, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { AssessmentFields } from './AssessmentFields';
import type { TeacherDeskModel } from '../BatchesPage';

export function QuickGradeDialog({ model }: { model: TeacherDeskModel }) {
  const {
    quickUploadAbortRef, quickUploadStage, quickFiles, setQuickFiles, waitingForOrder,
    setWaitingForOrder, orderFailed, setOrderFailed, quickOpen, setQuickOpen, quickAdvancedOpen,
    setQuickAdvancedOpen, quickTitle, setQuickTitle, quickProviderId, setQuickProviderId,
    quickInstructions, setQuickInstructions, setQuickPromptOverride, setQuickHighResOverride,
    setQuickSolveOverride, setQuickRecheckOverride, quickFormError, setQuickFormError,
    quickCreatedBatchId, quickCreatePayload, quickGradePendingRef,
  } = model.form;
  const {
    providersQuery, gradeTemplatesQuery, usableProviders, gradeTemplates, effectiveDefaultGradeId,
    quickPromptTemplateId, quickHighRes, quickSolveBeforeGrade, quickRecheckMode, quickPromptOptions,
  } = model.options;
  const { openClassFiles } = model.entry;
  const { quickGradeMutation } = model.quick;
  const { closeQuickDialog } = model.actions;

  return (
    <ModalDialog
      open={quickOpen}
      preventClose={quickGradeMutation.isPending}
      onOpenChange={(open) => {
        if (open) setQuickOpen(true);
        else closeQuickDialog();
      }}
      title={`批一份答卷（共 ${quickFiles.length} 个文件合并为 1 份整卷）`}
      description="确认或调整页面顺序后提交，默认沿用教学偏好，可单独调整本次要求。"
      widthClass="max-w-3xl"
      footer={
        <div className="w-full space-y-2.5">
          <UploadProgressBanner
            stage={quickUploadStage}
            ariaLabel="整卷上传进度"
            slot="quick-grade-upload-progress"
            onCancel={quickUploadStage ? () => quickUploadAbortRef.current?.abort() : undefined}
          />
          <DialogActionBar error={quickFormError}>
            {!quickUploadStage && (
              <Button variant="secondary" disabled={quickGradeMutation.isPending} onClick={closeQuickDialog}>
                取消
              </Button>
            )}
            <Button
              type="submit"
              form="quick-grade-form"
              variant="brand"
              loading={quickGradeMutation.isPending || (waitingForOrder && !orderFailed)}
              disabled={quickFiles.length === 0 || waitingForOrder}
            >
              {waitingForOrder ? (orderFailed ? '排页失败，未提交' : '等待页序确认…') : `立即整卷批改（${quickFiles.length} 个文件）`}
            </Button>
          </DialogActionBar>
        </div>
      }
    >
      <form
        id="quick-grade-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (quickGradePendingRef.current || waitingForOrder || !quickFiles.length) return;
          setQuickFormError(undefined);
          setWaitingForOrder(true);
        }}
        className="space-y-4"
      >
        <ListSyncError query={providersQuery} label="批改模型" />
        {!quickCreatedBatchId && !quickCreatePayload.current && (
          <Button size="sm" onClick={() => openClassFiles(quickFiles)}
            disabled={quickGradeMutation.isPending || waitingForOrder}>改为批全班答卷</Button>
        )}
        {quickOpen && quickFiles.length > 0 && (
          <FileThumbStrip
            files={quickFiles}
            disabled={quickGradeMutation.isPending}
            onSubmitReady={waitingForOrder ? (ordered) => {
              if (quickGradePendingRef.current) return;
              quickGradePendingRef.current = true;
              setWaitingForOrder(false);
              quickGradeMutation.mutate(ordered);
            } : undefined}
            onMove={(idx, delta) => {
              if (quickGradePendingRef.current) return;
              const target = idx + delta;
              if (target < 0 || target >= quickFiles.length) return;
              setQuickFiles((prev) => {
                const next = [...prev];
                [next[idx], next[target]] = [next[target], next[idx]];
                return next;
              });
            }}
            onSortFailedChange={setOrderFailed}
            onUpdateFiles={(update) => {
              if (!quickGradePendingRef.current) setQuickFiles(update);
            }}
            onRemove={(idx) => {
              if (!quickGradePendingRef.current) {
                setQuickFiles((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
              }
            }}
          />
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="整卷名称">
            <Input
              value={quickTitle}
              disabled={quickGradeMutation.isPending}
              onChange={(e) => setQuickTitle(e.target.value)}
              placeholder="例如：八年级数学期中卷"
            />
          </Field>
          <Field label="本次补充要求（可选）">
            <Input
              value={quickInstructions}
              disabled={quickGradeMutation.isPending}
              onChange={(e) => setQuickInstructions(e.target.value)}
              placeholder="例如：请重点检查几何证明过程，步骤完整才给满分"
            />
          </Field>
        </div>

        <AssessmentFields fields={model.form.quickAssessment} disabled={quickGradeMutation.isPending} />

        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/55">
          <button
            type="button"
            aria-expanded={quickAdvancedOpen}
            onClick={() => setQuickAdvancedOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
              <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              <span>本次批改 · {gradeTemplatesQuery.isError ? '要求加载失败，请展开重试' : gradeTemplates.find((t) => t.id === quickPromptTemplateId)?.name ?? '沿用教学偏好'}</span>
            </span>
            {quickAdvancedOpen ? (
              <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" />
            ) : (
              <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
            )}
          </button>

          {quickAdvancedOpen && (
            <div className="space-y-3 border-t border-[var(--border-default)] px-3.5 py-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="批改模型">
                  <Select
                    aria-label="批改模型"
                    value={quickProviderId}
                    disabled={quickGradeMutation.isPending}
                    onValueChange={setQuickProviderId}
                    options={[
                      { value: '', label: '跟随个人默认模型' },
                      ...usableProviders.map((p) => ({
                        value: p.id,
                        label: p.name,
                      })),
                    ]}
                  />
                </Field>
                <Field label="批改要求">
                  <Select
                    aria-label="弹窗批改要求"
                    value={quickPromptTemplateId}
                    disabled={quickGradeMutation.isPending}
                    options={quickPromptOptions}
                    onValueChange={(val) => setQuickPromptOverride(val)}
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
                templates={gradeTemplates}
                selectedId={quickPromptTemplateId}
                defaultId={effectiveDefaultGradeId}
                onSelect={setQuickPromptOverride}
                disabled={quickGradeMutation.isPending}
              />

              <div className="divide-y divide-[var(--border-default)]/70 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
                <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                  <Checkbox
                    aria-labelledby="quick-high-res-label"
                    disabled={quickGradeMutation.isPending}
                    checked={quickHighRes}
                    onCheckedChange={(v) => setQuickHighResOverride(Boolean(v))}
                    className="mt-0.5"
                  />
                  <span>
                    <span id="quick-high-res-label" className="font-medium">
                      高清原卷识别
                    </span>
                    <span className="ml-1.5 text-[12px] text-[var(--ink-muted)]">
                      看清复杂连笔手写与几何图形
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                  <Checkbox
                    aria-labelledby="quick-solve-label"
                    disabled={quickGradeMutation.isPending}
                    checked={quickSolveBeforeGrade}
                    onCheckedChange={(v) => setQuickSolveOverride(Boolean(v))}
                    className="mt-0.5"
                  />
                  <span>
                    <span id="quick-solve-label" className="font-medium">
                      先独立求解，再统一评分
                    </span>
                    <span className="ml-1.5 text-[12px] text-[var(--ink-muted)]">
                      无参考答案时生成共享标准与采分点
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer select-none items-start gap-2.5 py-2.5 text-xs text-[var(--ink-primary)]">
                  <Checkbox
                    aria-labelledby="quick-recheck-label"
                    disabled={quickGradeMutation.isPending}
                    checked={quickRecheckMode === 'smart'}
                    onCheckedChange={(v) => setQuickRecheckOverride(v ? 'smart' : 'off')}
                    className="mt-0.5"
                  />
                  <span>
                    <span id="quick-recheck-label" className="font-medium">
                      高分题与存疑题自动复核
                    </span>
                    <span className="ml-1.5 text-[12px] text-[var(--ink-muted)]">
                      二次独立核验并标出分歧供教师裁定
                    </span>
                  </span>
                </label>
              </div>
            </div>
          )}
        </div>
      </form>
    </ModalDialog>
  );
}
