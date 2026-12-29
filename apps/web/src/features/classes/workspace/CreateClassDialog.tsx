import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import { usePageTimeout } from '../usePageTimeout';
import type { useClassDirectory } from './useClassDirectory';

export function CreateClassDialog({ directory }: {
  directory: ReturnType<typeof useClassDirectory>;
}) {
  const schedule = usePageTimeout();
  const {
    createOpen, setCreateOpen, name, setName, createNameError, setCreateNameError,
    createFormError, setCreateFormError, createLock, createMutation,
  } = directory;
  return (
    <ModalDialog
      open={createOpen}
      preventClose={createMutation.isPending || createLock.locked}
      onOpenChange={(open) => {
        if (!open && (createMutation.isPending || createLock.locked)) return;
        setCreateOpen(open);
        if (!open) {
          setCreateNameError(undefined);
          setCreateFormError(undefined);
        }
      }}
      title="新建班级"
      footer={
        <DialogActionBar error={createFormError}>
          <Button
            type="button"
            variant="secondary"
            disabled={createMutation.isPending || createLock.locked}
            onClick={() => {
              setCreateOpen(false);
              setCreateNameError(undefined);
              setCreateFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="create-class-form"
            variant="primary"
            loading={createMutation.isPending || createLock.locked}
          >
            创建班级
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="create-class-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (createLock.lockedRef.current) return;
          const trimmed = name.trim();
          if (!trimmed) {
            setCreateNameError('请填写班级名称');
            setCreateFormError(undefined);
            schedule(() => document.getElementById('create-class-name')?.focus(), 0);
            return;
          }
          setCreateNameError(undefined);
          setCreateFormError(undefined);
          createLock.trigger(() => createMutation.mutate(trimmed));
        }}
        className="space-y-4"
      >
        <Field id="create-class-name" label="班级名称" required error={createNameError}>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (createNameError) setCreateNameError(undefined);
            }}
            placeholder="例如：八年级 3 班"
            autoFocus
          />
        </Field>
      </form>
    </ModalDialog>
  );
}
