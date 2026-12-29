import { useEffect } from 'react';
import { useBlocker, useNavigate } from 'react-router-dom';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import type { AssignmentUpload } from './useAssignmentUpload';

function UploadLeaveBlocker({
  active,
  onAbortUpload,
}: {
  active: boolean;
  onAbortUpload: () => void;
}) {
  const blocker = useBlocker(active);
  useEffect(() => {
    if (blocker.state === 'blocked' && !active) {
      blocker.proceed();
    }
  }, [blocker, active]);

  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && blocker.state === 'blocked') blocker.reset();
      }}
      tone="primary"
      title="作业正在上传中，确认离开？"
      description="现在离开将中断本次上传，你已选择的照片与留言草稿仍会保留在本次会话中。"
      cancelLabel="继续等待上传"
      confirmLabel="中断上传并离开"
      onConfirm={() => {
        onAbortUpload();
        if (blocker.state === 'blocked') blocker.proceed();
      }}
    />
  );
}

export function UploadDialogs({ upload }: { upload: AssignmentUpload }) {
  const {
    hasDataRouter, isSubmitting, uploadAbortRef, pendingUploadLeaveTo, setPendingUploadLeaveTo,
    rawSubmitConfirmMode, setRawSubmitConfirmMode, confirmRawSubmit,
  } = upload;
  const { scanStatus } = upload.draft;
  const navigate = useNavigate();

  return (
    <>
      {hasDataRouter && (
        <UploadLeaveBlocker
          active={isSubmitting}
          onAbortUpload={() => {
            uploadAbortRef.current?.abort();
            uploadAbortRef.current = null;
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingUploadLeaveTo)}
        onOpenChange={(open) => {
          if (!open) setPendingUploadLeaveTo(null);
        }}
        tone="primary"
        title="作业正在上传中，确认离开？"
        description="现在离开将中断本次上传，你已选择的照片与留言草稿仍会保留在本次会话中。"
        cancelLabel="继续等待上传"
        confirmLabel="中断上传并离开"
        onConfirm={() => {
          const target = pendingUploadLeaveTo;
          setPendingUploadLeaveTo(null);
          uploadAbortRef.current?.abort();
          uploadAbortRef.current = null;
          if (target) navigate(target);
        }}
      />

      <ConfirmDialog
        open={rawSubmitConfirmMode !== null}
        onOpenChange={(open) => {
          if (!open) setRawSubmitConfirmMode(null);
        }}
        tone="primary"
        title={
          rawSubmitConfirmMode === 'scanning'
            ? '正在扫描净底，确认改用原图提交？'
            : '部分页面扫描净底失败，确认改用原图提交？'
        }
        description={
          rawSubmitConfirmMode === 'scanning'
            ? `当前仍有页面正在进行扫描净底（已完成 ${scanStatus.completed}/${scanStatus.total}）。选择「改用原图提交」将中止未完成的扫描，直接提交尚未净底的原图；已扫描成功的页面会保留。`
            : `第 ${scanStatus.failedPageNumbers.join('、')} 页扫描净底失败。建议先返回点击「仅重试此页」；若确认不需要净底，可直接改用原图提交（已扫描成功的页面会保留）。`
        }
        cancelLabel={rawSubmitConfirmMode === 'scanning' ? '继续等待扫描' : '返回重试扫描'}
        confirmLabel="改用原图提交"
        onConfirm={confirmRawSubmit}
      />
    </>
  );
}
