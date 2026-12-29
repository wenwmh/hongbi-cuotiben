import { Check, Copy, Link2 } from 'lucide-react';
import { formatDateTime } from '@/lib/format';
import { Badge, Button } from '@/components/ui/primitives';
import type { useActivationImport } from './useActivationImport';

export function ActivationReceipts({ activation }: {
  activation: ReturnType<typeof useActivationImport>;
}) {
  const { bulkImportResult, copiedActivationKey, copyActivationText } = activation;
  if (!bulkImportResult) return null;
  return (
    <div data-slot="bulk-import-result" className="space-y-4 text-xs">
      {bulkImportResult.activations.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--ink-primary)]">
              新建待激活（{bulkImportResult.activations.length} 人）
            </span>
            <span className="text-xs text-[var(--verdict-review)]">
              7 天内一次性有效 · 请发给对应学生设密激活，切勿走普通注册
            </span>
          </div>
          <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
            {bulkImportResult.activations.map((item) => {
              const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
              let fullUrl = item.activateUrlPath;
              try {
                fullUrl = new URL(item.activateUrlPath, origin).toString();
              } catch {
                fullUrl = `${origin}${item.activateUrlPath}`;
              }
              const codeKey = `code:${item.username}`;
              const linkKey = `link:${item.username}`;
              return (
                <div
                  key={item.username}
                  data-slot="student-activation-row"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-data font-semibold text-[var(--ink-primary)]">
                        {item.username}
                      </span>
                      <Badge tone="brand">激活码 {item.activationCode}</Badge>
                    </div>
                    <p className="text-xs text-[var(--ink-muted)]">
                      有效期至 {formatDateTime(item.expiresAt)}（一次性有效）
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void copyActivationText(
                          codeKey,
                          item.activationCode,
                          `已复制 ${item.username} 的激活码`,
                        )
                      }
                    >
                      {copiedActivationKey === codeKey ? (
                        <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      复制激活码
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void copyActivationText(
                          linkKey,
                          fullUrl,
                          `已复制 ${item.username} 的专属激活链接`,
                        )
                      }
                    >
                      {copiedActivationKey === linkKey ? (
                        <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                      ) : (
                        <Link2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                      )}
                      复制激活链接
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {bulkImportResult.addedExisting.length > 0 && (
        <div className="rounded-[6px] border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)]/60 p-3 space-y-1">
          <div className="font-semibold text-[var(--verdict-correct)]">
            已有账号直接入班（{bulkImportResult.addedExisting.length} 人）
          </div>
          <p className="font-mono-data text-[var(--ink-primary)] break-all">
            {bulkImportResult.addedExisting.join('、')}
          </p>
        </div>
      )}

      {bulkImportResult.alreadyInClass.length > 0 && (
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-1">
          <div className="font-semibold text-[var(--ink-secondary)]">
            已在班（{bulkImportResult.alreadyInClass.length} 人）
          </div>
          <p className="font-mono-data text-[var(--ink-muted)] break-all">
            {bulkImportResult.alreadyInClass.join('、')}
          </p>
        </div>
      )}

      {bulkImportResult.failed.length > 0 && (
        <div className="rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] p-3 space-y-1">
          <div className="font-semibold text-[var(--verdict-wrong)]">
            导入失败（{bulkImportResult.failed.length} 人）
          </div>
          <ul className="space-y-0.5 text-[var(--verdict-wrong)]">
            {bulkImportResult.failed.map((f, idx) => (
              <li key={`${f.username}-${idx}`} className="font-mono-data">
                {f.username}：{f.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {bulkImportResult.activations.length === 0 &&
        bulkImportResult.addedExisting.length === 0 &&
        bulkImportResult.alreadyInClass.length === 0 &&
        bulkImportResult.failed.length === 0 && (
          <p
            data-slot="bulk-import-empty-fallback"
            className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-center text-[var(--ink-secondary)]"
          >
            本次导入未产生可处理的变更记录。
          </p>
        )}
    </div>
  );
}
