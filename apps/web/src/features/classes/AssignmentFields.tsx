import { Paperclip } from 'lucide-react';
import type { Assignment } from '@hongbi/schema';
import { Field, Input } from '@/components/ui/primitives';

export function FilePicker({ onChange }: { onChange: (files: File[]) => void }) {
  return (
    <Field label="附件" hint="支持 PDF、JPG、PNG、WebP 和 HEIC。每个文件最多 20 MB，合计最多 32 MB。">
      <Input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
        className="h-auto py-2" onChange={(e) => onChange(Array.from(e.target.files ?? []))} />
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
