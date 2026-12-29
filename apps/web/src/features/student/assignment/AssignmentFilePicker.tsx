import { AlertTriangle, Camera, FileText, ImagePlus } from 'lucide-react';
import { UPLOAD_LIMIT_HINT } from '@/lib/files';
import { StudentUploadThumbList } from '../studentUi';
import type { AssignmentUpload } from './useAssignmentUpload';

export function AssignmentFilePicker({ upload }: { upload: AssignmentUpload }) {
  const { isSubmitting } = upload;
  const {
    cameraInputRef, albumInputRef, pdfInputRef, appendFiles, draftFiles, scanStatus,
    moveDraftFile, setDraftFiles, removeDraftFile, scannedOriginals, setScannedOriginals,
    failedScans, setFailedScans, handleScanStatusChange, scanAbortRef,
  } = upload.draft;

  return (
    <>
      {/* 隐藏文件选择控件：拍照 + 相册多选 + PDF（拆分 accept 兼容安卓微信相册多选） */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        aria-label="拍照上传文件选择"
        className="hidden"
        onChange={(e) => {
          void appendFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*"
        multiple
        aria-label="相册选图文件选择"
        className="hidden"
        onChange={(e) => {
          void appendFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        aria-label="上传PDF文件选择"
        className="hidden"
        onChange={(e) => {
          void appendFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {draftFiles.length === 0 ? (
        /* #132 阶段 0（0 个文件）：突出「拍照添加答卷」，相册和 PDF 作为次级入口 */
        <div data-slot="submit-stage-zero" className="space-y-2.5">
          <button
            type="button"
            disabled={isSubmitting || scanStatus.scanning}
            onClick={() => cameraInputRef.current?.click()}
            className="flex min-h-[54px] w-full items-center justify-center gap-2.5 rounded-[4px] bg-[var(--action-primary)] px-4 py-3 text-[15px] font-semibold text-white transition-colors hover:bg-[var(--action-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)]/40 disabled:opacity-50 cursor-pointer"
          >
            <Camera className="h-5 w-5 shrink-0" />
            <span>拍照添加答卷</span>
          </button>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={isSubmitting || scanStatus.scanning}
              onClick={() => albumInputRef.current?.click()}
              className="flex min-h-[44px] items-center justify-center gap-2 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
            >
              <ImagePlus className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />
              <span>相册选图</span>
            </button>

            <button
              type="button"
              disabled={isSubmitting || scanStatus.scanning}
              onClick={() => pdfInputRef.current?.click()}
              className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
            >
              <FileText className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
              <span>上传 PDF</span>
            </button>
          </div>
        </div>
      ) : (
        /* 阶段 1 顶部紧凑补传次级入口（主按钮与「+ 继续拍照」常驻底部阶段栏） */
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isSubmitting || scanStatus.scanning}
            onClick={() => albumInputRef.current?.click()}
            className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
          >
            <ImagePlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            <span>相册选图</span>
          </button>
          <button
            type="button"
            disabled={isSubmitting || scanStatus.scanning}
            onClick={() => pdfInputRef.current?.click()}
            className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
          >
            <FileText className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
            <span>上传 PDF</span>
          </button>
        </div>
      )}

      <p className="text-[12px] leading-relaxed text-[var(--ink-muted)]">
        {UPLOAD_LIMIT_HINT}
      </p>

      <StudentUploadThumbList
        files={draftFiles}
        onMove={moveDraftFile}
        onReplaceFiles={setDraftFiles}
        onRemove={removeDraftFile}
        disabled={isSubmitting}
        scannedOriginals={scannedOriginals}
        onScannedOriginalsChange={setScannedOriginals}
        failedScans={failedScans}
        onFailedScansChange={setFailedScans}
        onScanStatusChange={handleScanStatusChange}
        scanAbortRef={scanAbortRef}
      />

      {!scanStatus.scanning && scanStatus.failedCount > 0 && (
        <div
          role="alert"
          data-slot="scan-failure-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            第 {scanStatus.failedPageNumbers.join('、')} 页扫描净底失败，请点击对应页「仅重试此页」，或确认后改用原图提交。
          </span>
        </div>
      )}
    </>
  );
}
