import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import type { useTopicEditor } from './useTopicEditor';

export function TopicDialogs({ topicsEditor }: {
  topicsEditor: ReturnType<typeof useTopicEditor>;
}) {
  const {
    newTopicOpen, setNewTopicOpen, tTitle, setTTitle, newTopicFieldError, setNewTopicFieldError,
    newTopicFormError, setNewTopicFormError, newTopicLock, renameTopic, setRenameTopic,
    renameTopicText, setRenameTopicText, renameTopicFieldError, setRenameTopicFieldError,
    renameTopicFormError, setRenameTopicFormError, renameTopicLock, createTopicMutation,
    renameTopicMutation,
  } = topicsEditor;
  return (
    <>
      {/* 新建专题 */}
      <ModalDialog
        open={newTopicOpen}
        preventClose={createTopicMutation.isPending || newTopicLock.locked}
        onOpenChange={(open) => {
          if (!open && (createTopicMutation.isPending || newTopicLock.locked)) return;
          setNewTopicOpen(open);
          if (!open) {
            setNewTopicFieldError(undefined);
            setNewTopicFormError(undefined);
          }
        }}
        title="新建错题专题"
        footer={
          <DialogActionBar error={newTopicFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={createTopicMutation.isPending || newTopicLock.locked}
              onClick={() => {
                setNewTopicOpen(false);
                setNewTopicFieldError(undefined);
                setNewTopicFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="new-topic-form"
              variant="primary"
              loading={createTopicMutation.isPending || newTopicLock.locked}
            >
              创建专题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="new-topic-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (newTopicLock.lockedRef.current) return;
            const trimmed = tTitle.trim();
            if (!trimmed) {
              setNewTopicFieldError('请填写专题名称');
              setNewTopicFormError(undefined);
              window.setTimeout(() => document.getElementById('new-topic-title')?.focus(), 0);
              return;
            }
            setNewTopicFieldError(undefined);
            setNewTopicFormError(undefined);
            newTopicLock.trigger(() => createTopicMutation.mutate(trimmed));
          }}
          className="space-y-3"
        >
          <Field id="new-topic-title" label="专题名称" required error={newTopicFieldError}>
            <Input
              value={tTitle}
              onChange={(e) => {
                setTTitle(e.target.value);
                if (newTopicFieldError) setNewTopicFieldError(undefined);
              }}
              placeholder="如：二次函数、几何证明"
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 重命名专题 */}
      <ModalDialog
        open={Boolean(renameTopic)}
        preventClose={renameTopicMutation.isPending || renameTopicLock.locked}
        onOpenChange={(v) => {
          if (!v && (renameTopicMutation.isPending || renameTopicLock.locked)) return;
          if (!v) {
            setRenameTopic(null);
            setRenameTopicFieldError(undefined);
            setRenameTopicFormError(undefined);
          }
        }}
        title={`重命名专题「${renameTopic?.title ?? ''}」`}
        footer={
          <DialogActionBar error={renameTopicFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={renameTopicMutation.isPending || renameTopicLock.locked}
              onClick={() => {
                setRenameTopic(null);
                setRenameTopicFieldError(undefined);
                setRenameTopicFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="rename-topic-form"
              variant="primary"
              loading={renameTopicMutation.isPending || renameTopicLock.locked}
            >
              保存名称
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="rename-topic-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!renameTopic || renameTopicLock.lockedRef.current) return;
            const trimmed = renameTopicText.trim();
            if (!trimmed) {
              setRenameTopicFieldError('请填写专题名称');
              setRenameTopicFormError(undefined);
              window.setTimeout(() => document.getElementById('rename-topic-title')?.focus(), 0);
              return;
            }
            setRenameTopicFieldError(undefined);
            setRenameTopicFormError(undefined);
            renameTopicLock.trigger(() =>
              renameTopicMutation.mutate({ id: renameTopic.id, title: trimmed }),
            );
          }}
          className="space-y-3"
        >
          <Field id="rename-topic-title" label="新专题名称" required error={renameTopicFieldError}>
            <Input
              value={renameTopicText}
              onChange={(e) => {
                setRenameTopicText(e.target.value);
                if (renameTopicFieldError) setRenameTopicFieldError(undefined);
              }}
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>
    </>
  );
}
