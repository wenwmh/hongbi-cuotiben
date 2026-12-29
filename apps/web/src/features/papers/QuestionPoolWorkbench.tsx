import { Switch } from '@/components/ui/controls';
import { Button, DialogActionBar, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { PoolPhotoUpload } from './PoolPhotoUpload';
import { PoolPhotoFields } from './PoolPhotoFields';
import { usePoolPhotoCapture, type PhotoCaptureOptions } from './usePoolPhotoCapture';

export function PoolPhotoCaptureDialog({
  onOpenChange,
  ...options
}: PhotoCaptureOptions & { onOpenChange: (open: boolean) => void }) {
  const { open } = options;
  const {
    activePhoto, photoItems, draft, edit, pooled, poolResult, choosing, unknown, stale, recheck,
    addToPaper, readyPapers, target, paperQuestionNo, loadingPaper,
    formError, setFormError, receipt, clearFeedback, busy, locked, canSubmit, submitLabel,
    saving, lockedRef, submit, retryAfterReview, discardManual,
  } = usePoolPhotoCapture(options);
  const { alsoAddToPaper, targetPaperId } = draft;

  return (
    <ModalDialog
      open={open}
      preventClose={busy}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title="连续拍照录入题库"
      description="关闭弹窗或切换页面后继续识别。刷新会中断识别，需手动重试。"
      widthClass="max-w-3xl h-[90dvh]"
      footer={
        <div className="grid w-full min-w-0 gap-2 [overflow-wrap:anywhere]">
          {receipt && <p role="status" className="text-sm text-[var(--brand-ink)]">{receipt}</p>}
          {choosing && <p className="text-xs text-[var(--ink-secondary)]">请在队列中选择下一题核对。</p>}
          {stale && (
            <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
              仅恢复旧稿，最新内容和保存结果无法确认。请先核对题库、目标试卷和题号，复制所需内容后移除旧稿。
            </p>
          )}
          {!choosing && pooled && !recheck && !busy && (
            <p className="text-xs text-[var(--ink-secondary)]">
              {poolResult === 'reused' ? '已复用题库已有题目' : '题目已入库'}，内容只读。
              {unknown ? '请先核对加卷结果。' : '仅可修改目标试卷和题号。'}
            </p>
          )}
          <DialogActionBar error={formError
            ? <span className="block max-h-[20dvh] overflow-y-auto whitespace-pre-wrap">{formError}</span>
            : !locked && addToPaper && !target && '请选择目标试卷'}>
            <Button
              variant="secondary"
              disabled={busy}
              className="max-sm:min-h-[40px]"
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="pool-photo-capture-form"
              variant="brand"
              disabled={!canSubmit}
              loading={saving}
              className="max-sm:min-h-[40px]"
            >
              {pooled ? '仅加入试卷' : submitLabel}
            </Button>
          </DialogActionBar>
        </div>
      }
    >
      <form
        id="pool-photo-capture-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="space-y-4"
      >
        <PoolPhotoUpload
          open={open}
          busy={busy}
          lockedRef={lockedRef}
          clearFeedback={clearFeedback}
          setFormError={setFormError}
        />

        {!choosing && unknown && (
          <p role="alert" className="text-sm text-[var(--verdict-wrong)]">
            {recheck ? '入库版本无法确认，请核对题库和目标试卷。原稿已保留，可重新查重入库。'
              : pooled ? '加卷结果未知，请先检查试卷。' : '入库结果未知，请先核对题库。'}
            <button type="button" className="ml-2 underline" onClick={retryAfterReview}>
              {recheck ? '已核对，重新检查原稿' : '已核对，允许手动重试'}
            </button>
          </p>
        )}
        <PoolPhotoFields
          draft={draft}
          edit={edit}
          activePhoto={activePhoto}
          photoItems={photoItems}
          disabled={locked || Boolean(pooled)}
          choosing={choosing}
        />
        {!choosing && (readyPapers.length > 0 || addToPaper) && (
          <fieldset disabled={locked} className="min-w-0 space-y-2 border-t border-[var(--border-default)] pt-3 text-xs">
            {!pooled && (
              <label className="inline-flex cursor-pointer items-center gap-2">
                <Switch checked={alsoAddToPaper} onCheckedChange={(alsoAddToPaper) => edit({ alsoAddToPaper })} />
                <span className="font-medium text-[var(--ink-secondary)]">同时加入现有试卷</span>
              </label>
            )}
            {addToPaper && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <Select
                    aria-label="选择目标试卷"
                    value={targetPaperId}
                    onChange={(e) => edit({ targetPaperId: e.target.value, paperQuestionNo: null })}
                    className="max-sm:min-h-[40px] max-sm:text-[16px]"
                  >
                    <option value="">请选择试卷…</option>
                    {readyPapers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}
                      </option>
                    ))}
                  </Select>
                </div>
                {targetPaperId && (
                  <Input
                    id="pool-cap-paper-no"
                    aria-label="加入试卷题号"
                    value={paperQuestionNo}
                    onChange={(e) => edit({ paperQuestionNo: e.target.value })}
                    placeholder={loadingPaper ? '自动分配题号…' : '加入试卷题号'}
                    className="font-mono-data max-sm:min-h-[40px] max-sm:text-[16px]"
                  />
                )}
              </div>
            )}
            {pooled && !activePhoto && (
              <button type="button" className="underline" onClick={() => {
                if (!window.confirm('放弃加卷并清空本次手填内容？')) return;
                discardManual();
              }}>放弃加卷</button>
            )}
          </fieldset>
        )}
      </form>
    </ModalDialog>
  );
}
