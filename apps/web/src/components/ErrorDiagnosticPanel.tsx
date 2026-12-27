import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { classifyGradingError } from '@hongbi/schema';
import { Badge, Button } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback to execCommand below when Clipboard API rejects
    }
  }
  if (typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand?.('copy');
    document.body.removeChild(textarea);
    if (ok) return;
  }
  throw new Error('Clipboard unavailable');
}

export interface ErrorDiagnosticPanelProps {
  error: string | null | undefined;
  title?: string;
  submissionLabel?: string;
  variant?: 'inline' | 'card';
  defaultExpanded?: boolean;
  actions?: ReactNode;
}

export function ErrorDiagnosticPanel({
  error,
  title = '本卷批改未能完成',
  submissionLabel,
  variant = 'inline',
  defaultExpanded = variant === 'card',
  actions,
}: ErrorDiagnosticPanelProps) {
  const { push } = useToast();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  const diagnostic = useMemo(
    () => classifyGradingError(error, { submissionLabel }),
    [error, submissionLabel],
  );

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(diagnostic.copyText);
      setCopied(true);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        resetTimerRef.current = null;
      }, 2000);
      push('已复制脱敏诊断信息', 'success');
    } catch {
      push('复制失败，请展开详情后手动复制', 'error');
    }
  };

  if (variant === 'card') {
    const toneBorder =
      diagnostic.tone === 'review'
        ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/40'
        : 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/40';
    const toneHeading =
      diagnostic.tone === 'review' ? 'text-[var(--verdict-review)]' : 'text-[var(--verdict-wrong)]';

    return (
      <div className={`rounded-[6px] border p-5 space-y-3 ${toneBorder}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className={`flex items-center gap-2 text-sm font-semibold ${toneHeading}`}>
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{title}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={diagnostic.tone}>{diagnostic.label}</Badge>
            {diagnostic.statusCode !== undefined && (
              <Badge tone="neutral">HTTP {diagnostic.statusCode}</Badge>
            )}
          </div>
        </div>

        <div className="space-y-1 text-xs leading-relaxed text-[var(--ink-primary)]">
          <p>{diagnostic.hint}</p>
          <p className="text-[11px] text-[var(--ink-muted)]">失败阶段：{diagnostic.stage}</p>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-black/[0.045] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              {expanded ? '收起脱敏错误详情' : '展开完整脱敏详情'}
            </button>
            <Button size="sm" variant="secondary" onClick={() => void handleCopy()}>
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                  已复制诊断
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  复制脱敏诊断信息
                </>
              )}
            </Button>
          </div>

          {expanded && (
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5">
              <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">
                脱敏诊断详情（已自动剥离 API Key 与凭据）
              </p>
              <pre
                data-testid="diagnostic-error-detail"
                className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-mono-data text-[11px] leading-relaxed text-[var(--ink-primary)] select-text"
              >
                {diagnostic.detail}
              </pre>
            </div>
          )}
        </div>

        {actions && <div className="flex flex-wrap items-center gap-2 pt-0.5">{actions}</div>}
      </div>
    );
  }

  // Inline table row variant for BatchDetailPage
  return (
    <div className="mt-1.5 max-w-xl space-y-1.5" data-testid="inline-error-diagnostic">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={diagnostic.tone}>{diagnostic.label}</Badge>
        {diagnostic.statusCode !== undefined && (
          <Badge tone="neutral">HTTP {diagnostic.statusCode}</Badge>
        )}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-black/[0.05] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="h-3 w-3" />
          ) : (
            <ChevronRight className="h-3 w-3" />
          )}
          {expanded ? '收起详情' : '展开详情'}
        </button>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-black/[0.05] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[var(--verdict-correct)]" />
              已复制
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              复制诊断
            </>
          )}
        </button>
      </div>

      {!expanded ? (
        <p className="text-[11px] leading-snug text-[var(--ink-secondary)] break-words">
          {diagnostic.summary}
        </p>
      ) : (
        <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-2 space-y-1">
          <p className="text-[11px] text-[var(--ink-secondary)]">
            {diagnostic.hint}（阶段：{diagnostic.stage}）
          </p>
          <pre
            data-testid="diagnostic-error-detail"
            className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono-data text-[11px] leading-relaxed text-[var(--ink-primary)] select-text"
          >
            {diagnostic.detail}
          </pre>
        </div>
      )}
    </div>
  );
}
