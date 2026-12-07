import { useRef } from 'react';
import { Paperclip, X } from 'lucide-react';
import type { Assignment } from '@hongbi/schema';
import { Button, Field, Input } from '@/components/ui/primitives';
import { validateFileGroup } from '@/lib/files';

export const UPLOAD_ACCEPT =
  'application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif';

export function FilePicker({
  files = [],
  onChange,
}: {
  files?: File[];
  onChange: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const validation = files.length ? validateFileGroup(files) : null;
  const clearAll = () => {
    onChange([]);
    if (inputRef.current) inputRef.current.value = '';
  };
  return (
    <Field label="附件" hint="支持 PDF、JPG、PNG、WebP 和 HEIC。每个文件最多 20 MB，合计最多 32 MB。">
      <Input
        ref={inputRef}
        type="file"
        multiple
        accept={UPLOAD_ACCEPT}
        className="h-auto py-2"
        onChange={(e) => {
          onChange(Array.from(e.target.files ?? []));
          e.currentTarget.value = '';
        }}
      />
      {files.length > 0 && (
        <div className="mt-2 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
            <span>已选 {files.length} 个文件</span>
            <Button type="button" size="sm" variant="ghost" onClick={clearAll}>
              清空已选
            </Button>
          </div>
          <ul className="flex flex-wrap gap-1.5">
            {files.map((file, idx) => (
              <li
                key={`${file.name}-${file.size}-${idx}`}
                className="inline-flex max-w-full items-center gap-1 rounded bg-[var(--bg-subtle)] px-2 py-1 text-xs"
              >
                <span className="truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={`移除附件 ${file.name}`}
                  className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)]"
                  onClick={() => onChange(files.filter((_, i) => i !== idx))}
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
          {validation && !validation.ok && (
            <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
              {validation.error}
            </p>
          )}
        </div>
      )}
    </Field>
  );
}

export function AttachmentLinks({ record, type }: {
  record: Pick<Assignment, 'id' | 'files'>;
  type: 'assignments' | 'turn-ins';
}) {
  if (!record.files.length) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-2">
      {record.files.map((file) => (
        <li key={file.key} className="min-w-0">
          <a className="inline-flex items-center gap-1.5 break-all text-xs text-[var(--brand)] hover:underline"
            href={`/api/v2/${type}/${encodeURIComponent(record.id)}/files/${encodeURIComponent(file.key.split('/').pop()!)}`}
            download={file.name}>
            <Paperclip size={14} className="shrink-0" />{file.name}
          </a>
        </li>
      ))}
    </ul>
  );
}
