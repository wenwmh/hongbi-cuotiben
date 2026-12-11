import { useBrand } from '@/lib/brand';
import { cn } from '@/components/ui/utils';

export type BrandLockupSize = 'sm' | 'md' | 'lg';

export interface BrandLockupProps {
  /** 端侧角色标识（如「管理员端」「学生空间」）；有值时展示带普鲁士深群青圆点的角色微章 */
  roleLabel?: string;
  /** 无 roleLabel 时是否显示品牌口号 */
  showSlogan?: boolean;
  /** 尺寸规格 */
  size?: BrandLockupSize;
  /** 折叠态：仅展示普鲁士深群青方章 */
  collapsed?: boolean;
  /** 窄屏自动收起文字、仅保留单个方章节点（避免响应式双节点重复渲染方章文本） */
  compactBelow?: 'sm' | 'md';
  className?: string;
}

const SIZE_STYLES: Record<
  BrandLockupSize,
  {
    gap: string;
    mark: string;
    name: string;
    slogan: string;
    role: string;
    dot: string;
  }
> = {
  sm: {
    gap: 'gap-2.5',
    mark: 'h-7 w-7 rounded-[3px] text-[13px]',
    name: 'text-sm font-semibold leading-tight',
    slogan: 'mt-0.5 text-[11px] leading-snug',
    role: 'mt-0.5 px-1.5 py-0.5 text-[10px]',
    dot: 'h-1.5 w-1.5',
  },
  md: {
    gap: 'gap-3',
    mark: 'h-8 w-8 rounded-[3px] text-sm',
    name: 'text-[16px] font-bold leading-tight',
    slogan: 'mt-0.5 text-xs leading-snug',
    role: 'mt-1 px-2 py-0.5 text-[11px]',
    dot: 'h-1.5 w-1.5',
  },
  lg: {
    gap: 'gap-3',
    mark: 'h-9 w-9 rounded-[3px] text-base',
    name: 'text-xl font-bold leading-tight',
    slogan: 'mt-0.5 text-xs leading-snug',
    role: 'mt-1 px-2 py-0.5 text-[11px]',
    dot: 'h-1.5 w-1.5',
  },
};

/**
 * 全站共享品牌锁（登录页 / 管理员端 / 教师端 / 学生端统一复用）。
 * 动态读取运行期品牌配置，以普鲁士深群青方章作为唯一品牌识别锚点，与批改朱砂彻底解耦。
 */
export function BrandLockup({
  roleLabel,
  showSlogan = false,
  size = 'md',
  collapsed = false,
  compactBelow,
  className,
}: BrandLockupProps) {
  const brand = useBrand();
  const styles = SIZE_STYLES[size];
  const fullLabel = roleLabel ? `${brand.name} · ${roleLabel}` : brand.name;

  if (collapsed) {
    return (
      <div
        className={cn('inline-flex items-center justify-center', className)}
        title={fullLabel}
        aria-label={fullLabel}
      >
        <span
          aria-hidden="true"
          className={cn(
            'flex shrink-0 items-center justify-center bg-[var(--brand)] font-display font-bold text-white shadow-xs select-none',
            styles.mark,
          )}
        >
          {brand.mark}
        </span>
      </div>
    );
  }

  return (
    <div
      className={cn('flex min-w-0 items-center', styles.gap, className)}
      title={compactBelow ? fullLabel : undefined}
    >
      <span
        aria-hidden="true"
        className={cn(
          'flex shrink-0 items-center justify-center bg-[var(--brand)] font-display font-bold text-white shadow-xs select-none',
          styles.mark,
        )}
      >
        {brand.mark}
      </span>
      <div
        className={cn(
          'min-w-0',
          compactBelow === 'sm' && 'hidden sm:block',
          compactBelow === 'md' && 'hidden md:block',
        )}
      >
        <p className={cn('truncate font-display tracking-tight text-[var(--ink-primary)]', styles.name)}>
          {brand.name}
        </p>
        {roleLabel ? (
          <span
            className={cn(
              'inline-flex max-w-full items-center gap-1.5 rounded-[3px] border border-[var(--brand-border)] bg-[var(--brand-tint)] font-medium leading-none text-[var(--brand-ink)]',
              styles.role,
            )}
          >
            <span className={cn('shrink-0 rounded-full bg-[var(--brand)]', styles.dot)} aria-hidden="true" />
            <span className="truncate">{roleLabel}</span>
          </span>
        ) : showSlogan ? (
          <p className={cn('truncate text-[var(--ink-secondary)]', styles.slogan)}>{brand.slogan}</p>
        ) : null}
      </div>
    </div>
  );
}
