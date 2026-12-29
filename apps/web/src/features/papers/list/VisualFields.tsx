import { useRef, useState } from 'react';
import { Upload, X } from 'lucide-react';
import { UPLOAD_LIMIT_HINT } from '@/lib/files';
import { FileThumbStrip } from '@/components/FileThumbStrip';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import type { PaperForm } from './usePaperForm';
import type { VisualUpload } from './useVisualUpload';

export function VisualFields({ form, upload }: { form: PaperForm; upload: VisualUpload }) {
  const {
    handleIncomingVisualFiles, createOpen, sourceFiles, waitingForOrder, setSourceFiles, setOrderFailed,
    createSourceError, handleIncomingAnswerFiles, answerFiles, setAnswerFiles,
  } = form;
  const { isCreatePending, submitOrdered } = upload;
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const answerInputRef = useRef<HTMLInputElement>(null);
  const [sourceDragOver, setSourceDragOver] = useState(false);
  return (
    <>
      {/* 空白试卷文件（支持真正拖放 + Ctrl/⌘+V 贴图 + 拖入 .docx 自动切 Word 直导） */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setSourceDragOver(true);
        }}
        onDragLeave={() => setSourceDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setSourceDragOver(false);
          const list = Array.from(e.dataTransfer.files ?? []);
          handleIncomingVisualFiles(list);
        }}
        className={cn(
          'rounded-[6px] border border-dashed p-3.5 space-y-2 transition-colors',
          sourceDragOver
            ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
            : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-[var(--ink-primary)]">
              原试卷 PDF / 图片 *（支持拖放、Ctrl/⌘+V 贴图，或直接拖入 .docx）
            </span>
            <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">
              {UPLOAD_LIMIT_HINT}
            </span>
          </div>
          <Button
            id="paper-source-picker"
            className="shrink-0 max-sm:min-h-[40px]"
            disabled={isCreatePending}
            size="sm"
            variant="secondary"
            onClick={() => sourceInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            选择原卷
          </Button>
          <input
            ref={sourceInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.docx"
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              handleIncomingVisualFiles(list);
              e.target.value = '';
            }}
          />
        </div>
        {createOpen && sourceFiles.length > 0 && (
          <FileThumbStrip
            files={sourceFiles}
            disabled={isCreatePending}
            onSubmitReady={waitingForOrder ? submitOrdered : undefined}
            onMove={(idx, delta) => {
              const target = idx + delta;
              if (target < 0 || target >= sourceFiles.length) return;
              setSourceFiles((prev) => {
                const next = [...prev];
                [next[idx], next[target]] = [next[target], next[idx]];
                return next;
              });
            }}
            onSortFailedChange={setOrderFailed}
            onUpdateFiles={setSourceFiles}
            onRemove={(idx) => setSourceFiles((prev) => prev.filter((_, i) => i !== idx))}
          />
        )}
        {createSourceError && (
          <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
            {createSourceError}
          </p>
        )}
      </div>

      {/* 可选参考答案文件 */}
      <div className="rounded-[6px] border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--ink-secondary)]">配套参考答案 / 解析文件（可选，与原卷合计 ≤ 64 MB）</span>
          <Button size="sm" variant="ghost" className="shrink-0 max-sm:min-h-[40px]" disabled={isCreatePending} onClick={() => answerInputRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" />
            选择答案
          </Button>
          <input
            ref={answerInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              handleIncomingAnswerFiles(list);
              e.target.value = '';
            }}
          />
        </div>
        {answerFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {answerFiles.map((f, idx) => (
              <span
                key={`${f.name}_${idx}`}
                className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs"
              >
                {f.name}
                <button
                  type="button"
                  disabled={isCreatePending}
                  aria-label={`移除参考答案文件 ${f.name}`}
                  onClick={() => setAnswerFiles((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] rounded-[2px] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
