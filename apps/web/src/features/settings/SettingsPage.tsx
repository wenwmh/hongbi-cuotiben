import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PromptScope } from '@hongbi/schema';
import { ArrowRight, Check, KeyRound, Scale, ShieldCheck, Sparkles, Zap } from 'lucide-react';
import { api, type PrefsPatchInput } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Badge, Button, cn, Field, Input } from '@/components/ui/primitives';
import { Switch } from '@/components/ui/controls';
import { useToast } from '@/app/providers';
import { PromptTemplatesSection } from './PromptTemplatesSection';

const GRADING_PRESETS = [
  {
    id: 'light',
    title: '轻快作业',
    tag: '速度最快',
    description: '常规清晰度直接批改，速度最快，适合日常课后作业。',
    summary: '常规读图 · 直接评分 · 不额外复核',
    icon: Zap,
    patch: {
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off' as const,
    },
  },
  {
    id: 'balanced',
    title: '标准均衡',
    tag: '日常推荐',
    description: '高清读图看清手写笔迹与几何图形，兼顾速度与准确率。',
    summary: '高清读图 · 直接评分 · 不额外复核',
    icon: Scale,
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off' as const,
    },
  },
  {
    id: 'rigorous',
    title: '大考严谨',
    tag: '精度优先',
    description: '高清读图 + 无标准答案时先独立解题定评分标准 + 对高分与存疑题独立复核。',
    summary: '高清读图 · 先解后评 · 自动复核',
    icon: ShieldCheck,
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: true,
      defaultRecheckMode: 'smart' as const,
    },
  },
] as const;

