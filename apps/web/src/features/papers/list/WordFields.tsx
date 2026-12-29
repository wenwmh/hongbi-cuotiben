import { useRef, useState } from 'react';
import { FileText, Upload, X } from 'lucide-react';
import { isDocxFile } from '@/lib/files';
import { Button } from '@/components/ui/primitives';
import { Switch } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import type { PaperForm } from './usePaperForm';

export function WordFields({ form, isCreatePending }: { form: PaperForm; isCreatePending: boolean }) {
  const {
    handlePickDocxFile, docxFile, setDocxFile, createSourceError, setCreateFormError,
    answerDocxFile, setAnswerDocxFile, docxUseAi, setDocxUseAi,
  } = form;
  const docxInputRef = useRef<HTMLInputElement>(null);
  const answerDocxInputRef = useRef<HTMLInputElement>(null);
  const [docxDragOver, setDocxDragOver] = useState(false);
  return (
    <>
      {/* Word 试卷文件选择与拖放区 */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDocxDragOver(true);
        }}
        onDragLeave={() => setDocxDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDocxDragOver(false);
          const dropped = Array.from(e.dataTransfer.files ?? [])[0];
          handlePickDocxFile(dropped);
        }}
        className={cn(
          'rounded-[6px] border border-dashed p-3.5 space-y-2.5 transition-colors',
          docxDragOver
            ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
            : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--ink-primary)]">
            Word 试卷文件 (.docx) *（支持拖放，单文件 ≤ 15 MB）
          </span>
          <Button
            id="paper-docx-picker"
            size="sm"
            variant="secondary"
            disabled={isCreatePending}
            onClick={() => docxInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            选择 Word 试卷
          </Button>
          <input
            ref={docxInputRef}
            type="file"
            accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            className="hidden"
            onChange={(e) => {
              handlePickDocxFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        {docxFile ? (
          <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="h-4 w-4 shrink-0 text-[var(--brand)]" />
              <span className="truncate font-medium text-[var(--ink-primary)]">{docxFile.name}</span>
              <span className="shrink-0 font-mono-data text-xs text-[var(--ink-muted)]">
                {(docxFile.size / 1024).toFixed(1)} KB
              </span>
            </div>
            <button
              type="button"
              aria-label="移除 Word 试卷"
              disabled={isCreatePending}
              onClick={() => setDocxFile(null)}
              className="rounded-[3px] p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <p className="text-xs text-[var(--ink-muted)]">
            导入时会保留公式和配图。
          </p>
        )}
        {createSourceError && (
          <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
            {createSourceError}
          </p>
        )}
      </div>

      {/* 可选配套答案 Word */}
      <div className="rounded-[6px] border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--ink-secondary)]">配套参考答案 / 解析 Word (.docx)（可选）</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={isCreatePending}
            onClick={() => answerDocxInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            选择答案 Word
          </Button>
          <input
            ref={answerDocxInputRef}
            type="file"
            accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                if (!isDocxFile(f)) {
                  setCreateFormError('参考答案文件同样需为 .docx 格式');
                } else if (f.size === 0 || f.size > 15_000_000) {
                  setCreateFormError('参考答案 Word 文件为空或超过 15 MB 限制');
                } else {
                  setAnswerDocxFile(f);
                  setCreateFormError(undefined);
                }
              }
              e.target.value = '';
            }}
          />
        </div>
        {answerDocxFile && (
          <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs">
            <span className="truncate text-[var(--ink-primary)]">{answerDocxFile.name}</span>
            <button
              type="button"
              aria-label="移除参考答案 Word"
              disabled={isCreatePending}
              onClick={() => setAnswerDocxFile(null)}
              className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* AI 智能结构化 / 本地快速拆题开关 */}
      <div className="flex items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--ink-primary)]">
            使用智能结构化拆题（自动识别层级题号、知识点与采分点）
          </p>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            {docxUseAi
              ? '自动整理小问、知识点与采分点。智能服务不可用时按题号拆分。'
              : '按题号快速拆分试题。'}
          </p>
        </div>
        <Switch
          aria-label="使用智能结构化拆题"
          checked={docxUseAi}
          disabled={isCreatePending}
          onCheckedChange={setDocxUseAi}
        />
      </div>
    </>
  );
}
