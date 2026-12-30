import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PromptScope } from '@hongbi/schema';
import { ArrowRight, Check } from 'lucide-react';
import { api, type PrefsPatchInput } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { Button, cn } from '@/components/ui/primitives';
import { Switch } from '@/components/ui/controls';
import { PromptTemplatesSection } from './PromptTemplatesSection';

const GRADING_PRESETS = [
  {
    id: 'light',
    title: '轻快作业',
    summary: '常规读图，评分后独立复核',
    patch: {
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'smart' as const,
    },
  },
  {
    id: 'balanced',
    title: '标准均衡',
    summary: '高清读图，评分后独立复核',
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'smart' as const,
    },
  },
  {
    id: 'rigorous',
    title: '大考严谨',
    summary: '高清读图，先解后评并复核',
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: true,
      defaultRecheckMode: 'smart' as const,
    },
  },
] as const;

export function SettingsPage() {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<PromptScope>('grade');
  const lock = useSubmitLock();
  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 60_000 });
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: api.listProviders });

  const me = meQuery.data;
  const isAdmin = me?.role === 'admin';
  const usableEngines = (providersQuery.data ?? []).filter(
    (p) => p.shared || (me ? p.ownerId === me.id : false),
  );
  const hasUsableEngine = usableEngines.length > 0;
  const hasExplicitlyVerifiedVision = usableEngines.some(
    (p) =>
      p.visionVerified === true &&
      !p.probeStale &&
      p.lastTestStatus !== 'failed' &&
      p.lastTestStatus !== 'vision_failed',
  );
  const hasLegacyReadyEngine = usableEngines.some(
    (p) =>
      p.lastTestStatus === undefined &&
      p.visionVerified === undefined &&
      p.probeStale === undefined,
  );
  const hasUntestedEngine = usableEngines.some(
    (p) =>
      !p.probeStale &&
      (p.lastTestStatus == null || p.lastTestStatus === 'untested') &&
      !p.visionTestedAt,
  );
  const allUsableStale =
    hasUsableEngine && usableEngines.every((p) => p.probeStale === true);
  const engineStatusKind:
    | 'loading'
    | 'error'
    | 'none'
    | 'vision_ready'
    | 'ready'
    | 'untested'
    | 'stale'
    | 'unverified_or_failed' = providersQuery.isLoading
    ? 'loading'
    : providersQuery.isError
      ? 'error'
      : !hasUsableEngine
        ? 'none'
        : hasExplicitlyVerifiedVision
          ? 'vision_ready'
          : hasLegacyReadyEngine
            ? 'ready'
            : allUsableStale
              ? 'stale'
              : hasUntestedEngine
                ? 'untested'
                : 'unverified_or_failed';
  const updatePrefsMutation = useMutation({
    mutationFn: (body: PrefsPatchInput) => api.updatePrefs(body),
    onSuccess: (updated) => {
      queryClient.setQueryData(['me'], updated);
    },
    onSettled: lock.release,
  });
  const pending = lock.locked || updatePrefsMutation.isPending;
  const save = (patch: PrefsPatchInput) => lock.trigger(() => updatePrefsMutation.mutate(patch));

  const handleSetDefaultPrompt = (scope: PromptScope, templateId: string) => {
    save(scope === 'grade' ? { defaultGradePromptId: templateId } : { defaultExtractPromptId: templateId });
  };

  const currentHighRes = Boolean(me?.prefs.defaultHighRes);
  const currentSolveBeforeGrade = Boolean(me?.prefs.defaultSolveBeforeGrade);
  const currentRecheckSmart = me?.prefs.defaultRecheckMode === 'smart';

  const activePreset = GRADING_PRESETS.find(
    ({ patch }) =>
      patch.defaultHighRes === currentHighRes &&
      patch.defaultSolveBeforeGrade === currentSolveBeforeGrade &&
      (patch.defaultRecheckMode === 'smart') === currentRecheckSmart,
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[820px] px-3 py-5 sm:px-8 sm:py-8">
        <header className="mb-5 px-1">
          <div className="flex items-center justify-between gap-2">
            <h1 className="font-display text-[22px] font-semibold tracking-tight">教学偏好</h1>
            <span role="status" className="text-xs text-[var(--brand-ink)]">
              {pending ? '正在保存…' : updatePrefsMutation.isSuccess ? '已保存' : ''}
            </span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            {scope === 'grade'
              ? '新建阅卷和作业时自动沿用。临时调整可在创建时填写，只对当次生效。'
              : '新建试卷时默认按以下要求提取题目。导入时可以单独更换。'}
          </p>
          {updatePrefsMutation.isError && (
            <div role="alert" className="mt-2 flex items-center gap-3 text-sm text-[var(--verdict-wrong)]">
              这次更改未保存，仍显示上次的设置。
              <Button variant="secondary" size="sm" onClick={() => save(updatePrefsMutation.variables)}>
                重试
              </Button>
            </div>
          )}
        </header>
        <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 sm:px-7">
          <PromptTemplatesSection
            me={me}
            activeScope={scope}
            setActiveScope={setScope}
            onSetDefault={handleSetDefaultPrompt}
            prefsPending={pending}
          />
          {scope === 'grade' && (
            <section aria-label="读图与复核" className="border-t border-[var(--border-default)] pt-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-base font-semibold">读图与复核</h2>
                {!activePreset && (
                  <span className="text-xs text-[var(--ink-secondary)]">当前为自定义组合</span>
                )}
              </div>
              <div className="mb-2 grid gap-2 sm:grid-cols-3">
                {GRADING_PRESETS.map((preset) => {
                  const selected = activePreset === preset;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={pending}
                      onClick={() => save(preset.patch)}
                      className={cn(
                        'flex min-h-11 cursor-pointer items-center gap-2 rounded-[4px] border px-3 py-2.5 text-left transition-colors duration-150 motion-reduce:transition-none sm:flex-col sm:items-start sm:gap-1',
                        selected
                          ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                          : 'border-[var(--border-default)] hover:bg-[var(--bg-subtle)]',
                      )}
                    >
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-sm font-semibold">
                        {preset.title}
                        {selected && <Check aria-hidden className="h-4 w-4" />}
                      </span>
                      <span className="text-xs leading-relaxed text-[var(--ink-secondary)] max-sm:ml-auto">
                        {preset.summary}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="divide-y divide-[var(--border-default)]">
                <label className="flex cursor-pointer select-none items-center justify-between gap-4 py-3.5">
                  <span className="space-y-0.5">
                    <span
                      id="prefs-high-res-label"
                      className="block text-[13px] font-medium text-[var(--ink-primary)]"
                    >
                      高清原卷识别
                    </span>
                    <span className="block text-xs leading-relaxed text-[var(--ink-secondary)]">
                      便于辨认小字、连笔和辅助线，批改稍慢。
                    </span>
                  </span>
                  <Switch
                    aria-labelledby="prefs-high-res-label"
                    checked={currentHighRes}
                    disabled={pending}
                    onCheckedChange={(v) => save({ defaultHighRes: Boolean(v) })}
                    className="mt-0.5"
                  />
                </label>

                <label className="flex cursor-pointer select-none items-center justify-between gap-4 py-3.5">
                  <span className="space-y-0.5">
                    <span
                      id="prefs-solve-label"
                      className="block text-[13px] font-medium text-[var(--ink-primary)]"
                    >
                      无参考答案时先独立解题定标准
                    </span>
                    <span className="block text-xs leading-relaxed text-[var(--ink-secondary)]">
                      先确定统一的采分点，再逐份评分。
                    </span>
                  </span>
                  <Switch
                    aria-labelledby="prefs-solve-label"
                    checked={currentSolveBeforeGrade}
                    disabled={pending}
                    onCheckedChange={(v) => save({ defaultSolveBeforeGrade: Boolean(v) })}
                    className="mt-0.5"
                  />
                </label>

                <label className="flex cursor-pointer select-none items-center justify-between gap-4 py-3.5">
                  <span className="space-y-0.5">
                    <span
                      id="prefs-recheck-label"
                      className="block text-[13px] font-medium text-[var(--ink-primary)]"
                    >
                      自动独立复核
                    </span>
                    <span className="block text-xs leading-relaxed text-[var(--ink-secondary)]">
                      标准答案明确命中的客观题自动核验，其余题目独立读卷，有分歧时交给你判断。
                    </span>
                  </span>
                  <Switch
                    aria-labelledby="prefs-recheck-label"
                    checked={currentRecheckSmart}
                    disabled={pending}
                    onCheckedChange={(v) => save({ defaultRecheckMode: v ? 'smart' : 'off' })}
                    className="mt-0.5"
                  />
                </label>
              </div>
            </section>
          )}
        </div>

        {/* 全校 AI 阅卷服务状态（只读） */}
        <div
          data-testid="ai-service-status"
          className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1"
        >
          <p
            className={cn(
              'inline-flex items-center gap-2 text-xs leading-relaxed',
              engineStatusKind === 'vision_ready' || engineStatusKind === 'ready'
                ? 'text-[var(--ink-secondary)]'
                : 'text-[var(--ink-muted)]',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                engineStatusKind === 'loading'
                  ? 'bg-[var(--border-strong)]'
                  : engineStatusKind === 'vision_ready' || engineStatusKind === 'ready'
                    ? 'bg-[var(--verdict-correct)]'
                    : engineStatusKind === 'unverified_or_failed'
                      ? 'bg-[var(--verdict-wrong)]'
                      : 'bg-[var(--verdict-review)]',
              )}
            />
            {engineStatusKind === 'loading'
              ? '正在检测全校 AI 阅卷服务…'
              : engineStatusKind === 'error'
                ? '暂时无法获取 AI 阅卷服务状态，请稍后刷新'
                : engineStatusKind === 'vision_ready'
                  ? 'AI 阅卷服务已就绪（视觉读图已验证）· 由学校管理员统一接入与维护'
                  : engineStatusKind === 'ready'
                    ? 'AI 阅卷服务已就绪 · 由学校管理员统一接入与维护'
                    : engineStatusKind === 'untested'
                      ? '已接入 AI 引擎，待管理员完成首次连通与视觉读图测试'
                      : engineStatusKind === 'stale'
                        ? 'AI 引擎配置已修改，需管理员重新测试验证后方可视为就绪'
                        : engineStatusKind === 'unverified_or_failed'
                          ? '当前 AI 引擎未通过视觉读图验证或连通异常，请联系管理员在管理后台检查'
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
      </div>
    </div>
  );
}