export function SettingsPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const presetGroupId = useId();

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 60_000 });
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: api.listProviders });

  const [oldPassword, setOldPassword] = useState('');
  const [nextSelfPassword, setNextSelfPassword] = useState('');
  const [confirmSelfPassword, setConfirmSelfPassword] = useState('');
  const [passwordFieldErrors, setPasswordFieldErrors] = useState<
    Partial<Record<'oldPassword' | 'nextPassword' | 'confirmPassword', string>>
  >({});

  const me = meQuery.data;
  const isAdmin = me?.role === 'admin';
  const hasUsableEngine = (providersQuery.data ?? []).some(
    (p) => p.shared || (me ? p.ownerId === me.id : false),
  );
  const pwdLock = useSubmitLock();

  const updatePrefsMutation = useMutation({
    mutationFn: (body: PrefsPatchInput) => api.updatePrefs(body),
    onSuccess: (updated) => {
      queryClient.setQueryData(['me'], updated);
      push('教学偏好已保存', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const changePasswordMutation = useMutation({
    mutationFn: () => api.updatePassword({ oldPassword, newPassword: nextSelfPassword }),
    onSuccess: () => {
      setOldPassword('');
      setNextSelfPassword('');
      setConfirmSelfPassword('');
      setPasswordFieldErrors({});
      push('密码修改成功，其他设备的旧登录态已自动吊销', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => pwdLock.release(),
  });

  const handleSetDefaultPrompt = (scope: PromptScope, templateId: string) => {
    updatePrefsMutation.mutate(
      scope === 'grade'
        ? { defaultGradePromptId: templateId }
        : { defaultExtractPromptId: templateId },
    );
  };

  const currentHighRes = Boolean(me?.prefs.defaultHighRes);
  const currentSolveBeforeGrade = Boolean(me?.prefs.defaultSolveBeforeGrade);
  const currentRecheckSmart = me?.prefs.defaultRecheckMode === 'smart';

  const activeGradingPresetId = useMemo(() => {
    for (const preset of GRADING_PRESETS) {
      if (
        preset.patch.defaultHighRes === currentHighRes &&
        preset.patch.defaultSolveBeforeGrade === currentSolveBeforeGrade &&
        (preset.patch.defaultRecheckMode === 'smart') === currentRecheckSmart
      ) {
        return preset.id;
      }
    }
    return null;
  }, [currentHighRes, currentSolveBeforeGrade, currentRecheckSmart]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 py-8 sm:px-8">
        <header>
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            教学偏好
          </h1>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            批改风格、评语口径与账号安全；AI 引擎由学校管理员统一接入与维护。
          </p>
        </header>

        {/* 全校 AI 阅卷服务状态（只读） */}
        <div
          data-testid="ai-service-status"
          className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y border-[var(--border-default)] py-3"
        >
          <p
            className={cn(
              'inline-flex items-center gap-2 text-xs leading-relaxed',
              hasUsableEngine ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink-muted)]',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                providersQuery.isLoading
                  ? 'bg-[var(--border-strong)]'
                  : hasUsableEngine
                    ? 'bg-[var(--verdict-correct)]'
                    : 'bg-[var(--verdict-review)]',
              )}
            />
            {providersQuery.isLoading
              ? '正在检测全校 AI 阅卷服务…'
              : providersQuery.isError
                ? '暂时无法获取 AI 阅卷服务状态，请稍后刷新'
                : hasUsableEngine
                  ? 'AI 阅卷服务已就绪 · 由学校管理员统一接入与维护'
                  : '当前尚未配置全校 AI 引擎，请联系管理员在管理后台接入'}
          </p>
          {isAdmin && (
            <Link
              to="/admin/engines"
              className="inline-flex items-center gap-1 rounded-[3px] text-xs font-medium text-[var(--brand-ink)] underline-offset-2 hover:underline"
            >
              前往管理后台配置 AI 引擎
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>

        {/* 默认批改风格与严谨度 */}
        <section className="mt-8 space-y-4" aria-labelledby={`${presetGroupId}-heading`}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2
                id={`${presetGroupId}-heading`}
                className="font-display text-base font-semibold text-[var(--ink-primary)]"
              >
                默认批改风格与严谨度
              </h2>
              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                按日常作业或正式考试一键切换，下方精细项会同步更新。
              </p>
            </div>
            {activeGradingPresetId === null && <Badge tone="neutral">当前为自定义组合</Badge>}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {GRADING_PRESETS.map((preset) => {
              const Icon = preset.icon;
              const selected = activeGradingPresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={updatePrefsMutation.isPending}
                  onClick={() => updatePrefsMutation.mutate(preset.patch)}
                  className={cn(
                    'flex flex-col justify-between gap-3 rounded-[6px] border p-4 text-left transition-[border-color,background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 disabled:opacity-60 cursor-pointer',
                    selected
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)]/55 ring-1 ring-[var(--brand)]/15'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]/70',
                  )}
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2">
                        <span
                          className={cn(
                            'flex h-7 w-7 items-center justify-center rounded-[4px] border',
                            selected
                              ? 'border-[var(--brand-border)] bg-[var(--bg-surface)] text-[var(--brand)]'
                              : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
                          )}
                        >
                          <Icon className="h-3.5 w-3.5" />
                        </span>
                        <span className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                          {preset.title}
                        </span>
                      </span>
                      {selected ? (
                        <span
                          aria-label="已选中"
                          className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--brand)] text-white"
                        >
                          <Check className="h-3 w-3 stroke-[2.8]" />
                        </span>
                      ) : (
                        <span className="rounded-[3px] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ink-muted)]">
                          {preset.tag}
                        </span>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                      {preset.description}
                    </p>
                  </div>
                  <p className="border-t border-[var(--border-default)] pt-2.5 text-[11px] text-[var(--ink-muted)]">
                    {preset.summary}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="divide-y divide-[var(--border-default)] border-y border-[var(--border-default)]">
            <label className="flex cursor-pointer select-none items-start justify-between gap-4 py-3.5">
              <span className="space-y-0.5">
                <span
                  id="prefs-high-res-label"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  高清原卷识别
                </span>
                <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                  看清连笔手写、小字批注与几何辅助线，批改耗时会略有增加。
                </span>
              </span>
              <Switch
                aria-labelledby="prefs-high-res-label"
                checked={currentHighRes}
                disabled={updatePrefsMutation.isPending}
                onCheckedChange={(v) => updatePrefsMutation.mutate({ defaultHighRes: Boolean(v) })}
                className="mt-0.5"
              />
            </label>

            <label className="flex cursor-pointer select-none items-start justify-between gap-4 py-3.5">
              <span className="space-y-0.5">
                <span
                  id="prefs-solve-label"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  无参考答案时先独立解题定标准
                </span>
                <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                  先独立求解并生成统一采分点，避免不同答卷的评分尺度前后漂移。
                </span>
              </span>
              <Switch
                aria-labelledby="prefs-solve-label"
                checked={currentSolveBeforeGrade}
                disabled={updatePrefsMutation.isPending}
                onCheckedChange={(v) =>
                  updatePrefsMutation.mutate({ defaultSolveBeforeGrade: Boolean(v) })
                }
                className="mt-0.5"
              />
            </label>

            <label className="flex cursor-pointer select-none items-start justify-between gap-4 py-3.5">
              <span className="space-y-0.5">
                <span
                  id="prefs-recheck-label"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  高分题与存疑题二次独立复核
                </span>
                <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                  对高分解答题与批改存疑题再做一次独立核查，减少漏判与误判。
                </span>
              </span>
              <Switch
                aria-labelledby="prefs-recheck-label"
                checked={currentRecheckSmart}
                disabled={updatePrefsMutation.isPending}
                onCheckedChange={(v) =>
                  updatePrefsMutation.mutate({ defaultRecheckMode: v ? 'smart' : 'off' })
                }
                className="mt-0.5"
              />
            </label>
          </div>
        </section>

        {/* 评语与批改口径模板 */}
        <section className="mt-10 border-t border-[var(--border-default)] pt-8">
          <PromptTemplatesSection
            me={me}
            onSetDefault={handleSetDefaultPrompt}
            prefsPending={updatePrefsMutation.isPending}
          />
        </section>

        {/* 账号安全 */}
        <section className="mt-10 border-t border-[var(--border-default)] pt-8">
          <div className="flex items-start gap-2">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />
            <div>
              <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                账号安全
              </h2>
              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                修改成功后当前浏览器保持登录，其他设备上的旧会话将立即失效（新密码至少 12 位）。
              </p>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (pwdLock.lockedRef.current || changePasswordMutation.isPending) return;
              const nextErrors: Partial<
                Record<'oldPassword' | 'nextPassword' | 'confirmPassword', string>
              > = {};
              if (!oldPassword) {
                nextErrors.oldPassword = '请输入当前原密码';
              }
              if (nextSelfPassword.length < 12) {
                nextErrors.nextPassword = '新密码长度至少需要 12 位';
              }
              if (nextSelfPassword !== confirmSelfPassword) {
                nextErrors.confirmPassword = '两次输入的新密码不一致';
              }
              setPasswordFieldErrors(nextErrors);
              if (nextErrors.oldPassword) {
                push(nextErrors.oldPassword, 'error');
                return;
              }
              if (nextErrors.nextPassword) {
                push(nextErrors.nextPassword, 'error');
                return;
              }
              if (nextErrors.confirmPassword) {
                push(nextErrors.confirmPassword, 'error');
                return;
              }
              pwdLock.trigger(() => changePasswordMutation.mutate());
            }}
            className="mt-4 max-w-xl space-y-4"
          >
            <Field
              id="self-old-password"
              label="当前密码"
              required
              error={passwordFieldErrors.oldPassword}
            >
              <Input
                type="password"
                autoComplete="current-password"
                disabled={changePasswordMutation.isPending || pwdLock.locked}
                value={oldPassword}
                onChange={(e) => {
                  setOldPassword(e.target.value);
                  if (passwordFieldErrors.oldPassword) {
                    setPasswordFieldErrors((prev) => ({ ...prev, oldPassword: undefined }));
                  }
                }}
                placeholder="当前登录密码"
              />
            </Field>
            <Field
              id="self-new-password"
              label="新密码（至少 12 位）"
              required
              error={passwordFieldErrors.nextPassword}
            >
              <Input
                type="password"
                autoComplete="new-password"
                disabled={changePasswordMutation.isPending || pwdLock.locked}
                value={nextSelfPassword}
                onChange={(e) => {
                  setNextSelfPassword(e.target.value);
                  if (passwordFieldErrors.nextPassword) {
                    setPasswordFieldErrors((prev) => ({ ...prev, nextPassword: undefined }));
                  }
                }}
                placeholder="至少 12 位"
              />
            </Field>
            <Field
              id="self-confirm-password"
              label="确认新密码"
              required
              error={
                passwordFieldErrors.confirmPassword ??
                (confirmSelfPassword && nextSelfPassword !== confirmSelfPassword
                  ? '两次输入的新密码不一致'
                  : undefined)
              }
            >
              <Input
                type="password"
                autoComplete="new-password"
                disabled={changePasswordMutation.isPending || pwdLock.locked}
                value={confirmSelfPassword}
                onChange={(e) => {
                  setConfirmSelfPassword(e.target.value);
                  if (passwordFieldErrors.confirmPassword) {
                    setPasswordFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                  }
                }}
                placeholder="再次输入新密码"
              />
            </Field>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] pt-4">
              <p className="inline-flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                建议使用字母、数字与符号组合，长度不少于 12 位
              </p>
              <Button
                type="submit"
                variant="primary"
                loading={changePasswordMutation.isPending || pwdLock.locked}
              >
                <KeyRound className="h-3.5 w-3.5" />
                更新我的密码
              </Button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
