import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, Eye, EyeOff, KeyRound, Lock, ShieldCheck, Sparkles } from 'lucide-react';
import { StoragePanel } from './StoragePanel';
import { api } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, Card, Field, FormError, Input } from '@/components/ui/primitives';
import { BrandLockup } from '@/components/BrandLockup';
import { useToast } from '@/app/providers';

const passwordFields = [
  { key: 'oldPassword', id: 'admin-sys-old-pwd', label: '原密码', placeholder: '请输入当前登录密码' },
  { key: 'newPassword', id: 'admin-sys-new-pwd', label: '新密码', placeholder: '请输入不少于 12 位的新密码' },
  { key: 'confirmPassword', id: 'admin-sys-confirm-pwd', label: '确认新密码', placeholder: '请再次输入新密码' },
] as const;
type PasswordKey = (typeof passwordFields)[number]['key'];
const emptyPasswords = { oldPassword: '', newPassword: '', confirmPassword: '' };

export function AdminSystemPage() {
  const brand = useBrand();
  const { push } = useToast();
  const pwdLock = useSubmitLock();

  const [passwords, setPasswords] = useState(emptyPasswords);
  const { oldPassword, newPassword, confirmPassword } = passwords;
  const [visible, setVisible] = useState<Partial<Record<PasswordKey, boolean>>>({});
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<PasswordKey, string>>>({});
  const [serverError, setServerError] = useState<string>();

  const changePasswordMutation = useMutation({
    mutationFn: () => api.updatePassword({ oldPassword, newPassword }),
    onSuccess: () => {
      setPasswords(emptyPasswords);
      setVisible({});
      setFieldErrors({});
      setServerError(undefined);
      push('管理员密码已更新，其他设备上的旧登录态已自动吊销', 'success');
    },
    onError: (err) => {
      setServerError((err as Error).message || '修改密码失败，请核对当前原密码');
    },
    onSettled: () => pwdLock.release(),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (pwdLock.lockedRef.current) return;
    const errors: typeof fieldErrors = {};
    if (!oldPassword) {
      errors.oldPassword = '请输入当前原密码';
    }
    if (newPassword.length < 12) {
      errors.newPassword = '新密码长度至少需要 12 位';
    }
    if (newPassword !== confirmPassword) {
      errors.confirmPassword = '两次输入的新密码不一致';
    }
    setFieldErrors(errors);
    setServerError(undefined);

    const firstInvalid = passwordFields.find(({ key }) => errors[key]);
    if (firstInvalid) {
      window.setTimeout(() => document.getElementById(firstInvalid.id)?.focus(), 0);
      return;
    }

    pwdLock.trigger(() => changePasswordMutation.mutate());
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 sm:px-6 lg:px-7 py-4">
        <h1 className="flex items-center gap-2 font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
          <ShieldCheck className="h-5 w-5 text-[var(--brand)]" />
          系统与安全
        </h1>
        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
          查看运行期站点品牌配置、三角色权限隔离策略并维护管理员账号安全
        </p>
      </header>

      <div className="flex-1 overflow-y-auto px-3 sm:px-6 lg:px-7 py-6">
        <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 xl:grid-cols-2">
          {/* 左侧：运行期品牌预览与三角色权限隔离说明 */}
          <div className="space-y-5">
            <Card className="p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[var(--brand)]" />
                  <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                    运行期品牌预览
                  </h2>
                </div>
                <Badge tone="brand">三端同步生效</Badge>
              </div>

              <div className="rounded-[6px] border border-[var(--brand-border)]/80 bg-[var(--bg-sidebar)] p-5">
                <BrandLockup roleLabel="管理员端" size="lg" />
                <p className="mt-3 text-sm font-medium text-[var(--ink-primary)]">{brand.slogan}</p>
                {brand.subtitle && (
                  <p className="mt-1 text-xs text-[var(--ink-secondary)]">{brand.subtitle}</p>
                )}
              </div>

              <dl className="grid grid-cols-1 gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 text-xs sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] text-[var(--ink-muted)]">品牌名称</dt>
                  <dd className="mt-0.5 font-medium text-[var(--ink-primary)]">{brand.name}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-[var(--ink-muted)]">品牌方章</dt>
                  <dd className="mt-0.5 font-display font-semibold text-[var(--brand-seal)]">{brand.mark}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-[11px] text-[var(--ink-muted)]">品牌口号（Slogan）</dt>
                  <dd className="mt-0.5 text-[var(--ink-primary)]">{brand.slogan}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-[11px] text-[var(--ink-muted)]">运行期说明</dt>
                  <dd className="mt-0.5 text-[var(--ink-secondary)]">
                    站点品牌由服务端运行环境动态下发，登录页、管理员端、教师端与学生端自动保持视觉统一。
                  </dd>
                </div>
              </dl>
            </Card>

            <StoragePanel />

            <Card className="p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-[var(--brand)]" />
                <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                  三角色权限隔离策略
                </h2>
              </div>
              <ul className="space-y-2.5 text-xs text-[var(--ink-secondary)]">
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand)]" />
                  <span>
                    <strong className="font-medium text-[var(--ink-primary)]">管理员端（/admin/*）</strong>
                    ：仅系统管理员可访问，集中管理全站账号与配额、全校共享 AI 引擎及班级只读巡检，并支持按需进入教学视图。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand)]" />
                  <span>
                    <strong className="font-medium text-[var(--ink-primary)]">教师端（/batches 等）</strong>
                    ：聚焦作业与阅卷、题库与错题、班级与教学偏好，自动拦截管理员后台与学生空间访问。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand)]" />
                  <span>
                    <strong className="font-medium text-[var(--ink-primary)]">学生端（/student/*）</strong>
                    ：严格锁定在我的作业、个人错题本与班级账号空间，彻底隔离教师端与管理端数据。
                  </span>
                </li>
              </ul>
            </Card>
          </div>

          {/* 右侧：管理员个人修改密码 */}
          <Card className="h-fit p-5 space-y-4">
            <div>
              <h2 className="flex items-center gap-2 font-display text-base font-semibold text-[var(--ink-primary)]">
                <KeyRound className="h-4 w-4 text-[var(--brand)]" />
                修改管理员密码
              </h2>
              <p className="mt-1 text-xs text-[var(--ink-muted)]">
                修改成功后当前浏览器保持登录，其他设备上的旧会话将立即失效（新密码至少 12 位）
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              {passwordFields.map(({ key, id, label, placeholder }) => {
                const Icon = visible[key] ? EyeOff : Eye;
                return (
                  <Field
                    key={key}
                    id={id}
                    label={key === 'newPassword' ? label + '（至少 12 位）' : label}
                    required
                    error={fieldErrors[key]}
                  >
                    <div className="relative">
                      <Input
                        type={visible[key] ? 'text' : 'password'}
                        autoComplete={key === 'oldPassword' ? 'current-password' : 'new-password'}
                        disabled={changePasswordMutation.isPending || pwdLock.locked}
                        value={passwords[key]}
                        onChange={({ target: { value } }) => {
                          setPasswords((prev) => ({ ...prev, [key]: value }));
                          if (fieldErrors[key]) setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
                          if (serverError) setServerError(undefined);
                        }}
                        placeholder={placeholder}
                        className="pr-11"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        className="absolute inset-y-0 right-0 w-10 px-0"
                        aria-controls={id}
                        aria-label={(visible[key] ? '隐藏' : '显示') + label}
                        disabled={changePasswordMutation.isPending || pwdLock.locked}
                        onClick={() => setVisible((prev) => ({ ...prev, [key]: !prev[key] }))}
                      >
                        <Icon size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </Field>
                );
              })}

              <FormError>{serverError}</FormError>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3">
                <p className="text-[11px] text-[var(--ink-muted)]">
                  建议使用字母、数字与符号组合，长度不少于 12 位
                </p>
                <Button
                  type="submit"
                  variant="primary"
                  loading={changePasswordMutation.isPending || pwdLock.locked}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  更新管理员密码
                </Button>
              </div>
            </form>
          </Card>
        </div>
      </div>
    </div>
  );
}
