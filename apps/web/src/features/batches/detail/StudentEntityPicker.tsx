import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as Popover from '@radix-ui/react-popover';
import { Sparkles, UserPlus } from 'lucide-react';
import type { Submission, User } from '@hongbi/schema';
import { claimSubmission, isInternalUsername } from '@/lib/internalGradingApi';
import { Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { useToast } from '@/app/providers';

function normalizeName(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function isNonMachineSubmissionLabel(label: string | null | undefined): boolean {
  const trimmed = (label ?? '').trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (/^(?:s|p|img|dsc|scan|page|photo|doc|file)[-_]?\d+$/i.test(trimmed)) return false;
  if (/^\d{1,6}$/.test(trimmed)) return false;
  if (/^\d{8}[-_]\d+/.test(trimmed)) return false;
  return /[\u4e00-\u9fa5]/.test(trimmed) || /^[a-z]+(?:\s+[a-z]+)+$/i.test(trimmed);
}

export interface StudentEntityPickerProps {
  sub: Pick<Submission, 'id' | 'batchId' | 'studentId' | 'label' | 'detectedStudentName'>;
  students?: User[];
  classId: string;
  compact?: boolean;
  allowInlineCreate?: boolean;
}

export function StudentEntityPicker({
  sub,
  students,
  classId,
  compact = false,
  allowInlineCreate = true,
}: StudentEntityPickerProps) {
  const client = useQueryClient();
  const { push } = useToast();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const trimmedQuery = query.trim();
  const detectedName = sub.detectedStudentName?.trim() || '';
  const current = students?.find((student) => student.id === sub.studentId);
  const roster = students ?? [];
  const lowerQuery = trimmedQuery.toLowerCase();
  const matches = roster.filter((student) =>
    [student.displayName, student.username].some((name) => name?.toLowerCase().includes(lowerQuery)),
  );
  const hasExactMatch = Boolean(
    trimmedQuery &&
      roster.some(
        (s) =>
          normalizeName(s.displayName) === lowerQuery ||
          normalizeName(s.username) === lowerQuery,
      ),
  );
  const detectedMatch = detectedName
    ? roster.find(
        (s) =>
          normalizeName(s.displayName) === normalizeName(detectedName) ||
          normalizeName(s.username) === normalizeName(detectedName),
      )
    : undefined;

  const invalidate = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['batch', sub.batchId], exact: true }),
      client.invalidateQueries({ queryKey: ['batch', sub.batchId, 'stats'] }),
      client.invalidateQueries({ queryKey: ['batch', sub.batchId, 'report'] }),
      client.invalidateQueries({ queryKey: ['submission', sub.id] }),
      client.invalidateQueries({ queryKey: ['class', classId, 'students'] }),
      client.invalidateQueries({ queryKey: ['class-student-mistakes', classId] }),
      client.invalidateQueries({ queryKey: ['classes'] }),
    ]);
  };

  const claim = useMutation({
    mutationFn: (payload: { studentId?: string | null; createStudentName?: string }) =>
      claimSubmission(sub.id, payload),
    onSuccess: async (_updated, payload) => {
      setOpen(false);
      setQuery('');
      await invalidate();
      if (payload.createStudentName) {
        push(`已新建本班学生「${payload.createStudentName}」并绑定此卷`, 'success');
      }
    },
    onError: (error) => push(error.message, 'error'),
  });

  const action = sub.studentId ? '改绑' : '认领';
  const boundName = current?.displayName || current?.username || '已关联';
  const triggerText = sub.studentId
    ? boundName === sub.label
      ? '已绑本班'
      : `已绑：${boundName}`
    : detectedName
      ? `识别：${detectedName}`
      : '未绑定学生';

  const canCreateFromQuery = allowInlineCreate && Boolean(trimmedQuery) && !hasExactMatch;
  const canCreateFromDetected =
    allowInlineCreate && !sub.studentId && Boolean(detectedName) && !detectedMatch && !trimmedQuery;

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery('');
      }}
    >
      <Popover.Trigger
        disabled={!students || claim.isPending}
        aria-label={`${sub.label} · ${action}学生`}
        className={cn(
          compact
            ? 'inline-flex max-w-[168px] shrink-0 cursor-pointer items-center gap-1 truncate rounded-[4px] border px-2 py-0.5 text-[12px] transition-colors disabled:opacity-50'
            : 'hb-link mt-0.5 inline-flex items-center gap-1 text-xs',
          compact && sub.studentId && 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:border-[var(--brand)]',
          compact && !sub.studentId && 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)] hover:border-[var(--brand)]',
          !compact && !sub.studentId && detectedName && 'font-medium text-[var(--brand)]',
        )}
      >
        {!sub.studentId && detectedName && <Sparkles className="h-3 w-3 shrink-0" />}
        <span className="truncate">{triggerText} · {action} ▾</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          aria-label={`${action}学生`}
          className="z-50 w-72 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 text-sm shadow-lg"
        >
          {!sub.studentId && detectedName && (
            <div className="mb-2 space-y-1.5 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 p-2 text-xs">
              <p className="flex items-center gap-1 font-medium text-[var(--brand-ink)]">
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                卷头识别：{detectedName}
              </p>
              {detectedMatch ? (
                <Button
                  size="sm"
                  variant="primary"
                  className="w-full"
                  disabled={claim.isPending}
                  onClick={() => claim.mutate({ studentId: detectedMatch.id })}
                >
                  一键匹配「{detectedMatch.displayName || detectedMatch.username}」
                </Button>
              ) : (
                allowInlineCreate && (
                  <Button
                    size="sm"
                    variant="brand"
                    className="w-full"
                    disabled={claim.isPending}
                    onClick={() => claim.mutate({ createStudentName: detectedName })}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    + 新建本班学生「{detectedName}」并归属
                  </Button>
                )
              )}
            </div>
          )}

          <Input
            aria-label="搜索本班学生"
            placeholder="输入姓名或学号（不存在可直接新建）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8 text-xs"
          />

          {canCreateFromQuery && (
            <Button
              size="sm"
              variant="brand"
              className="mt-2 w-full justify-start text-xs"
              disabled={claim.isPending}
              onClick={() => claim.mutate({ createStudentName: trimmedQuery })}
            >
              <UserPlus className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">+ 新建本班学生「{trimmedQuery}」并绑定此卷</span>
            </Button>
          )}

          <div className="mt-1.5 max-h-52 overflow-y-auto">
            {matches.map((student) => (
              <button
                key={student.id}
                type="button"
                disabled={claim.isPending || student.id === sub.studentId}
                className="block w-full cursor-pointer rounded-[4px] px-2 py-2 text-left text-xs hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                onClick={() => claim.mutate({ studentId: student.id })}
              >
                {student.displayName || student.username}
                {student.displayName && !isInternalUsername(student.username) && (
                  <small className="text-[var(--ink-muted)]"> · {student.username}</small>
                )}
              </button>
            ))}
            {!matches.length && !canCreateFromQuery && !canCreateFromDetected && (
              <p className="p-2 text-xs text-[var(--ink-muted)]">
                {roster.length
                  ? '未找到匹配学生，输入姓名即可就地新建'
                  : '当前班级暂无名单，在上方输入姓名即可新建并绑定'}
              </p>
            )}
          </div>

          {sub.studentId && (
            <button
              type="button"
              className="hb-link mt-1 p-2 text-xs"
              disabled={claim.isPending}
              onClick={() => claim.mutate({ studentId: null })}
            >
              解除绑定
            </button>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
