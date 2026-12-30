import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { ClassRosterBulkDialog } from '../ClassRosterBulk';
import type { useClassDirectory } from './useClassDirectory';
import type { useClassRoster } from './useClassRoster';

export function RosterRemovalDialogs({ directory, roster }: {
  directory: ReturnType<typeof useClassDirectory>;
  roster: ReturnType<typeof useClassRoster>;
}) {
  const { activeClass } = directory;
  const {
    removingStudent, setRemovingStudent, removeStudentError, setRemoveStudentError,
    removeStudentLock, removeStudentTriggerRef, removeStudentMutation, rosterBulk,
  } = roster;
  return (
    <>
      {/* 移出班级确认弹窗（单人） */}
      <ConfirmDialog
        open={Boolean(removingStudent)}
        onOpenChange={(open) => {
          if (!open && (removeStudentMutation.isPending || removeStudentLock.locked)) return;
          if (!open) {
            setRemovingStudent(null);
            setRemoveStudentError(null);
          }
        }}
        onCloseAutoFocus={(event) => {
          const button = removeStudentTriggerRef.current;
          removeStudentTriggerRef.current = null;
          if (button?.isConnected && !button.disabled) {
            event.preventDefault();
            button.focus({ preventScroll: true });
            return;
          }
          const fallback =
            document.querySelector<HTMLElement>('[aria-label="全选当前花名册"]:not([disabled])') ??
            document.querySelector<HTMLElement>('[aria-label="筛选班级学生"]');
          if (fallback?.isConnected) {
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }
        }}
        title={
          removingStudent
            ? `确认将「${removingStudent.student.displayName || removingStudent.student.username}」移出班级「${removingStudent.className}」？`
            : '确认移出班级'
        }
        description="移出后该生不再收到本班新作业，其历史已交答卷与个人错题记录不受影响；后续可凭 6 位班级码重新加入。"
        confirmLabel="确认移出"
        tone="danger"
        loading={removeStudentMutation.isPending || removeStudentLock.locked}
        error={removeStudentError}
        onConfirm={() => {
          if (!removingStudent || removeStudentLock.lockedRef.current) return;
          setRemoveStudentError(null);
          removeStudentLock.trigger(() => removeStudentMutation.mutate(removingStudent));
        }}
      />

      {/* 批量移出班级确认弹窗 */}
      <ClassRosterBulkDialog removal={rosterBulk} className={activeClass?.name ?? ''} />
    </>
  );
}
