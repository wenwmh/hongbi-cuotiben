import { useState } from 'react';
import { temporaryPassword, type OnboardResult, type User } from '@hongbi/schema';
import { Button, DialogActionBar, Field, Input, ModalDialog } from '@/components/ui/primitives';
import { requestJson } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';

export function PasswordReceipt({ username, password, close }: {
  username: string; password: string; close: () => void;
}) {
  return (
    <ModalDialog open onOpenChange={open => { if (!open) close(); }} title="学生临时密码"
      description="仅本次显示，请单独发送给学生。7 天内有效，首次登录须改密。"
      footer={<Button onClick={close}>完成分发</Button>}>
      <dl className="grid grid-cols-[auto_1fr] gap-3 text-sm">
        <dt>登录账号</dt><dd className="break-all font-medium">{username}</dd>
        <dt>临时密码</dt><dd className="break-all font-mono-data select-all">{password}</dd>
      </dl>
    </ModalDialog>
  );
}

export function TemporaryResetButton({ student, classId }: { student: User; classId?: string }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const lock = useSubmitLock();
  const close = () => {
    setOpen(false);
    setError('');
    setPassword('');
    setResult('');
  };
  async function reset() {
    if (password && !temporaryPassword.safeParse(password).success) return setError('请输入 8–256 位临时密码');
    try {
      const data = await requestJson<OnboardResult>(`/students/${encodeURIComponent(student.id)}/temporary-password`, {
        method: 'POST', body: JSON.stringify({ classId, password: password || undefined }),
      });
      setPassword('');
      setResult(data.temporaryPassword!);
    } catch (err) { setError((err as Error).message); }
  }
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>重置临时密码</Button>
      {open && (result ? <PasswordReceipt username={student.username} password={result} close={close} /> : (
        <ModalDialog open title={`重置「${student.username}」的临时密码`}
          description="原密码、所有登录会话及激活码将立即失效。"
          preventClose={lock.locked} onOpenChange={value => { if (!value && !lock.locked) close(); }}
          footer={<DialogActionBar error={error}>
            <Button variant="secondary" disabled={lock.locked} onClick={close}>取消</Button>
            <Button loading={lock.locked} onClick={() => void lock.run(reset)}>确认重置</Button>
          </DialogActionBar>}>
          <Field id={`temp-${student.id}`} label="新临时密码（8–256 位）">
            <Input type="password" autoComplete="new-password" disabled={lock.locked} value={password}
              onChange={event => setPassword(event.target.value)} placeholder="留空自动生成 8 位数字" />
          </Field>
        </ModalDialog>
      ))}
    </>
  );
}
