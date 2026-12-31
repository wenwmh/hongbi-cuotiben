import { Upload, FolderArchive, FolderOpen, Layers } from 'lucide-react';
import { UPLOAD_LIMIT_HINT } from '@/lib/files';
import { readClassAnswerSources } from '@/lib/classAnswerImport';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { Button } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import type { useAnswerImport } from './useAnswerImport';
import type { LoadedBatch } from './useBatchDetail';

export function AnswerDropzone({ detail, uploads }: {
  detail: LoadedBatch;
  uploads: ReturnType<typeof useAnswerImport>;
}) {
  const { push } = useToast();
  const { assignmentDetail, assignmentReady } = detail;
  const {
    singleFileInputRef, multiFileInputRef, zipFileInputRef, folderInputRef, uploadDropzoneRef,
    dragOver, setDragOver, setManualUploadExpanded, uploadAbortRef, uploadQueueRef, uploading,
    uploadPaused, setUploadPaused, uploadStage, uploadStatusText, prepareFiles,
    acceptImportedSources, prepareZipFile, prepareDroppedSources, showUploadDropzone,
  } = uploads;
  return (
    <>
      {assignmentReady && (assignmentDetail && !showUploadDropzone ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs text-[var(--ink-secondary)]">
          <span className="inline-flex items-center gap-2">
            <Upload className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
            <span>如有未用手机交卷的纸质答卷，可由老师直接代传并绑定学生</span>
          </span>
          <Button size="sm" variant="secondary" onClick={() => setManualUploadExpanded(true)}>
            <Upload className="h-3.5 w-3.5" />
            教师代传 / 补传答卷
          </Button>
        </div>
      ) : (
        <div
          ref={uploadDropzoneRef}
          onDragOver={(e) => {
            e.preventDefault();
            if (!uploading) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void prepareDroppedSources(e.dataTransfer)
              .catch((error) => push((error as Error).message, 'error'));
          }}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-dashed px-4 ${
            detail.submissions.length > 0 && !uploading ? 'py-2.5' : 'py-3.5'
          } transition-colors ${
            dragOver
              ? 'border-[var(--brand)] bg-[var(--brand-tint)]/75'
              : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Upload className="h-4 w-4 shrink-0 text-[var(--brand)]" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-[var(--ink-primary)] sm:text-[13px]">
                {uploadStatusText ?? '拖入 ZIP、文件夹或答卷照片补传批改'}
              </p>
              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                全班 ZIP 或文件夹按学生目录自动合并多页，兼容常见中文压缩包（{UPLOAD_LIMIT_HINT}）
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="brand"
              className="max-sm:min-h-[40px]"
              disabled={uploading}
              onClick={() => zipFileInputRef.current?.click()}
            >
              <FolderArchive className="h-3.5 w-3.5" />
              导入全班 ZIP
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              disabled={uploading}
              onClick={() => folderInputRef.current?.click()}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              选择文件夹
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              disabled={uploading}
              onClick={() => singleFileInputRef.current?.click()}
            >
              <Layers className="h-3.5 w-3.5" />
              上传 1 份多页整卷
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="max-sm:min-h-[40px]"
              disabled={uploading}
              onClick={() => multiFileInputRef.current?.click()}
            >
              批量上传多份独立答卷
            </Button>
            {assignmentDetail && !uploading && (
              <Button
                size="sm"
                variant="ghost"
                className="max-sm:min-h-[40px]"
                onClick={() => setManualUploadExpanded(false)}
              >
                收起
              </Button>
            )}
          </div>
          {uploadStage && (
            <UploadProgressBanner
              stage={uploadStage}
              ariaLabel="答卷上传进度"
              slot="batch-detail-upload-progress"
              onCancel={() => uploadAbortRef.current?.abort()}
              className="w-full"
            />
          )}
          {uploading && uploadQueueRef.current && (
            <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2 text-xs text-[var(--ink-muted)]">
              <span>{uploadPaused ? '已暂停派发新组，已发送请求会先完成' : '其余失败组互不影响；可暂停派发新组'}</span>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                onClick={() => {
                  const queue = uploadQueueRef.current;
                  if (!queue) return;
                  if (queue.isPaused) {
                    queue.resume();
                    setUploadPaused(false);
                  } else {
                    queue.pause();
                    setUploadPaused(true);
                  }
                }}
              >
                {uploadPaused ? '继续队列' : '暂停队列'}
              </Button>
            </div>
          )}
          <input
            ref={singleFileInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) prepareFiles(e.target.files, 'single');
              e.target.value = '';
            }}
          />
          <input
            ref={multiFileInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) prepareFiles(e.target.files, 'per_file');
              e.target.value = '';
            }}
          />
          <input
            ref={zipFileInputRef}
            type="file"
            accept=".zip,application/zip"
            aria-label="选择全班 ZIP 压缩包"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void prepareZipFile(file).catch((error) => push((error as Error).message, 'error'));
            }}
          />
          <input
            ref={(node) => {
              folderInputRef.current = node;
              node?.setAttribute('webkitdirectory', '');
              node?.setAttribute('directory', '');
            }}
            type="file"
            multiple
            aria-label="选择全班答卷文件夹"
            className="hidden"
            onChange={(e) => {
              const files = e.target.files;
              if (files?.length) {
                void readClassAnswerSources(files)
                  .then((read) => {
                    acceptImportedSources(read);
                  })
                  .catch((error) => push((error as Error).message, 'error'));
              }
              e.target.value = '';
            }}
          />
        </div>
      ))}
    </>
  );
}
