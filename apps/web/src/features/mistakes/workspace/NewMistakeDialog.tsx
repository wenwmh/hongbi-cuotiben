import { Camera, Upload } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { Badge, Button, DialogActionBar, Field, Input, ModalDialog, Select, Spinner, Textarea } from '@/components/ui/primitives';
import { Checkbox } from '@/components/ui/controls';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/components/ui/utils';
import { SimilarQuestions } from './SimilarQuestions';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeEntry } from './useMistakeEntry';

export function NewMistakeDialog({ filters, entry }: {
  filters: ReturnType<typeof useMistakeFilters>;
  entry: ReturnType<typeof useMistakeEntry>;
}) {
  const { topics } = filters;
  const {
    newMistakeOpen, setNewMistakeOpen, newMistakeMode, setNewMistakeMode, mTitle, setMTitle,
    mStem, setMStem, mAnalysis, setMAnalysis, mTopicId, setMTopicId, mLinkedPaperQuestionId,
    mRecognized, mKeepFigure, setMKeepFigure, mPhotoDragOver, setMPhotoDragOver,
    newMistakeFieldErrors, setNewMistakeFieldErrors, newMistakeFormError, setNewMistakeFormError,
    newMistakeLock, newMistakePhotoInputRef, resetNewMistakeDraft, recognizeNewMistakeMutation,
    handleNewMistakePhotoFile, createMistakeMutation,
  } = entry;
  return (
    <ModalDialog
      open={newMistakeOpen}
      preventClose={
        createMistakeMutation.isPending ||
        recognizeNewMistakeMutation.isPending ||
        newMistakeLock.locked
      }
      onOpenChange={(open) => {
        const busy =
          createMistakeMutation.isPending ||
          recognizeNewMistakeMutation.isPending ||
          newMistakeLock.locked;
        if (!open && busy) return;
        setNewMistakeOpen(open);
        if (!open) {
          resetNewMistakeDraft();
        }
      }}
      title="录入新错题"
      description="拍照或按 Ctrl+V 粘贴图片，自动识别公式、裁剪配图并提示相似题。也可手动录入。"
      widthClass="max-w-2xl"
      footer={
        <DialogActionBar error={newMistakeFormError}>
          <Button
            type="button"
            variant="secondary"
            disabled={
              createMistakeMutation.isPending ||
              recognizeNewMistakeMutation.isPending ||
              newMistakeLock.locked
            }
            onClick={() => {
              setNewMistakeOpen(false);
              resetNewMistakeDraft();
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="new-mistake-form"
            variant="primary"
            disabled={recognizeNewMistakeMutation.isPending}
            loading={createMistakeMutation.isPending || newMistakeLock.locked}
          >
            保存错题
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="new-mistake-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (newMistakeLock.lockedRef.current || recognizeNewMistakeMutation.isPending) return;
          const trimmedTitle = mTitle.trim();
          const trimmedStem = mStem.trim();
          const errors: { title?: string; stem?: string } = {};
          if (!trimmedTitle) errors.title = '请填写错题标题';
          if (!trimmedStem) errors.stem = '请填写原题题干';
          setNewMistakeFieldErrors(errors);
          setNewMistakeFormError(undefined);
          const firstInvalid = errors.title
            ? 'new-mistake-title'
            : errors.stem
              ? 'new-mistake-stem'
              : null;
          if (firstInvalid) {
            window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
            return;
          }
          newMistakeLock.trigger(() => {
            createMistakeMutation.mutate({
              title: trimmedTitle,
              stemLatex: trimmedStem,
              analysisLatex: mAnalysis.trim() || undefined,
              topicIds: mTopicId ? [mTopicId] : [],
              paperQuestionId: mLinkedPaperQuestionId,
              figureImage:
                mKeepFigure && mRecognized?.croppedFigure ? mRecognized.croppedFigure : undefined,
            });
          });
        }}
        className="space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
          <SegmentedControl
            aria-label="错题录入方式"
            size="sm"
            value={newMistakeMode}
            onValueChange={(next) => setNewMistakeMode(next as 'photo' | 'manual')}
            options={[
              { value: 'photo', label: '拍照识别录入' },
              { value: 'manual', label: '手动填写' },
            ]}
          />
          <span className="text-xs text-[var(--ink-muted)]">支持 Ctrl/⌘+V 粘贴单题截图</span>
        </div>

        {newMistakeMode === 'photo' && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setMPhotoDragOver(true);
            }}
            onDragLeave={() => setMPhotoDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setMPhotoDragOver(false);
              handleNewMistakePhotoFile(e.dataTransfer.files?.[0]);
            }}
            className={cn(
              'rounded-[6px] border border-dashed p-3 space-y-2 transition-colors',
              mPhotoDragOver
                ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
                : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-[var(--ink-primary)]">
                <Camera className="h-4 w-4 shrink-0 text-[var(--brand)]" />
                <span className="font-medium">
                  {recognizeNewMistakeMutation.isPending
                    ? '正在识别题目与裁剪原图配图…'
                    : mRecognized
                      ? '已识别填充下方内容，可直接微调或保存'
                      : '拍照、选图、拖入或直接 Ctrl/⌘+V 粘贴单题图片'}
                </span>
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                disabled={recognizeNewMistakeMutation.isPending || createMistakeMutation.isPending}
                onClick={() => newMistakePhotoInputRef.current?.click()}
              >
                <Upload className="h-3.5 w-3.5" />
                {mRecognized ? '重新拍照 / 换图' : '拍照 / 选图'}
              </Button>
              <input
                ref={newMistakePhotoInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  handleNewMistakePhotoFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </div>

            {recognizeNewMistakeMutation.isPending && (
              <div className="flex items-center gap-2 rounded-[4px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] px-2.5 py-2 text-xs text-[var(--verdict-info)]">
                <Spinner className="h-3.5 w-3.5" />
                <span>正在识别题干、公式、参考解析并检测高频错题/题库相似题…</span>
              </div>
            )}
          </div>
        )}

        <SimilarQuestions filters={filters} entry={entry} />

        <Field id="new-mistake-title" label="错题标题" required error={newMistakeFieldErrors.title}>
          <Input
            value={mTitle}
            onChange={(e) => {
              setMTitle(e.target.value);
              if (newMistakeFieldErrors.title) {
                setNewMistakeFieldErrors((prev) => ({ ...prev, title: undefined }));
              }
            }}
            placeholder="如：二次根式开方符号易错题"
            autoFocus={newMistakeMode === 'manual'}
          />
        </Field>
        <Field id="new-mistake-stem" label="原题题干" required error={newMistakeFieldErrors.stem}>
          <Textarea
            rows={4}
            value={mStem}
            onChange={(e) => {
              setMStem(e.target.value);
              if (newMistakeFieldErrors.stem) {
                setNewMistakeFieldErrors((prev) => ({ ...prev, stem: undefined }));
              }
            }}
            placeholder="输入原题题干与公式…"
          />
        </Field>
        {mStem.trim().length > 0 && (
          <div className="border-l-2 border-[var(--brand-border)] pl-3 py-1 text-xs">
            <p className="mb-1 text-xs font-medium text-[var(--ink-muted)]">公式渲染预览</p>
            <MathText text={mStem} />
          </div>
        )}

        {mRecognized?.croppedFigure && (
          <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                <Checkbox checked={mKeepFigure} onCheckedChange={(v) => setMKeepFigure(Boolean(v))} />
                <span>保留原图配图</span>
              </label>
              <Badge tone="info">自动裁剪高清配图</Badge>
            </div>
            {mKeepFigure && (
              <img
                src={`data:${mRecognized.croppedFigure.mime};base64,${mRecognized.croppedFigure.data}`}
                alt="自动裁剪错题配图"
                className="max-h-36 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
              />
            )}
          </div>
        )}

        <Field label="参考答案与解析（可选）">
          <Textarea
            rows={2}
            value={mAnalysis}
            onChange={(e) => setMAnalysis(e.target.value)}
            placeholder="拍照识别后自动填充，也可手动补充讲评要点…"
          />
        </Field>

        {topics.length > 0 && (
          <Field label="归属专题（可选）">
            <Select
              aria-label="归属专题"
              value={mTopicId}
              onValueChange={setMTopicId}
              options={[
                { value: '', label: '不归类' },
                ...topics.map((t) => ({ value: t.id, label: t.title })),
              ]}
            />
          </Field>
        )}
      </form>
    </ModalDialog>
  );
}
