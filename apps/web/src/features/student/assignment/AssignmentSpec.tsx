import { ExternalLink, FileText } from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { studentApi } from '@/lib/studentApi';
import { SafeImage } from '@/components/SafeImage';
import { formatFileSize, type LightboxImageItem } from '../studentUi';

export type OpenLightbox = (items: LightboxImageItem[], startIndex?: number) => void;

export function AssignmentSpec({ detail, openLightbox }: {
  detail: StudentAssignmentDetailView;
  openLightbox: OpenLightbox;
}) {
  const attachmentImageItems: LightboxImageItem[] = detail.attachments
    .filter((att) => att.mime.startsWith('image/'))
    .map((att) => ({
      url: studentApi.assignmentAttachmentUrl(detail.id, att.index),
      title: att.name,
    }));

  return (
    <div className="space-y-3.5">
      {detail.description && (
        <div>
          <p className="text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
            作业要求
          </p>
          <p className="mt-1 whitespace-pre-wrap text-[15px] leading-relaxed text-[var(--ink-primary)]">
            {detail.description}
          </p>
        </div>
      )}

      {detail.attachments.length > 0 && (
        <div>
          <p className="mb-2 text-[12px] font-medium tracking-[0.12em] text-[var(--ink-muted)]">
            老师附件（{detail.attachments.length}）
          </p>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {detail.attachments.map((att) => {
              const url = studentApi.assignmentAttachmentUrl(detail.id, att.index);
              const isImage = att.mime.startsWith('image/');
              if (isImage) {
                const imgIdx = attachmentImageItems.findIndex((x) => x.url === url);
                return (
                  <button
                    key={att.index}
                    type="button"
                    aria-label={`放大查看附件：${att.name}`}
                    onClick={() => openLightbox(attachmentImageItems, Math.max(0, imgIdx))}
                    className="group block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--border-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
                  >
                    <div className="aspect-[4/3] w-full overflow-hidden bg-[var(--bg-subtle)] p-1">
                      <SafeImage
                        src={url}
                        alt={att.name}
                        compact
                        fallbackLabel="附件加载失败"
                        fallbackClassName="h-full w-full rounded-none border-0"
                        className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                    </div>
                    <div className="border-t border-[var(--border-default)] px-2.5 py-1.5">
                      <p className="truncate text-[12px] font-medium text-[var(--ink-primary)]">
                        {att.name}
                      </p>
                      <p className="font-mono-data tabular-nums text-[12px] text-[var(--ink-muted)]">
                        {formatFileSize(att.bytes)} · 点击放大
                      </p>
                    </div>
                  </button>
                );
              }
              return (
                <a
                  key={att.index}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-h-[48px] items-center gap-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
                >
                  <FileText className="h-5 w-5 shrink-0 text-[var(--ink-primary)]" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                      {att.name}
                    </p>
                    <p className="font-mono-data tabular-nums text-[12px] text-[var(--ink-muted)]">
                      {formatFileSize(att.bytes)}
                    </p>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                </a>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
