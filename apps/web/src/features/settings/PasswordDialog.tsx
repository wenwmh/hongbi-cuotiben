import { useState, type RefObject } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/app/providers';
import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';

const fields = [
  { id: 'old', label: '当前密码', autoComplete: 'current-password' },
  { id: 'next', label: '新密码（至少 12 位）', autoComplete: 'new-password' },
  { id: 'confirm', label: '确认新密码', autoComplete: 'new-password' },
] as const;
const emptyValues = { old: '', next: '', confirm: '' };
type Errors = Partial<typeof emptyValues>;

export function PasswordDialog({
  open,
  onClose,
  trigger,
}: {
  open: boolean;
  onClose: () => void;
  trigger: RefObject<HTMLButtonElement | null>;
}) {
  const { push } = useToast();
  const lock = useSubmitLock();
  const [values, setValues] = useState(emptyValues);
  const [errors, setErrors] = useState<Errors>({});
  const [serverError, setServerError] = useState<string>();

  const close = () => {
    setValues(emptyValues);
    setErrors({});
    setServerError(undefined);
    onClose();
  };
  const change = useMutation({
    mutationFn: () => api.updatePassword({ oldPassword: values.old, newPassword: values.next }),
    onSuccess: () => {
      close();
      push('密码已修改，其他设备需要重新登录', 'success');
    },
    onError: (err) => {
      if (err instanceof ApiError && (err.status === 401 || err.status === 409)) {
        setServerError(err.message);
      } else {
        setServerError('暂时无法修改密码，请检查网络连接后重试。');
      }
    },
    onSettled: lock.release,
  });
  const pending = lock.locked || change.isPending;
  const mismatch = values.next !== values.confirm ? '两次输入的新密码不一致' : undefined;

  return (
    <ModalDialog
      open={open}
      title="修改密码"
      description="修改后本机保持登录，其他设备需要重新登录。"
      widthClass="max-w-[26rem]"
      preventClose={pending}
      onClose={() => {
        if (!lock.lockedRef.current) close();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        trigger.current?.focus();
      }}
      footer={
        <DialogActionBar error={serverError}>
          <Button variant="secondary" disabled={pending} onClick={close}>
            取消
          </Button>
          <Button type="submit" form="change-password" variant="primary" loading={pending}>
            确认修改
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="change-password"
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (lock.lockedRef.current || pending) return;
          const nextErrors: Errors = {};
          if (!values.old) nextErrors.old = '请输入当前密码';
          if (values.next.length < 12) nextErrors.next = '新密码长度至少需要 12 位';
          if (mismatch) nextErrors.confirm = mismatch;
          setErrors(nextErrors);
          setServerError(undefined);
          const invalid = fields.find(({ id }) => nextErrors[id]);
          if (invalid) {
            document.getElementById(`self-${invalid.id}-password`)?.focus();
            return;
          }
          lock.trigger(() => change.mutate());
        }}
      >
        {fields.map(({ id, label, autoComplete }) => (
          <Field
            key={id}
            id={`self-${id}-password`}
            label={label}
            required
            error={id === 'confirm' && values.confirm ? mismatch : errors[id]}
          >
            <Input
              type="password"
              autoComplete={autoComplete}
              className="max-sm:h-[44px] max-sm:text-[16px]"
              disabled={pending}
              value={values[id]}
              onChange={(event) => {
                setValues({ ...values, [id]: event.target.value });
                setErrors({ ...errors, [id]: undefined, confirm: undefined });
                setServerError(undefined);
              }}
            />
          </Field>
        ))}
      </form>
    </ModalDialog>
  );
}
