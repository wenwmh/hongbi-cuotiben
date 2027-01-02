import { Link } from 'react-router-dom';
import { AlertCircle, Users } from 'lucide-react';
import { Select } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { ClassRedoZipButton } from './WorksheetExportMenu';
import type { RedoScope } from './redoWord';

export interface RosterStudent {
  id: string;
  username: string;
  displayName?: string | null;
}

export interface PendingBatchInfo {
  id: string;
  title: string;
  needsReview: number;
}

export function HistoryRoster({
  classes,
  currentClass,
  explicitClassId,
  onSelectClass,
  students,
  currentStudentId,
  activeMistakeCount,
  pendingBatches,
  onSelectStudent,
  scope,
  exportDisabled,
}: {
  classes: ReadonlyArray<{ id: string; name: string }>;
  currentClass?: { id: string; name: string };
  explicitClassId: boolean;
  onSelectClass: (classId: string) => void;
  students: ReadonlyArray<RosterStudent>;
  currentStudentId?: string;
  activeMistakeCount?: number;
  pendingBatches: ReadonlyArray<PendingBatchInfo>;
  onSelectStudent: (studentId: string) => void;
  scope: RedoScope;
  exportDisabled: boolean;
}) {
  const totalPending = pendingBatches.reduce((sum, b) => sum + b.needsReview, 0);

  return (
    <aside
      aria-label="班级学生名册"
      className="flex min-w-0 flex-col gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 lg:sticky lg:top-3 lg:max-h-[calc(100dvh-132px)]"
    >
      <div className="space-y-2 border-b border-[var(--border-default)] pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-[var(--ink-primary)]">
            <Users className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
            <span className="truncate">
              {explicitClassId && currentClass ? currentClass.name : '班级名册'}
            </span>
          </div>
          <span className="shrink-0 font-mono-data text-[12px] text-[var(--ink-muted)]">
            {students.length} 人
          </span>
        </div>

        {!explicitClassId && classes.length > 0 && (
          <Select
            key={currentClass ? 'roster-classes' : 'roster-empty-classes'}
            aria-label="班级"
            size="sm"
            value={currentClass?.id ?? ''}
            options={classes.map((c) => ({ label: c.name, value: c.id }))}
            onValueChange={onSelectClass}
          />
        )}

        {totalPending > 0 && (
          <Link
            to={`/batches/${encodeURIComponent(pendingBatches[0].id)}/review`}
            className="flex items-start gap-1.5 rounded-[4px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-bg)] px-2.5 py-1.5 text-[12px] leading-snug text-[var(--verdict-review)] hover:border-[var(--verdict-review)]"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>本班 {totalPending} 份待复核，去确认 →</span>
          </Link>
        )}
      </div>

      {/* 窄屏紧凑学生下拉 */}
      <div className="lg:hidden">
        <Select
          key={currentStudentId ? `mobile-students-${currentClass?.id}` : 'mobile-empty-students'}
          aria-label="学生"
          size="sm"
          value={currentStudentId ?? ''}
          placeholder="选择学生"
          options={students.map((s) => ({
            label: s.displayName || s.username,
            value: s.id,
          }))}
          onValueChange={onSelectStudent}
        />
      </div>

      {/* 桌面端完整学生名册 */}
      <ul
        aria-label="学生列表"
        className="hidden min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5 lg:block"
      >
        {students.length === 0 ? (
          <li className="px-2 py-4 text-center text-[12px] text-[var(--ink-muted)]">暂无学生档案</li>
        ) : (
          students.map((s) => {
            const label = s.displayName || s.username;
            const active = s.id === currentStudentId;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectStudent(s.id)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-[4px] px-2.5 py-1.5 text-left text-[13px] transition-colors cursor-pointer',
                    active
                      ? 'bg-[var(--brand-tint)] font-semibold text-[var(--brand-ink)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span className="truncate">{label}</span>
                  {active && activeMistakeCount != null && (
                    <span
                      className={cn(
                        'shrink-0 rounded-[3px] px-1.5 py-0.5 font-mono-data text-[12px] leading-none',
                        activeMistakeCount > 0
                          ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] border border-[var(--border-default)]'
                          : 'text-[var(--ink-muted)]',
                      )}
                    >
                      {activeMistakeCount} 题
                    </span>
                  )}
                </button>
              </li>
            );
          })
        )}
      </ul>

      <div className="border-t border-[var(--border-default)] pt-2.5">
        <ClassRedoZipButton
          classId={currentClass?.id}
          scope={scope}
          disabled={exportDisabled}
        />
      </div>
    </aside>
  );
}
