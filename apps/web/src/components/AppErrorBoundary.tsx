import React, { useState, type ReactNode } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router-dom';
import { AlertTriangle, Check, Copy, Home, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/primitives';

export function formatErrorSummary(error: unknown, componentStack?: string | null): string {
  const lines: string[] = [];
  if (isRouteErrorResponse(error)) {
    lines.push(`路由错误：HTTP ${error.status} ${error.statusText || ''}`.trim());
    if (typeof error.data === 'string' && error.data.trim()) {
      lines.push(`详情：${error.data.trim()}`);
    } else if (error.data && typeof error.data === 'object' && 'message' in error.data) {
      const msg = (error.data as { message?: unknown }).message;
      if (typeof msg === 'string' && msg.trim()) lines.push(`详情：${msg.trim()}`);
    }
  } else if (error instanceof Error) {
    lines.push(`错误类型：${error.name || 'Error'}`);
    lines.push(`错误信息：${error.message || '未知错误'}`);
    if (error.stack) {
      const stackHead = error.stack
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 5)
        .join('\n');
      if (stackHead) lines.push(`调用栈：\n${stackHead}`);
    }
  } else if (typeof error === 'string' && error.trim()) {
    lines.push(`错误信息：${error.trim()}`);
  } else {
    lines.push('错误信息：发生未知页面异常');
  }

  if (componentStack?.trim()) {
    const compHead = componentStack
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join('\n');
    if (compHead) lines.push(`组件位置：\n${compHead}`);
  }

  if (typeof window !== 'undefined') {
    lines.push(`页面路径：${window.location.pathname}${window.location.search}`);
  }
  lines.push(`记录时间：${new Date().toISOString()}`);
  return lines.join('\n');
}

function getErrorHeadline(error: unknown): string {
  if (isRouteErrorResponse(error)) {
    return `HTTP ${error.status}${error.statusText ? ` · ${error.statusText}` : ''}`;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  return '页面渲染过程中出现未预期异常';
}

export function AppErrorFallback({
  error,
  componentStack,
  onReload,
  onGoHome,
}: {
  error: unknown;
  componentStack?: string | null;
  onReload?: () => void;
  onGoHome?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const summary = formatErrorSummary(error, componentStack);
  const headline = getErrorHeadline(error);

  const handleReload = () => {
    if (onReload) {
      onReload();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const handleGoHome = () => {
    if (onGoHome) {
      onGoHome();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.assign('/');
    }
  };

  const handleCopySummary = async () => {
    setCopyFailed(false);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(summary);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2500);
        return;
      }
      throw new Error('clipboard unavailable');
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = summary;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        textarea.remove();
        if (ok) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2500);
          return;
        }
      } catch {
        // ignore
      }
      setCopyFailed(true);
    }
  };

  return (
    <div
      role="alert"
      data-slot="app-error-fallback"
      className="flex min-h-dvh w-full items-center justify-center bg-[var(--bg-canvas)] px-4 py-10 text-[var(--ink-primary)]"
    >
      <div className="w-full max-w-lg rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-6 shadow-xs sm:p-7">
        <div className="flex items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[6px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <h1 className="font-display text-lg font-semibold tracking-tight text-[var(--ink-primary)]">
              页面遇到意外错误
            </h1>
            <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
              当前页面未能正常显示，你的已保存数据不会丢失。你可以重新加载页面、返回首页，或复制下方错误摘要反馈给管理员排查。
            </p>
          </div>
        </div>

        <div className="mt-4 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
          <p className="text-[11px] font-medium text-[var(--ink-muted)]">错误摘要</p>
          <p className="mt-1 break-words text-xs font-medium text-[var(--verdict-wrong)]">
            {headline}
          </p>
          <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 font-mono-data text-[11px] leading-relaxed text-[var(--ink-secondary)]">
            {summary}
          </pre>
          {copyFailed && (
            <p className="mt-1.5 text-[11px] text-[var(--verdict-review)]">
              当前环境未开放剪贴板权限，请手动选中上方摘要文本复制。
            </p>
          )}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button type="button" variant="brand" size="md" onClick={handleReload} className="rounded-[4px]">
            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
            重新加载
          </Button>
          <Button type="button" variant="secondary" size="md" onClick={handleGoHome} className="rounded-[4px]">
            <Home className="h-3.5 w-3.5" aria-hidden="true" />
            返回首页
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={() => void handleCopySummary()}
            className="rounded-[4px]"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" aria-hidden="true" />
                已复制错误摘要
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                复制错误摘要
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface AppErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
  onGoHome?: () => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  error: unknown;
  componentStack: string | null;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      componentStack: null,
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<AppErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? null });
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[AppErrorBoundary]', error, info.componentStack);
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <AppErrorFallback
          error={this.state.error}
          componentStack={this.state.componentStack}
          onReload={this.props.onReload}
          onGoHome={this.props.onGoHome}
        />
      );
    }
    return this.props.children;
  }
}

export function RouteErrorFallback() {
  const error = useRouteError();
  return <AppErrorFallback error={error} />;
}
