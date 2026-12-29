import { Camera, ImagePlus, Send, PenLine, X } from 'lucide-react';
import type { StudentMistakeView } from '@hongbi/schema';
import { Button, FormError, Input, Textarea } from '@/components/ui/primitives';
import { formatFileSize } from '../studentUi';
import type { useCorrectionDraft } from './useCorrectionDraft';

export function CorrectionForm({ mistake, draft }: {
  mistake: StudentMistakeView;
  draft: ReturnType<typeof useCorrectionDraft>;
}) {
  const {
    answer, setAnswer, note, setNote, formError, setFormError, isSubmitting,
    cameraRef, albumRef, imageFile, imagePreviewUrl, clearSelectedImage, handleSelectImage,
    handleSubmitCorrection, handleSubmitAndAiCheck, saving, checking,
  } = draft;

  return (
    <form onSubmit={handleSubmitCorrection} className="space-y-3.5">
      <div>
        <label
          htmlFor={`corr-answer-${mistake.id}`}
          className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
        >
          订正答案与解题思路
        </label>
        <Textarea
          id={`corr-answer-${mistake.id}`}
          rows={3}
          disabled={isSubmitting}
          value={answer}
          onChange={(e) => {
            setAnswer(e.target.value);
            if (formError) setFormError(null);
          }}
          placeholder="在纸页写下正确的推导步骤，或直接拍下手写订正过程…"
          className="font-editorial-serif placeholder:font-sans rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:text-sm"
        />
      </div>

      <div>
        <label
          htmlFor={`corr-note-${mistake.id}`}
          className="mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]"
        >
          反思笔记（选填）
        </label>
        <Input
          id={`corr-note-${mistake.id}`}
          disabled={isSubmitting}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="例如：含参二次方程第一步先检验首项系数非零"
          className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] max-sm:text-[16px] sm:h-9 sm:min-h-[36px] sm:text-xs"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          aria-label="拍订正照片"
          className="hidden"
          onChange={(e) => {
            void handleSelectImage(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <input
          ref={albumRef}
          type="file"
          accept="image/*"
          aria-label="选择订正照片"
          className="hidden"
          onChange={(e) => {
            void handleSelectImage(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button
          type="button"
          variant="secondary"
          size="md"
          disabled={isSubmitting}
          onClick={() => cameraRef.current?.click()}
          className="min-h-[44px] rounded-[4px] text-xs sm:min-h-[36px]"
        >
          <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
          拍订正照片
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="md"
          disabled={isSubmitting}
          onClick={() => albumRef.current?.click()}
          className="min-h-[44px] rounded-[4px] text-xs sm:min-h-[36px]"
        >
          <ImagePlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
          从相册选图
        </Button>
      </div>

      {imageFile && (
        <div className="relative inline-flex max-w-full items-center gap-3 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2 pr-10">
          {imagePreviewUrl ? (
            <img
              src={imagePreviewUrl}
              alt="待上传订正照片预览"
              className="h-14 w-14 shrink-0 rounded-[3px] border border-[var(--border-default)] object-cover"
            />
          ) : (
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[3px] bg-[var(--bg-canvas)] text-[var(--ink-muted)]">
              <Camera className="h-4 w-4" />
            </div>
          )}
          <div className="min-w-0">
            <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
              {imageFile.name}
            </p>
            <p className="font-mono-data text-[12px] text-[var(--ink-muted)]">
              {formatFileSize(imageFile.size)}
            </p>
          </div>
          <button
            type="button"
            aria-label="清除订正照片"
            disabled={isSubmitting}
            onClick={clearSelectedImage}
            className="absolute right-1 top-1 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:bg-[var(--verdict-wrong)] hover:text-white cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <FormError>{formError}</FormError>

      <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
        <Button
          type="submit"
          variant="secondary"
          size="lg"
          loading={saving}
          disabled={isSubmitting}
          className="min-h-[44px] w-full rounded-[4px] text-xs font-medium sm:min-h-[40px] sm:text-sm"
        >
          <Send className="h-3.5 w-3.5" />
          提交本次订正
        </Button>
        <Button
          type="button"
          variant="brand"
          size="lg"
          loading={checking}
          disabled={isSubmitting}
          onClick={handleSubmitAndAiCheck}
          className="min-h-[44px] w-full rounded-[4px] bg-[var(--action-primary)] text-xs font-semibold text-white hover:bg-[var(--action-primary-hover)] sm:text-sm"
        >
          <PenLine className="h-3.5 w-3.5" />
          AI 检查订正
        </Button>
      </div>
    </form>
  );
}
