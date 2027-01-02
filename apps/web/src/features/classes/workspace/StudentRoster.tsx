import { useState } from 'react';
import type { User } from '@hongbi/schema';
import { AlertCircle, BookOpen, GitMerge, KeyRound, Search, UserMinus } from 'lucide-react';
import { formatDateTime } from '@/lib/format';
import { isInternalUsername } from '@/lib/internalGradingApi';
import { Checkbox, Skeleton } from '@/components/ui/controls';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { ClassRosterBulkBar, RosterSelectAllCheckbox } from '../ClassRosterBulk';
import { TemporaryResetButton } from '../../auth/TemporaryPassword';
import { MergeStudentDialog, UpgradeAccountDialog } from './StudentAccountDialogs';
import type { useClassDirectory } from './useClassDirectory';
import type { useStudentProfile } from './useStudentProfile';
import type { useClassRoster } from './useClassRoster';

export function StudentRoster({ directory, profile, roster, showLogin }: {
  showLogin: boolean;
  directory: ReturnType<typeof useClassDirectory>;
  profile: ReturnType<typeof useStudentProfile>;
  roster: ReturnType<typeof useClassRoster>;
}) {
  const { knownCounts, studentsQuery, activeClass, students } = directory;
  const { setProfileStudent, setPrintMode } = profile;
  const {
    studentSearch, setStudentSearch, setRemovingStudent, setRemoveStudentError,
    removeStudentTriggerRef, filteredStudents, rosterBulk,
  } = roster;
  const [upgradeTarget, setUpgradeTarget] = useState<User | null>(null);
  const [mergeTarget, setMergeTarget] = useState<User | null>(null);
  const formalStudents = students.filter((item) => !isInternalUsername(item.username));
  if (!activeClass) return null;
  return (
    <section
      data-slot="class-roster-section"
      className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-5 py-3">
        <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
          学生花名册（
          {studentsQuery.isSuccess && !studentsQuery.isPlaceholderData
            ? students.length
            : (knownCounts[activeClass.id] ?? '…')}
          ）
        </h3>
        {students.length > 0 && (
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
            <Input
              value={studentSearch}
              onChange={(e) => setStudentSearch(e.target.value)}
              placeholder="筛选学生…"
              aria-label="筛选班级学生"
              className="sm:h-8 max-sm:min-h-[40px] pl-8 sm:text-[13px] max-sm:text-[16px]"
            />
          </div>
        )}
      </div>

      {/* 花名册批量移出工具条与逐项进度 */}
      <ClassRosterBulkBar removal={rosterBulk} totalVisible={filteredStudents.length} />

      {studentsQuery.isLoading ? (
        <div className="space-y-2 p-5">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : studentsQuery.isError ? (
        <div className="flex items-center justify-between px-5 py-4 text-[13px] text-[var(--verdict-wrong)]">
          <span className="flex items-center gap-1.5">
            <AlertCircle className="h-4 w-4" />
            加载名册失败：{(studentsQuery.error as Error).message}
          </span>
          <Button size="sm" variant="secondary" onClick={() => void studentsQuery.refetch()}>
            重试
          </Button>
        </div>
      ) : students.length === 0 ? (
        <p className="px-5 py-10 text-center text-[13.5px] text-[var(--ink-muted)]">
          点击上方「录入学生名单」，每行粘贴一个姓名。
        </p>
      ) : filteredStudents.length === 0 ? (
        <p className="px-5 py-8 text-center text-[13.5px] text-[var(--ink-muted)]">
          没有找到匹配「{studentSearch}」的学生。
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[12px] text-[var(--ink-secondary)]">
              <tr>
                <th className="w-10 whitespace-nowrap py-2.5 pl-2 pr-0.5 sm:pl-5 sm:pr-1">
                  <label
                    className="flex cursor-pointer items-center max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <RosterSelectAllCheckbox removal={rosterBulk} />
                  </label>
                </th>
                <th className="whitespace-nowrap px-1.5 py-2.5 font-medium sm:px-4">学生</th>
                {showLogin && <th className="hidden whitespace-nowrap px-2 py-2.5 font-medium sm:table-cell sm:px-5">账号状态</th>}
                <th className="hidden whitespace-nowrap px-3 py-2.5 font-medium sm:table-cell sm:px-5">加入时间</th>
                <th className="whitespace-nowrap pl-1 pr-2 py-2.5 text-right font-medium sm:px-5">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-default)]">
              {filteredStudents.map((s) => {
                const internal = isInternalUsername(s.username);
                const account = internal ? s.displayName || '内部学生' : s.username;
                const isChecked = rosterBulk.selectedIds.has(s.id);
                const isBusy = rosterBulk.busy(s.id);
                return (
                  <tr
                    key={s.id}
                    className={cn(
                      'hover:bg-[var(--bg-subtle)]/55',
                      isChecked && 'bg-[var(--brand-tint)]/45',
                      isBusy && 'opacity-60',
                    )}
                  >
                    <td className="w-10 whitespace-nowrap py-2.5 pl-2 pr-0.5 sm:py-3 sm:pl-5 sm:pr-1">
                      <label
                        className="flex cursor-pointer items-center max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`选择学生 ${account}`}
                          checked={isChecked}
                          disabled={isBusy}
                          onCheckedChange={(checked) => rosterBulk.select(s.id, Boolean(checked))}
                        />
                      </label>
                    </td>
                    <td className="max-w-[136px] px-1.5 py-2.5 text-[14px] font-medium text-[var(--ink-primary)] sm:max-w-none sm:whitespace-nowrap sm:px-4 sm:py-3 sm:text-[15px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">
                          {s.displayName || account}
                          {s.displayName && showLogin && account !== s.displayName &&
                            <small className="ml-2 text-[var(--ink-muted)]">{account}</small>}
                        </span>
                        {s.disabled && (
                          <Badge tone="wrong" className="shrink-0 sm:hidden">
                            已停用
                          </Badge>
                        )}
                      </div>
                    </td>
                    {showLogin && <td className="hidden whitespace-nowrap px-2 py-3 sm:table-cell sm:px-5">
                      {internal ? '未开通登录账号' : <Badge tone={s.disabled ? 'wrong' : 'correct'}>
                        {s.disabled ? '已停用' : '正常'}
                      </Badge>}
                    </td>}
                    <td className="hidden whitespace-nowrap px-3 py-3 font-mono-data text-[12px] text-[var(--ink-muted)] sm:table-cell sm:px-5">
                      {formatDateTime(s.createdAt)}
                    </td>
                    <td className="whitespace-nowrap pl-1 pr-2 py-2.5 text-right sm:px-5 sm:py-3">
                      <div className="inline-flex items-center justify-end gap-1 sm:gap-1.5">
                        {showLogin && !internal && s.allowPasswordReset && !s.disabled && <TemporaryResetButton student={s} classId={activeClass.id} />}
                        {internal && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            aria-label={`开通账号 ${account}`}
                            className="whitespace-nowrap max-sm:min-h-[40px]"
                            onClick={() => setUpgradeTarget(s)}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            <span>开通账号</span>
                          </Button>
                        )}
                        {internal && formalStudents.length > 0 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={`合并档案 ${account}`}
                            className="whitespace-nowrap max-sm:min-h-[40px]"
                            onClick={() => setMergeTarget(s)}
                          >
                            <GitMerge className="h-3.5 w-3.5" />
                            <span>合并档案</span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          aria-label={`查看错题档案 ${account}`}
                          className="whitespace-nowrap max-sm:min-h-[40px] max-sm:px-2"
                          onClick={() => {
                            setPrintMode(false);
                            setProfileStudent(s);
                          }}
                        >
                          <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
                          <span className="sm:hidden">档案</span>
                          <span className="hidden sm:inline">查看错题档案</span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          aria-label={`移出班级 ${account}`}
                          title={`移出班级 ${account}`}
                          className="whitespace-nowrap max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:px-2 text-[var(--verdict-wrong)] hover:bg-[var(--verdict-wrong-tint)] hover:text-[var(--verdict-wrong)]"
                          onClick={(event) => {
                            if (!activeClass) return;
                            removeStudentTriggerRef.current = event.currentTarget;
                            setRemoveStudentError(null);
                            setRemovingStudent({
                              classId: activeClass.id,
                              className: activeClass.name,
                              student: s,
                            });
                          }}
                        >
                          <UserMinus className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">移出班级</span>
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {upgradeTarget && (
        <UpgradeAccountDialog
          classId={activeClass.id}
          student={upgradeTarget}
          onClose={() => setUpgradeTarget(null)}
        />
      )}
      {mergeTarget && formalStudents.length > 0 && (
        <MergeStudentDialog
          classId={activeClass.id}
          source={mergeTarget}
          targets={formalStudents}
          onClose={() => setMergeTarget(null)}
        />
      )}
    </section>
  );
}
