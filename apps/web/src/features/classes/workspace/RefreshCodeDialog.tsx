import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { useClassDirectory } from './useClassDirectory';
import type { useClassInvite } from './useClassInvite';

export function RefreshCodeDialog({ directory, invite }: {
  directory: ReturnType<typeof useClassDirectory>;
  invite: ReturnType<typeof useClassInvite>;
}) {
  const { activeClass } = directory;
  const {
    refreshCodeOpen, setRefreshCodeOpen, refreshCodeError, setRefreshCodeError, refreshCodeLock,
    refreshClassCodeMutation,
  } = invite;
  return (
    <ConfirmDialog
      open={refreshCodeOpen && Boolean(activeClass)}
      onOpenChange={(open) => {
        if (!open && (refreshClassCodeMutation.isPending || refreshCodeLock.locked)) return;
        setRefreshCodeOpen(open);
        if (!open) setRefreshCodeError(null);
      }}
      title={activeClass ? `确认刷新「${activeClass.name}」的班级码？` : '确认刷新班级码'}
      description={
        activeClass
          ? `刷新后，旧班级码（${activeClass.code}）与旧注册链接将立即失效；已加入学生及历史作业、成绩与错题记录不受影响。`
          : '刷新后，旧班级码与旧注册链接将立即失效，已加入学生及历史作业成绩不受影响。'
      }
      confirmLabel="确认刷新班级码"
      tone="primary"
      loading={refreshClassCodeMutation.isPending || refreshCodeLock.locked}
      error={refreshCodeError}
      onConfirm={() => {
        if (!activeClass || refreshCodeLock.lockedRef.current) return;
        setRefreshCodeError(null);
        refreshCodeLock.trigger(() => refreshClassCodeMutation.mutate(activeClass.id));
      }}
    />
  );
}
