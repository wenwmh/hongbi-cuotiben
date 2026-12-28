import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { passwordPatch, type User } from '@hongbi/schema';
import { Button, Field, Input } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';

export function FirstPasswordPage({ user }: { user: User }) {
  const cache = useQueryClient();
  const lock = useSubmitLock();
  const [error, setError] = useState('');

  async function change(form: FormData) {
    const input = passwordPatch.safeParse({
      oldPassword: form.get('oldPassword'),
      newPassword: form.get('newPassword'),
    });
    if (!input.success) return setError('请填写临时密码及 12–256 位正式密码');
    if (input.data.newPassword === input.data.oldPassword) return setError('正式密码须与临时密码不同');
    if (form.get('confirm') !== input.data.newPassword) return setError('两次输入的正式密码不一致');
    try {
      await api.updatePassword(input.data);
      await cache.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--bg-canvas)] p-5">
      <form className="w-full max-w-sm space-y-5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-6"
        onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void lock.run(() => change(form));
        }}>
        <h1 className="text-xl font-semibold">首次登录，请设置正式密码</h1>
        <p className="text-sm text-[var(--ink-secondary)]">{user.displayName || user.username}，修改临时密码后即可访问作业、成绩与错题本。</p>
        <Field id="first-old" label="临时密码"><Input name="oldPassword" type="password" autoComplete="current-password" required /></Field>
        <Field id="first-new" label="正式密码（12–256 位）"><Input name="newPassword" type="password" autoComplete="new-password" required /></Field>
        <Field id="first-confirm" label="确认正式密码"><Input name="confirm" type="password" autoComplete="new-password" required /></Field>
        {error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{error}</p>}
        <Button type="submit" className="w-full" loading={lock.locked}>保存并继续</Button>
        <Button type="button" variant="ghost" disabled={lock.locked} onClick={() => void lock.run(async () => {
          try {
            await api.logout();
            cache.clear();
            window.location.replace('/login');
          } catch (err) { setError((err as Error).message); }
        })}>退出登录</Button>
      </form>
    </main>
  );
}
