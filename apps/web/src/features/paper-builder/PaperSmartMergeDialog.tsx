import { formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge, Button, DialogActionBar, Field, Input } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';

import { SOLID_FOCUS_RING } from './editorFocus';
import { usePaperMerge } from './usePaperMerge';

export function PaperSmartMergeDialog(props: Parameters<typeof usePaperMerge>[0]) {
  const {
    open, onOpenChange, analysis, mergeLock, confirmButtonRef, sharedRadioRef, sumRadioRef,
    mergeNo, setMergeNo, mergeMaxScoreText, setMergeMaxScoreText, dedupSharedStem,
    setDedupSharedStem, mergeNoError, setMergeNoError, mergeScoreError, setMergeScoreError,
    mergeFormError, setMergeFormError, mergeMutation, busy, isSharedSelected, isSumSelected,
    previewStem, handleRadioKeyDown,
  } = usePaperMerge(props);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className={cn(
          'max-w-xl',
          "[&>button[aria-label='关闭']]:max-sm:min-h-[40px] [&>button[aria-label='关闭']]:max-sm:min-w-[40px]",
          "[&>button[aria-label='关闭']]:focus-visible:ring-[var(--brand)] [&>button[aria-label='关闭']]:focus-visible:ring-offset-1 [&>button[aria-label='关闭']]:focus-visible:ring-offset-[var(--bg-surface)]",
        )}
        hideClose={busy}
        onOpenAutoFocus={(e) => {
          if (mergeNo.trim() && confirmButtonRef.current && !confirmButtonRef.current.disabled) {
            e.preventDefault();
            confirmButtonRef.current.focus();
          }
        }}
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{`智能合并题目（共 ${analysis.picked.length} 题）`}</DialogTitle>
          <DialogDescription>
            自动识别父题号、校验原卷共享分值并剥离重复公共大题干，合并后同步更新整卷 LaTeX。
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          <form
            id="paper-smart-merge-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (mergeLock.lockedRef.current || !analysis.areContiguous) return;
              const trimmedNo = mergeNo.trim();
              const scoreVal = Number(mergeMaxScoreText);
              let hasErr = false;
              if (!trimmedNo) {
                setMergeNoError('请填写合并后题号');
                hasErr = true;
              } else {
                setMergeNoError(undefined);
              }
              if (
                mergeMaxScoreText.trim() === '' ||
                !Number.isFinite(scoreVal) ||
                scoreVal < 0 ||
                scoreVal > 1000
              ) {
                setMergeScoreError('满分须在 0–1000 分之间');
                hasErr = true;
              } else {
                setMergeScoreError(undefined);
              }
              setMergeFormError(undefined);
              if (hasErr) return;
              mergeLock.trigger(() =>
                mergeMutation.mutate({
                  no: trimmedNo,
                  maxScore: Math.round(scoreVal * 100) / 100,
                  dedupSharedStem,
                }),
              );
            }}
            className="space-y-3.5"
          >
            {/* 即将合并的 2..N 道题清单（平铺底线分隔，无双层外框） */}
            <div
              data-slot="merge-question-manifest"
              className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-default)] pb-2.5 text-xs"
            >
              {analysis.picked.map((q, idx) => (
                <span key={q.id} className="inline-flex items-center gap-1.5">
                  {idx > 0 && <span className="font-mono-data text-[var(--ink-muted)]">+</span>}
                  <span className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-data font-medium text-[var(--ink-primary)]">
                    <span>{q.no}</span>
                    <span className="text-[10px] text-[var(--ink-muted)]">{formatScore(q.maxScore)}分</span>
                  </span>
                </span>
              ))}
              <span className="mx-0.5 font-mono-data font-semibold text-[var(--brand)]">→</span>
              <span className="inline-flex items-center rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-2 py-0.5 font-mono-data font-semibold text-[var(--brand-ink)]">
                第 {mergeNo.trim() || '?'} 题
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field id="paper-merge-no" label="合并后题号" required error={mergeNoError}>
                <Input
                  value={mergeNo}
                  onChange={(e) => {
                    setMergeNo(e.target.value);
                    if (mergeNoError) setMergeNoError(undefined);
                  }}
                  className={cn('sm:h-9 max-sm:min-h-[40px] font-mono-data max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
              <Field
                id="paper-merge-max-score"
                label="合并后满分（分）"
                required
                error={mergeScoreError}
              >
                <Input
                  type="number"
                  min="0"
                  max="1000"
                  step="0.01"
                  value={mergeMaxScoreText}
                  onChange={(e) => {
                    setMergeMaxScoreText(e.target.value);
                    if (mergeScoreError) setMergeScoreError(undefined);
                  }}
                  className={cn('sm:h-9 max-sm:min-h-[40px] font-mono-data max-sm:text-[16px]', SOLID_FOCUS_RING)}
                />
              </Field>
            </div>

            {/* 同分小问智能分值二选一卡片（6 分共享 vs 18 分累加，支持方向键切换与单选圆点指示） */}
            {analysis.uniformScore !== null && (
              <div className="space-y-1.5" role="radiogroup" aria-label="快捷分值计算方案">
                <p className="text-xs font-medium text-[var(--ink-secondary)]">
                  快捷分值方案（点击或方向键切换，也可在上方直接输入任意分值）
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    ref={sharedRadioRef}
                    type="button"
                    role="radio"
                    aria-checked={isSharedSelected}
                    tabIndex={isSharedSelected || !isSumSelected ? 0 : -1}
                    onKeyDown={handleRadioKeyDown}
                    onClick={() => {
                      setMergeMaxScoreText(String(analysis.uniformScore));
                      setMergeScoreError(undefined);
                    }}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-[6px] border p-2.5 max-sm:min-h-[44px] text-left transition-colors cursor-pointer',
                      SOLID_FOCUS_RING,
                      isSharedSelected
                        ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-1.5 font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors',
                            isSharedSelected
                              ? 'border-[var(--brand)] bg-[var(--brand)]'
                              : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                          )}
                        >
                          {isSharedSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                        </span>
                        <span>按原卷大题共享总分：{formatScore(analysis.uniformScore)} 分</span>
                      </span>
                      {analysis.suspectedRepeatedScore && <Badge tone="review">推荐</Badge>}
                    </div>
                    <span className="pl-5 text-[11px] leading-snug text-[var(--ink-muted)]">
                      适用于原卷仅标大题总分、提取时重复赋给各小问
                    </span>
                  </button>

                  <button
                    ref={sumRadioRef}
                    type="button"
                    role="radio"
                    aria-checked={isSumSelected}
                    tabIndex={isSumSelected ? 0 : -1}
                    onKeyDown={handleRadioKeyDown}
                    onClick={() => {
                      setMergeMaxScoreText(String(analysis.sumScore));
                      setMergeScoreError(undefined);
                    }}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-[6px] border p-2.5 max-sm:min-h-[44px] text-left transition-colors cursor-pointer',
                      SOLID_FOCUS_RING,
                      isSumSelected
                        ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors',
                          isSumSelected
                            ? 'border-[var(--brand)] bg-[var(--brand)]'
                            : 'border-[var(--ink-muted)] bg-[var(--bg-surface)]',
                        )}
                      >
                        {isSumSelected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                      </span>
                      <span>按各小问累加：{formatScore(analysis.sumScore)} 分</span>
                    </span>
                    <span className="pl-5 font-mono-data text-[11px] leading-snug text-[var(--ink-muted)]">
                      {analysis.picked.map((q) => formatScore(q.maxScore)).join(' + ')} ={' '}
                      {formatScore(analysis.sumScore)} 分
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* 公共大题干自动去重开关 + 单层实时预览框（无框套框） */}
            <div className="space-y-2 border-t border-[var(--border-default)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex max-sm:min-h-[40px] items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                  <Checkbox
                    checked={dedupSharedStem}
                    onCheckedChange={(v) => setDedupSharedStem(Boolean(v))}
                    className={cn('data-[state=unchecked]:border-[var(--ink-muted)]', SOLID_FOCUS_RING)}
                  />
                  <span>自动合并去重公共大题干</span>
                </label>
                {analysis.hasSharedStemDedup && dedupSharedStem && (
                  <Badge tone="correct">已剥离重复大题干</Badge>
                )}
              </div>
              <div
                data-slot="merge-stem-preview"
                className="max-h-40 overflow-y-auto rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/65 px-3 py-2 text-xs leading-relaxed text-[var(--ink-primary)] whitespace-pre-line"
              >
                <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">合并后题干预览</p>
                <MathText text={previewStem} emptyFallback="（暂无题干）" />
              </div>
            </div>
          </form>
        </div>
        <DialogFooter>
          <DialogActionBar error={mergeFormError}>
            <Button
              variant="secondary"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              ref={confirmButtonRef}
              type="submit"
              form="paper-smart-merge-form"
              variant="brand"
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              disabled={!analysis.areContiguous}
              loading={busy}
            >
              确认合并
            </Button>
          </DialogActionBar>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
