import { useState } from 'react';
import { useBlocker } from 'react-router-dom';
import type { PaperQuestion } from '@hongbi/schema';
import { Save } from 'lucide-react';
import { Button, ModalDialog } from '@/components/ui/primitives';

export interface ActiveQuestionEditorHandle {
  questionId: string;
  isDirty: () => boolean;
  discardDraft: () => void;
  saveBeforeMerge: () => Promise<PaperQuestion>;
  saveCurrent: () => Promise<PaperQuestion>;
}

export function PaperDirtyRouteBlocker({
  shouldBlock,
  onSaveBeforeProceed,
  activeQuestionNo,
}: {
  shouldBlock: () => boolean;
  onSaveBeforeProceed: () => Promise<unknown>;
  activeQuestionNo: string;
}) {
  const [saving, setSaving] = useState(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (
      currentLocation.pathname === nextLocation.pathname &&
      currentLocation.search === nextLocation.search
    ) {
      return false;
    }
    return shouldBlock();
  });

  return (
    <ModalDialog
      open={blocker.state === 'blocked'}
      onOpenChange={(open) => {
        if (!open && !saving && blocker.state === 'blocked') blocker.reset();
      }}
      title="当前题目有未保存的修改"
      description="离开当前试卷校对页面将丢失尚未保存的修改。请选择处理方式："
      widthClass="max-w-md"
      footer={
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              if (blocker.state === 'blocked') blocker.reset();
            }}
          >
            留在当前题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={() => {
              if (blocker.state === 'blocked') blocker.proceed();
            }}
          >
            放弃修改
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            onClick={() => {
              setSaving(true);
              void onSaveBeforeProceed()
                .then(() => {
                  if (blocker.state === 'blocked') blocker.proceed();
                })
                .catch(() => {
                  if (blocker.state === 'blocked') blocker.reset();
                })
                .finally(() => setSaving(false));
            }}
          >
            <Save className="h-3.5 w-3.5" />
            保存并继续
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
        当前正在编辑第 {activeQuestionNo || '?'} 题，检测到尚未提交的表单改动。
      </p>
    </ModalDialog>
  );
}
