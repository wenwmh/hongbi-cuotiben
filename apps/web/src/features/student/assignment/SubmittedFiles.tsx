import { FileText } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { cn } from '@/components/ui/primitives';
import { SafeImage } from '@/components/SafeImage';
import { type LightboxImageItem } from '../studentUi';
import type { OpenLightbox } from './AssignmentSpec';

export function SubmittedFiles({ detail, openLightbox, label, className }: {
  detail: StudentAssignmentDetailView;
  openLightbox: OpenLightbox;
  label: string;
  className?: string;
}) {
  if (!detail.submission) return null;
  const submittedImageItems: LightboxImageItem[] = (detail.submission?.files ?? [])
    .filter((f) => f.mime.startsWith('image/'))
    .map((f) => ({
      url: studentApi.myAssignmentFileUrl(detail.id, f.index),
      title: f.name,
    }));

  return (
    <div className={cn('grid grid-cols-2 gap-2.5 sm:grid-cols-3', className)}>
      {detail.submission.files.map((f) => {
        const url = studentApi.myAssignmentFileUrl(detail.id, f.index);
        const isImage = f.mime.startsWith('image/');
        if (isImage) {
          const imgIdx = submittedImageItems.findIndex((x) => x.url === url);
          return (
            <button
              key={f.index}
              type="button"
              aria-label={`${label}：${f.name}`}
              onClick={() => openLightbox(submittedImageItems, Math.max(0, imgIdx))}
              className="group block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--border-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
            >
              <div className="aspect-[4/3] w-full bg-[var(--bg-subtle)] p-1">
                <SafeImage
                  src={url}
                  alt={f.name}
                  compact
                  fallbackLabel="原卷加载失败"
                  fallbackClassName="h-full w-full rounded-none border-0"
                  className="h-full w-full object-contain"
                />
              </div>
              <span className="block w-full truncate border-t border-[var(--border-default)] px-2.5 py-1.5 text-[12px] text-[var(--ink-secondary)]">
                {f.name}
              </span>
            </button>
          );
        }
        return (
          <a
            key={f.index}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-[44px] items-center gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--ink-primary)] hover:border-[var(--border-active)]"
          >
            <FileText className="h-4 w-4 shrink-0 text-[var(--ink-primary)]" />
            <span className="truncate">{f.name}</span>
          </a>
        );
      })}
    </div>
  );
}
