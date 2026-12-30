import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Check, Copy, Link2, Plus, RefreshCw, UserPlus } from 'lucide-react';
import { formatDateTime } from '@/lib/format';
import { Button, buttonVariants } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { InternalRoster } from './InternalRoster';
import { OnboardButton } from '../OnboardDialog';
import type { useClassDirectory } from './useClassDirectory';
import type { useClassInvite } from './useClassInvite';
import type { useActivationImport } from './useActivationImport';

export function ClassHeader({ directory, invite, activation, showLogin, onLoginToggle }: {
  showLogin: boolean;
  onLoginToggle: (open: boolean) => void;
  directory: ReturnType<typeof useClassDirectory>;
  invite: ReturnType<typeof useClassInvite>;
  activation: ReturnType<typeof useActivationImport>;
}) {
  const navigate = useNavigate();
  const { knownCounts, classes, studentsQuery, activeClass, students } = directory;
  const {
    copiedCode, copiedLinkCode, setRefreshCodeOpen, setRefreshCodeError, copyCode,
    copyRegisterLink,
  } = invite;
  const { setImportDraft, setStudentsFieldError, setAddStudentsFormError } = activation;
  if (!activeClass) return null;
  return (
    <section className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4.5">
        <div className="min-w-0">
          <h2 className="font-display text-[22px] font-semibold tracking-tight text-[var(--ink-primary)]">
            {activeClass.name}
          </h2>
          <p className="mt-1 text-[12px] text-[var(--ink-muted)]">
            创建于 {formatDateTime(activeClass.createdAt)} · 共{' '}
            <span className="font-mono-data font-semibold tabular-nums text-[var(--ink-primary)]">
              {studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
                ? students.length
                : (knownCounts[activeClass.id] ?? '—')}
            </span>{' '}
            名学生
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={`/batches?classId=${encodeURIComponent(activeClass.id)}`}
            className={cn(
              buttonVariants({ variant: 'secondary', size: 'sm' }),
              'max-sm:min-h-[40px]',
            )}
          >
            查看本班作业与阅卷
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={() =>
              navigate(
                `/batches?create=assignment&classId=${encodeURIComponent(activeClass.id)}`,
              )
            }
          >
            <Plus className="h-3.5 w-3.5" />
            给本班布置作业
          </Button>
          <InternalRoster key={activeClass.id} classId={activeClass.id} name={activeClass.name} />
        </div>
      </div>
      <details open={showLogin} onToggle={e => onLoginToggle(e.currentTarget.open)} className="border-t border-[var(--border-default)]">
        <summary className="cursor-pointer px-5 py-3 text-sm text-[var(--ink-secondary)]">开放学生端登录（可选）</summary>
        <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-default)] px-5 py-3">
          <div className="mr-auto">
            <h3 className="text-sm font-semibold text-[var(--ink-primary)]">按班批量开户</h3>
            <p className="mt-1 text-xs text-[var(--ink-muted)]">导入或粘贴姓名、学号，默认逐人生成 8 位临时密码</p>
          </div>
          <OnboardButton key={activeClass.id} active={activeClass} classes={classes} />
          <Button
            size="sm"
            variant="ghost"
            className="max-sm:min-h-[40px]"
            onClick={() => {
              setStudentsFieldError(undefined);
              setAddStudentsFormError(undefined);
              setImportDraft({ classId: activeClass.id, text: '' });
            }}
          >
            <UserPlus className="h-3.5 w-3.5" />
            批量录入学生（激活码）
          </Button>
        </div>
        <div
          data-slot="class-code-share-bar"
          className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[12px] font-medium text-[var(--ink-muted)]">6 位班级码</span>
              <span className="font-mono-data text-[20px] font-bold tracking-[0.22em] text-[var(--brand)]">
                {activeClass.code}
              </span>
            </div>
            <p className="text-[13px] text-[var(--ink-secondary)]">
              发到班级群，新生注册或老生登录均可自助加入本班
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              className="max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
              onClick={() => void copyCode(activeClass.code)}
            >
              {copiedCode === activeClass.code ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                  已复制班级码
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  复制班级码
                </>
              )}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => void copyRegisterLink(activeClass.code)}
            >
              {copiedLinkCode === activeClass.code ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                  已复制邀请链接
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                  复制班级邀请链接
                </>
              )}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="max-sm:min-h-[40px] text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
              onClick={() => {
                setRefreshCodeError(null);
                setRefreshCodeOpen(true);
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新班级码
            </Button>
          </div>
        </div>
      </details>
    </section>
  );
}
