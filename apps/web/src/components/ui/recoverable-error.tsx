import * as React from 'react';
import { AlertCircle, RotateCcw } from 'lucide-react';
import { Button, cn } from './primitives';

export interface RecoverableErrorAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface RecoverableErrorCardProps {
  /** 清晰自然的错误标题（面向学生/教师，零工程术语） */
  title: string;
  /** 可选说明文案：告诉用户当前内容是否保留以及下一步怎么做 */
  description?: React.ReactNode;
  /** 可选补充原因（以冷瓷次级底轻柔展示，不喧宾夺主） */
  detail?: string | null;
  /** 主恢复动作回调；传入后渲染 >=44px 触控热区的重试按钮 */
  onRetry?: () => void;
  /** 主恢复按钮文案，默认「重试」 */
  retryLabel?: string;
  /** 重试中的加载态 */
  retrying?: boolean;
  /** 可选次级操作（可传结构化动作对象或自定义节点） */
  secondaryAction?: RecoverableErrorAction | React.ReactNode;
  /** 紧凑模式（用于表单内或窄卡片中） */
  compact?: boolean;
  className?: string;
}

function isActionDescriptor(
  value: RecoverableErrorAction | React.ReactNode,
): value is RecoverableErrorAction {
  return (
    typeof value === 'object' &&
    value !== null &&
    !React.isValidElement(value) &&
    'label' in value &&
    'onClick' in value &&
    typeof (value as RecoverableErrorAction).label === 'string' &&
    typeof (value as RecoverableErrorAction).onClick === 'function'
  );
}

/**
 * 共享失败可恢复反馈卡（冷瓷红笔校样规范）：
 * 纯白纸面 + 2px 克制朱砂左强调线 + <=6px 微圆角 + >=44px 触控热区。
 * 适用于交卷上传中断、页面加载失败、班级码校验异常等可原地恢复场景。
 */
export function RecoverableErrorCard({
  title,
  description,
  detail,
  onRetry,
  retryLabel = '重试',
  retrying = false,
  secondaryAction,
  compact = false,
  className,
}: RecoverableErrorCardProps) {
  const hasActions = Boolean(onRetry) || secondaryAction !== undefined && secondaryAction !== null;

  return (
    <div
      role="alert"
      data-slot="recoverable-error-card"
      className={cn(
        'rounded-[6px] border border-[var(--border-default)] border-l-2 border-l-[var(--verdict-wrong)] bg-[var(--bg-surface)] text-[var(--ink-primary)]',
        compact ? 'px-3.5 py-3' : 'px-4 py-4 sm:px-5',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--verdict-wrong)]"
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className={cn('font-semibold leading-snug text-[var(--ink-primary)]', compact ? 'text-[13px]' : 'text-[14px]')}>
            {title}
          </p>
          {description && (
            <div className={cn('leading-relaxed text-[var(--ink-secondary)]', compact ? 'text-xs' : 'text-[13px]')}>
              {description}
            </div>
          )}
          {detail && (
            <p className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--ink-muted)]">
              {detail}
            </p>
          )}
          {hasActions && (
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              {onRetry && (
                <Button
                  type="button"
                  variant="brand"
                  size="md"
                  loading={retrying}
                  onClick={onRetry}
                  className="min-h-[44px] rounded-[4px] px-4 text-[13px]"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  {retryLabel}
                </Button>
              )}
              {secondaryAction !== undefined &&
                secondaryAction !== null &&
                (isActionDescriptor(secondaryAction) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    disabled={secondaryAction.disabled}
                    onClick={secondaryAction.onClick}
                    className="min-h-[44px] rounded-[4px] px-4 text-[13px]"
                  >
                    {secondaryAction.label}
                  </Button>
                ) : (
                  secondaryAction
                ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
