import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileText, ListChecks, Upload, X } from 'lucide-react';
import type { Batch, Paper, PaperSourceKind } from '@hongbi/schema';
import { api } from '@/lib/api';
import {
  UPLOAD_LIMIT_HINT,
  validateIncomingFiles,
} from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import type { UploadProgressStage } from '@/components/UploadProgressBanner';
import { Badge, Button, DialogActionBar, Field, Input, ModalDialog, cn } from '@/components/ui/primitives';

export type PromoteMode = 'extract' | 'draft';

export interface PromotePaperModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  batchId: string;
  batchTitle: string;
  submissionId?: string;
  hasDraftStandard?: boolean;
  questionCountHint?: number;
  onPromoted?: (res: {
    paper: Paper;
    questionCount: number;
    batch: Batch;
    matched: number;
    mode: PromoteMode;
    sourceKind: PaperSourceKind;
  }) => void;
}

export function PromotePaperModal({
  open,
  onOpenChange,
  batchId,
  batchTitle,
  submissionId,
  hasDraftStandard = false,
  questionCountHint,
  onPromoted,
}: PromotePaperModalProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const submitLock = useSubmitLock();

  const [mode, setMode] = useState<PromoteMode>('extract');
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [overrideFiles, setOverrideFiles] = useState<File[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [titleError, setTitleError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [uploadStage, setUploadStage] = useState<UploadProgressStage | null>(null);

  useEffect(() => () => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    setMode('extract');
    setTitle(`${batchTitle} · 标准试卷`);
    setSubject('');
    setOverrideFiles([]);
    setTitleError(undefined);
    setFormError(undefined);
  }, [open, batchTitle]);

  const promoteMutation = useMutation({
    mutationFn: async (vars: {
      chosenMode: PromoteMode;
      paperTitle: string;
      paperSubject: string;
      files: File[];
    }) => {
      if (vars.chosenMode === 'extract') {
        if (vars.files.length > 0) {
          uploadAbortRef.current?.abort();
          const controller = new AbortController();
          uploadAbortRef.current = controller;
          setUploadStage({ phase: 'preparing', done: 0, total: vars.files.length });
          const overridePayloads = await prepareMultipartFiles(vars.files, {
            signal: controller.signal,
            onProgress: (done, total) => setUploadStage({ phase: 'preparing', done, total }),
          });
          if (controller.signal.aborted) throw new Error('上传已取消');
          setUploadStage({ phase: 'uploading', percent: 0 });
          const res = await api.promoteBatchPaper(
            batchId,
            {
              title: vars.paperTitle,
              subject: vars.paperSubject,
              extractWithAi: true,
              sourceKind: 'library',
              overrideSourceFiles: overridePayloads,
            },
            {
              signal: controller.signal,
              onProgress: (percent) => setUploadStage({ phase: 'uploading', percent }),
            },
          );
          return { ...res, mode: 'extract' as const, sourceKind: 'library' as const };
        }
        const res = await api.promoteBatchPaper(batchId, {
          ...(submissionId ? { submissionId } : {}),
          title: vars.paperTitle,
          subject: vars.paperSubject,
          extractWithAi: true,
          sourceKind: 'library',
        });
        return { ...res, mode: 'extract' as const, sourceKind: 'library' as const };
      }
      const res = await api.promoteBatchPaper(batchId, {
        ...(hasDraftStandard ? { fromDraft: true } : {}),
        ...(submissionId ? { submissionId } : {}),
        title: vars.paperTitle,
        subject: vars.paperSubject,
        extractWithAi: false,
        sourceKind: 'draft',
      });
      return { ...res, mode: 'draft' as const, sourceKind: 'draft' as const };
    },
    onSuccess: (res) => {
      onOpenChange(false);
      setTitleError(undefined);
      setFormError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      if (submissionId) {
        void queryClient.invalidateQueries({ queryKey: ['submission', submissionId] });
      }
      void queryClient.invalidateQueries({ queryKey: ['papers'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      onPromoted?.(res);
    },
    onError: (err) => {
      if (err instanceof StaleSessionError) return;
      setFormError((err as Error).message);
    },
    onSettled: () => {
      uploadAbortRef.current = null;
      setUploadStage(null);
      submitLock.release();
    },
  });

  const isPending = promoteMutation.isPending || submitLock.locked;

  const handleClose = () => {
    if (isPending) return;
    onOpenChange(false);
    setTitleError(undefined);
    setFormError(undefined);
  };

  const addFiles = (incoming: FileList | File[]) => {
    if (isPending) return;
    const arr = Array.from(incoming);
    if (!arr.length) return;
    const { valid, error } = validateIncomingFiles(arr, overrideFiles);
    setFormError(error);
    if (valid.length > 0) {
      setOverrideFiles((prev) => [...prev, ...valid]);
    }
  };

  return (
    <ModalDialog
      open={open}
      preventClose={isPending}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
      title="沉淀进题库"
      description="将当前批改任务的原卷沉淀到试卷库并绑定本批次，后续复批与错题自动复用题库原题与高清配图。"
      widthClass="max-w-xl"
      footer={
        <div className="w-full space-y-2.5">
          <UploadProgressBanner
            stage={uploadStage}
            ariaLabel="原卷上传进度"
            slot="promote-upload-progress"
            onCancel={uploadStage ? () => uploadAbortRef.current?.abort() : undefined}
          />
          <DialogActionBar error={formError}>
            {!uploadStage && (
              <Button variant="secondary" disabled={isPending} onClick={handleClose}>
                取消
              </Button>
            )}
            <Button
              type="submit"
              form="promote-paper-modal-form"
              variant="brand"
              loading={isPending}
            >
              {mode === 'extract' ? '开始高保真提取入库' : '存为待入库草稿卷'}
            </Button>
          </DialogActionBar>
        </div>
      }
    >
      <form
        id="promote-paper-modal-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (submitLock.lockedRef.current) return;
          const trimmedTitle = title.trim();
          if (!trimmedTitle) {
            setTitleError('请填写试卷名称');
            setFormError(undefined);
            window.setTimeout(() => document.getElementById('promote-paper-title')?.focus(), 0);
            return;
          }
          setTitleError(undefined);
          setFormError(undefined);
          submitLock.trigger(() => {
            promoteMutation.mutate({
              chosenMode: mode,
              paperTitle: trimmedTitle,
              paperSubject: subject.trim(),
              files: overrideFiles,
            });
          });
        }}
        className="space-y-4"
      >
        <div role="radiogroup" aria-label="入库方式" className="grid grid-cols-1 gap-2.5">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'extract'}
            disabled={isPending}
            onClick={() => {
              if (!isPending) setMode('extract');
            }}
            className={cn(
              'w-full rounded-[6px] border p-3.5 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60',
              mode === 'extract'
                ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--ink-primary)]">
                <ListChecks className="h-4 w-4 text-[var(--brand)]" />
                高保真结构化提取入库
              </span>
              <Badge tone="info">推荐</Badge>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
              后台完整提取全卷全部题目与 LaTeX 公式、自动裁剪高清原图，提取完成后立即回绑升级本批次全部答卷与错题。
            </p>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={mode === 'draft'}
            disabled={isPending}
            onClick={() => {
              if (!isPending) setMode('draft');
            }}
            className={cn(
              'w-full rounded-[6px] border p-3.5 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60',
              mode === 'draft'
                ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--ink-primary)]">
                <FileText className="h-4 w-4 text-[var(--verdict-review)]" />
                快速存为待入库草稿卷
              </span>
              <Badge tone="review">秒级完成</Badge>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
              将当前{hasDraftStandard ? '共享定锚标准' : questionCountHint ? ` ${questionCountHint} 道题批改结果` : '批改结果'}
              直接保存为草稿试卷，可稍后进入试卷校对台补全题干与解析再一键转正入正式题库。
            </p>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <Field id="promote-paper-title" label="试卷名称" required error={titleError}>
              <Input
                value={title}
                disabled={isPending}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (titleError) setTitleError(undefined);
                }}
                autoFocus
              />
            </Field>
          </div>
          <Field label="学科">
            <Input
              value={subject}
              disabled={isPending}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="如：数学"
            />
          </Field>
        </div>

        {mode === 'extract' && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-[var(--ink-primary)]">
                补传空白原卷（可选，去手写更清晰）
              </label>
              {overrideFiles.length > 0 && (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => setOverrideFiles([])}
                  className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                >
                  清空已选
                </button>
              )}
            </div>
            <div
              onDragOver={(e) => {
                if (isPending) return;
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (!isPending) addFiles(e.dataTransfer.files);
              }}
              onClick={() => {
                if (!isPending) fileInputRef.current?.click();
              }}
              className={cn(
                'flex flex-col items-center justify-center gap-1 rounded-[6px] border border-dashed px-4 py-4 text-center transition-colors',
                isPending ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                dragOver
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)]/35'
                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]/60 hover:border-[var(--brand)]',
              )}
            >
              <Upload className="h-4 w-4 text-[var(--ink-muted)]" />
              <p className="text-xs text-[var(--ink-secondary)]">
                点击或拖入空白试卷 PDF / 图片；不上传则自动复用本批次最清晰答卷作为底图
              </p>
              <p className="text-[11px] text-[var(--ink-muted)]">{UPLOAD_LIMIT_HINT}</p>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                disabled={isPending}
                accept="application/pdf,image/png,image/jpeg,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
                className="hidden"
                aria-label="补传空白原卷文件"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>

            {overrideFiles.length > 0 && (
              <ul className="space-y-1">
                {overrideFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                  >
                    <span className="truncate text-[var(--ink-primary)]">{file.name}</span>
                    <button
                      type="button"
                      disabled={isPending}
                      aria-label={`移除 ${file.name}`}
                      onClick={() => setOverrideFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </form>
    </ModalDialog>
  );
}
