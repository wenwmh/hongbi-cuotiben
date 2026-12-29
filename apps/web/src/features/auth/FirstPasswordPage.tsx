import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { passwordPatch, type User } from '@hongbi/schema';
import { Eye, EyeOff } from 'lucide-react';
import { Button, Field, Input } from '@/components/ui/primitives';
import { api, safeRedirectTarget } from '@/lib/api';
import { buildJoinPath, sanitizeClassCode } from '@/lib/authRouting';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useSubmitLock } from '@/lib/useSubmitLock';

function PasswordField({ id, name, label }: {
  id: string;
  name: 'oldPassword' | 'newPassword' | 'confirm';
  label: string;
}) {
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;
  return (
    <Field id={id} label={name === 'newPassword' ? label + '（12–256 位）' : label}
      hint={name === 'newPassword' ? '请设置与临时密码不同的密码，支持粘贴。' : undefined}>
      <div className="relative">
        <Input name={name} required type={visible ? 'text' : 'password'} className="pr-11"
          autoCapitalize="none" spellCheck={false}
          autoComplete={name === 'oldPassword' ? 'current-password' : 'new-password'} />
        <Button type="button" variant="ghost" className="absolute inset-y-0 right-0 w-10 px-0"
          aria-controls={id} aria-label={(visible ? '隐藏' : '显示') + label}
          onClick={() => setVisible(value => !value)}>
          <Icon size={16} aria-hidden="true" />
        </Button>
      </div>
    </Field>
  );
}

export function firstPasswordExitPath({ pathname, search }: Pick<Location, 'pathname' | 'search'>) {
  const params = new URLSearchParams(search);
  const code = sanitizeClassCode(params.get('code'));
  if (code) return buildJoinPath(code);
  const next = safeRedirectTarget(params.get('next'), '');
  if (next) return '/login?next=' + encodeURIComponent(next);
  return pathname === '/join' ? '/join' : '/login';
}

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
        <p className="text-sm text-[var(--ink-secondary)]">{user.displayName || user.username}，请先修改临时密码，再继续使用。</p>
        <PasswordField id="first-old" name="oldPassword" label="临时密码" />
        <PasswordField id="first-new" name="newPassword" label="正式密码" />
        <PasswordField id="first-confirm" name="confirm" label="确认正式密码" />
        {error && <p role="alert" className="text-sm text-[var(--verdict-wrong)]">{error}</p>}
        <Button type="submit" variant="primary" className="w-full" loading={lock.locked}>保存并继续</Button>
        <Button type="button" variant="ghost" disabled={lock.locked} onClick={() => void lock.run(async () => {
          try {
            const exitPath = firstPasswordExitPath(window.location);
            await api.logout();
            useWorkbenchStore.getState().resetSessionTransientUi();
            cache.clear();
            window.location.replace(exitPath);
          } catch (err) { setError((err as Error).message); }
        })}>退出登录</Button>
      </form>
    </main>
  );
}
