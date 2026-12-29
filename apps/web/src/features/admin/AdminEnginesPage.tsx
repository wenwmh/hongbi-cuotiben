import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminEngineSummary, PricingCatalogSource } from '@hongbi/schema';
import {
  CheckCircle2,
  Coins,
  Cpu,
  Database,
  Edit3,
  Globe,
  Lock,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { adminApi } from '@/lib/adminApi';
import {
  API_PROTOCOL_LABELS,
  PRICING_CATALOG_SOURCE_LABELS,
  PRICING_CATALOG_SOURCE_OPTIONS,
} from '@/lib/providerPresets';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Select,
  Spinner,
  cn,
} from '@/components/ui/primitives';
import { Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { EngineFormModal } from '@/components/EngineFormModal';
import { useToast } from '@/app/providers';
import { IndexHealthPanel } from './IndexHealthPanel';

type ShareFilter = 'all' | 'shared' | 'private';
function formatCatalogTimestamp(iso?: string): string {
  if (!iso) return '未同步';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未知';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${min}`;
}

export function AdminEnginesPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [shareFilter, setShareFilter] = useState<ShareFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEngine, setEditingEngine] = useState<AdminEngineSummary | null>(null);

  // 定价目录同步条状态
  const [catalogConfigOpen, setCatalogConfigOpen] = useState(false);
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false);
  const [selectedCatalogSource, setSelectedCatalogSource] =
    useState<PricingCatalogSource>('models_dev');
  const [customCatalogUrl, setCustomCatalogUrl] = useState('');
  const [catalogConfigError, setCatalogConfigError] = useState<string>();

  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set());
  const [togglingIds, setTogglingIds] = useState<Set<string>>(() => new Set());
  const [locallyStaleIds, setLocallyStaleIds] = useState<Set<string>>(() => new Set());
  const [testResults, setTestResults] = useState<
    Record<
      string,
      {
        ok: boolean;
        textOk: boolean;
        visionOk?: boolean;
        visionError?: string | null;
        testedAt?: string;
        durationMs: number;
        at: string;
      }
    >
  >({});

  const [deletingEngine, setDeletingEngine] = useState<AdminEngineSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const enginesQuery = useQuery({
    queryKey: ['admin', 'engines'],
    queryFn: adminApi.listEngines,
  });

  const catalogQuery = useQuery({
    queryKey: ['model-catalog'],
    queryFn: () => api.getModelCatalog(),
    staleTime: 5 * 60 * 1000,
  });

  useEffect(() => {
    if (!catalogQuery.data) return;
    setSelectedCatalogSource(catalogQuery.data.source);
    if (catalogQuery.data.source === 'custom' && catalogQuery.data.sourceUrl) {
      setCustomCatalogUrl(catalogQuery.data.sourceUrl);
    }
  }, [catalogQuery.data]);

  const openCreateModal = () => {
    setEditingEngine(null);
    setModalOpen(true);
  };

  useEffect(() => {
    if (searchParams.get('action') === 'create') {
      openCreateModal();
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const openEditModal = (eng: AdminEngineSummary) => {
    setEditingEngine(eng);
    setModalOpen(true);
  };

  const invalidateAdminEngineCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'engines'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    void queryClient.invalidateQueries({ queryKey: ['providers'] });
  };

  const syncCatalogMutation = useMutation({
    mutationFn: (payload: { source: PricingCatalogSource; customUrl?: string }) =>
      adminApi.syncModelCatalog(payload),
    onSuccess: (summary) => {
      setCatalogConfigError(undefined);
      setCatalogConfigOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
      const label = PRICING_CATALOG_SOURCE_LABELS[summary.source] ?? summary.source;
      push(`定价目录同步完成（${label} · 收录 ${summary.modelCount} 个模型）`, 'success');
    },
    onError: (err) => {
      const msg = (err as Error).message;
      setCatalogConfigError(msg);
      push(`同步定价目录失败：${msg}`, 'error');
    },
  });

  const syncPricingMutation = useMutation({
    mutationFn: (onlyZeroCost: boolean) => adminApi.syncEnginesPricing({ onlyZeroCost }),
    onSuccess: (res, onlyZeroCost) => {
      setRefreshMenuOpen(false);
      invalidateAdminEngineCaches();
      const scope = onlyZeroCost ? '零单价引擎' : '全站引擎';
      if (res.checked === 0) {
        push(`当前没有需要刷新的${scope}`, 'info');
        return;
      }
      const unmatchedNote =
        res.unmatched.length > 0 ? `，${res.unmatched.length} 个未命中目录` : '';
      push(
        `已完成${scope}单价刷新：更新 ${res.updated} / ${res.checked} 个引擎${unmatchedNote}`,
        res.updated > 0 ? 'success' : 'info',
      );
    },
    onError: (err) => push(`刷新引擎单价失败：${(err as Error).message}`, 'error'),
  });

  const triggerCatalogSync = (source: PricingCatalogSource, url: string) => {
    setCatalogConfigError(undefined);
    if (source === 'custom') {
      const trimmed = url.trim();
      if (!trimmed) {
        setCatalogConfigOpen(true);
        setCatalogConfigError('请填写自定义定价 JSON 地址（如 https://你的中转站/api/pricing）');
        return;
      }
      try {
        new URL(trimmed);
      } catch {
        setCatalogConfigOpen(true);
        setCatalogConfigError('请输入合法的 http:// 或 https:// 地址');
        return;
      }
      syncCatalogMutation.mutate({ source: 'custom', customUrl: trimmed });
      return;
    }
    syncCatalogMutation.mutate({ source });
  };

  const toggleShareMutation = useMutation({
    mutationFn: async ({ id, shared }: { id: string; shared: boolean }) => {
      setTogglingIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      return api.updateProvider(id, { shared });
    },
    onSuccess: (_res, vars) => {
      invalidateAdminEngineCaches();
      push(vars.shared ? '已设为全校共享，所有教师开箱即用' : '已切换为仅创建者私有', 'success');
    },
    onError: (err) => push(`切换共享状态失败：${(err as Error).message}`, 'error'),
    onSettled: (_data, _err, vars) => {
      setTogglingIds((prev) => {
        if (!prev.has(vars.id)) return prev;
        const next = new Set(prev);
        next.delete(vars.id);
        return next;
      });
    },
  });

  const testMutation = useMutation({
    mutationFn: async (id: string) => {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      const started = performance.now();
      const res = await api.testProvider(id, { verifyVision: true });
      return { id, res, durationMs: Math.round(performance.now() - started) };
    },
    onSuccess: ({ id, res, durationMs }) => {
      const textOk = res.textOk ?? res.ok;
      const visionOk = res.visionOk;
      setLocallyStaleIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: res.ok,
          textOk,
          visionOk,
          visionError: res.visionError ?? null,
          testedAt: res.testedAt,
          durationMs,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        },
      }));
      // 立即同步缓存中的探测字段，这样后续来自其他标签页的刷新若带回 probeStale=true 可无延迟生效
      queryClient.setQueryData<AdminEngineSummary[]>(['admin', 'engines'], (prev) =>
        prev
          ? prev.map((e) =>
              e.id === id
                ? {
                    ...e,
                    lastTestStatus: !textOk
                      ? 'failed'
                      : visionOk === false
                        ? 'vision_failed'
                        : 'ok',
                    lastTestedAt: res.testedAt ?? e.lastTestedAt ?? new Date().toISOString(),
                    visionVerified: visionOk === true,
                    visionTestedAt:
                      visionOk !== undefined
                        ? (res.testedAt ?? new Date().toISOString())
                        : e.visionTestedAt,
                    probeStale: res.probeStale ?? false,
                  }
                : e,
            )
          : prev,
      );
      invalidateAdminEngineCaches();
      if (!textOk) {
        push('文本连通测试失败，请检查服务地址、模型标识或访问密钥', 'error');
      } else if (visionOk === false) {
        push(
          `文本连通正常（${durationMs} ms），但视觉读图验证未通过${res.visionError ? `：${res.visionError}` : ''}`,
          'error',
        );
      } else if (visionOk === true) {
        push(`连通与视觉读图测试通过（${durationMs} ms），可用于整卷阅卷`, 'success');
      } else {
        push(`连通性测试通过（${durationMs} ms），批改模型可正常响应`, 'success');
      }
    },
    onError: (err, id) => {
      setLocallyStaleIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          textOk: false,
          visionOk: undefined,
          visionError: null,
          durationMs: 0,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        },
      }));
      invalidateAdminEngineCaches();
      push(`连通测试失败：${(err as Error).message}`, 'error');
    },
    onSettled: (_data, _err, id) => {
      setTestingIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteProvider(id),
    onSuccess: () => {
      setDeletingEngine(null);
      setDeleteError(undefined);
      invalidateAdminEngineCaches();
      push('AI 引擎已删除', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const engines = enginesQuery.data ?? [];
  const counts = useMemo(() => {
    let shared = 0;
    let priv = 0;
    for (const e of engines) {
      if (e.shared) shared += 1;
      else priv += 1;
    }
    return { all: engines.length, shared, private: priv };
  }, [engines]);

  const filteredEngines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return engines.filter((e) => {
      if (shareFilter === 'shared' && !e.shared) return false;
      if (shareFilter === 'private' && e.shared) return false;
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q) ||
        e.model.toLowerCase().includes(q) ||
        e.baseUrl.toLowerCase().includes(q) ||
        (e.ownerUsername ?? '').toLowerCase().includes(q)
      );
    });
  }, [engines, shareFilter, searchQuery]);

  const catalog = catalogQuery.data;
  const catalogSourceLabel = catalog
    ? catalog.fallbackUsed
      ? '内置目录（待同步）'
      : PRICING_CATALOG_SOURCE_LABELS[catalog.source] ?? catalog.source
    : 'models.dev';

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 sm:px-6 lg:px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-[var(--ink-primary)]">
            AI 引擎中心
          </h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            集中接入并治理全校批改模型与服务地址；开启「全校共享」后，教师无需自行配置密钥即可开箱即用
          </p>
        </div>
        <Button variant="primary" onClick={openCreateModal}>
          <Plus className="h-4 w-4" />
          接入 AI 引擎
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto px-3 sm:px-6 lg:px-7 py-6">
        <div className="mx-auto w-full max-w-6xl space-y-5">
          <IndexHealthPanel />
          {/* 模型定价目录轻工具条 */}
          <section
            aria-label="模型定价目录"
            data-testid="pricing-catalog-bar"
            className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-primary)]">
                  <Database className="h-3.5 w-3.5 text-[var(--brand)]" />
                  定价目录
                </span>
                <span className="text-[var(--border-strong)]">·</span>
                <span className="text-[var(--ink-secondary)]">来源 {catalogSourceLabel}</span>
                <span className="text-[var(--border-strong)]">·</span>
                <span className="font-mono-data text-[var(--ink-secondary)]">
                  {catalog ? `收录 ${catalog.modelCount} 个模型` : '加载中…'}
                </span>
                {catalog && (
                  <>
                    <span className="text-[var(--border-strong)]">·</span>
                    <span className="font-mono-data text-[var(--ink-muted)]">
                      更新于 {formatCatalogTimestamp(catalog.updatedAt)}
                    </span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={catalogConfigOpen}
                  onClick={() => {
                    setCatalogConfigOpen((v) => !v);
                    setRefreshMenuOpen(false);
                    setCatalogConfigError(undefined);
                  }}
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  配置来源
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={syncCatalogMutation.isPending}
                  onClick={() => triggerCatalogSync(selectedCatalogSource, customCatalogUrl)}
                >
                  {!syncCatalogMutation.isPending && <RefreshCw className="h-3.5 w-3.5" />}
                  立即同步
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-expanded={refreshMenuOpen}
                  loading={syncPricingMutation.isPending}
                  onClick={() => {
                    setRefreshMenuOpen((v) => !v);
                    setCatalogConfigOpen(false);
                  }}
                >
                  {!syncPricingMutation.isPending && <Coins className="h-3.5 w-3.5" />}
                  刷新引擎单价
                </Button>
              </div>
            </div>

            {catalogConfigOpen && (
              <div className="space-y-2.5 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-3">
                <div className="flex flex-wrap items-end gap-2.5">
                  <div className="min-w-[240px] flex-1 space-y-1">
                    <label className="block text-[11px] font-medium text-[var(--ink-secondary)]">
                      公开定价目录来源
                    </label>
                    <Select
                      aria-label="定价目录来源"
                      size="sm"
                      value={selectedCatalogSource}
                      onValueChange={(val) => {
                        setSelectedCatalogSource(val as PricingCatalogSource);
                        setCatalogConfigError(undefined);
                      }}
                    >
                      {PRICING_CATALOG_SOURCE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  </div>

                  {selectedCatalogSource === 'custom' && (
                    <div className="min-w-[260px] flex-[1.4] space-y-1">
                      <label
                        htmlFor="catalog-custom-url"
                        className="block text-[11px] font-medium text-[var(--ink-secondary)]"
                      >
                        自定义 JSON 地址
                      </label>
                      <Input
                        id="catalog-custom-url"
                        value={customCatalogUrl}
                        onChange={(e) => {
                          setCustomCatalogUrl(e.target.value);
                          setCatalogConfigError(undefined);
                        }}
                        placeholder="https://你的中转站/api/pricing"
                        className="h-8 font-mono-data text-xs"
                      />
                    </div>
                  )}

                  <Button
                    size="sm"
                    variant="primary"
                    loading={syncCatalogMutation.isPending}
                    onClick={() => triggerCatalogSync(selectedCatalogSource, customCatalogUrl)}
                  >
                    保存并同步
                  </Button>
                </div>

                {catalogConfigError && (
                  <p role="alert" className="text-xs text-[var(--verdict-wrong)]">
                    {catalogConfigError}
                  </p>
                )}
              </div>
            )}

            {refreshMenuOpen && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs">
                <span className="text-[var(--ink-secondary)]">
                  按当前已缓存目录批量匹配并更新全站 AI 引擎单价：
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={syncPricingMutation.isPending}
                    onClick={() => syncPricingMutation.mutate(true)}
                  >
                    仅补全单价为 0 的引擎
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={syncPricingMutation.isPending}
                    onClick={() => syncPricingMutation.mutate(false)}
                  >
                    覆盖刷新全部可匹配引擎
                  </Button>
                </div>
              </div>
            )}
          </section>

          {/* 筛选与搜索栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl<ShareFilter>
              aria-label="共享状态筛选"
              size="sm"
              value={shareFilter}
              onValueChange={setShareFilter}
              options={[
                { value: 'all', label: `全部引擎 (${counts.all})` },
                { value: 'shared', label: `全校共享 (${counts.shared})` },
                { value: 'private', label: `私有引擎 (${counts.private})` },
              ]}
            />

            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                aria-label="搜索 AI 引擎"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索引擎名称、批改模型或所属账号…"
                className="h-9 pl-9 pr-8 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空引擎搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {enginesQuery.isLoading ? (
            <Card className="flex items-center justify-center py-16 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              正在加载全站 AI 引擎列表…
            </Card>
          ) : enginesQuery.isError ? (
            <EmptyState
              icon={<Cpu className="h-6 w-6 text-[var(--verdict-wrong)]" />}
              title="加载 AI 引擎失败"
              description={(enginesQuery.error as Error).message}
              action={
                <Button variant="secondary" onClick={() => void enginesQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : engines.length === 0 ? (
            <EmptyState
              icon={<Cpu className="h-7 w-7 text-[var(--brand)]/80" />}
              title="尚未接入任何 AI 引擎"
              description="接入支持视觉理解的批改模型并开启「全校共享」，全校教师即可立即开始整卷阅卷与试卷提取。"
              action={
                <Button variant="primary" onClick={openCreateModal}>
                  <Plus className="h-4 w-4" />
                  接入首个 AI 引擎
                </Button>
              }
            />
          ) : filteredEngines.length === 0 ? (
            <EmptyState
              icon={<Search className="h-6 w-6 text-[var(--ink-muted)]" />}
              title="没有匹配的 AI 引擎"
              description="请尝试切换共享状态筛选或调整搜索关键词。"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setShareFilter('all');
                    setSearchQuery('');
                  }}
                >
                  重置筛选
                </Button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {filteredEngines.map((eng) => {
                const result = testResults[eng.id];
                const isToggling = togglingIds.has(eng.id);
                const isTesting = testingIds.has(eng.id);
                // 若后端明确标记 probeStale=true（例如另一管理员/标签页修改了配置），优先服从服务端过期态
                const serverReportedStale =
                  eng.probeStale === true &&
                  (!result?.testedAt ||
                    !eng.lastTestedAt ||
                    eng.lastTestedAt === result.testedAt ||
                    eng.lastTestedAt > result.testedAt);
                const isStale = Boolean(locallyStaleIds.has(eng.id) || serverReportedStale);
                const effectiveTextStatus: 'ok' | 'failed' | 'untested' = isStale
                  ? 'untested'
                  : result
                    ? result.textOk
                      ? 'ok'
                      : 'failed'
                    : eng.lastTestStatus === 'ok' || eng.lastTestStatus === 'vision_failed'
                      ? 'ok'
                      : eng.lastTestStatus === 'failed'
                        ? 'failed'
                        : 'untested';
                const hasServerVisionProbe =
                  eng.visionVerified === true ||
                  eng.lastTestStatus === 'vision_failed' ||
                  Boolean(eng.visionTestedAt);
                const effectiveVisionVerified: boolean | null = isStale
                  ? null
                  : result
                    ? result.textOk && result.visionOk !== undefined
                      ? result.visionOk
                      : null
                    : eng.visionVerified === true
                      ? true
                      : hasServerVisionProbe && eng.visionVerified === false
                        ? false
                        : null;
                const isNeverTested =
                  !isStale &&
                  effectiveTextStatus === 'untested' &&
                  effectiveVisionVerified === null &&
                  !eng.lastTestedAt &&
                  !eng.visionTestedAt;
                return (
                  <Card key={eng.id} className="flex flex-col justify-between gap-4 p-5">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <h2 className="truncate font-display text-[15px] font-semibold text-[var(--ink-primary)]">
                            {eng.name}
                          </h2>
                          <p className="font-mono-data text-xs text-[var(--ink-secondary)]">
                            {eng.model}
                            <span className="mx-1.5 text-[var(--border-strong)]">·</span>
                            {API_PROTOCOL_LABELS[eng.api]}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {eng.shared ? (
                            <Badge tone="brand">
                              <Globe className="h-3 w-3" />
                              全校共享
                            </Badge>
                          ) : (
                            <Badge tone="neutral">
                              <Lock className="h-3 w-3" />
                              仅私有
                            </Badge>
                          )}
                          {isStale ? (
                            <Badge tone="review" data-slot="engine-probe-stale-badge">
                              配置已修改，需重新测试
                            </Badge>
                          ) : isNeverTested ? (
                            <Badge tone="neutral" data-slot="engine-untested-badge">
                              待测试
                            </Badge>
                          ) : (
                            <>
                              {effectiveTextStatus === 'ok' && (
                                <Badge tone="correct" data-slot="engine-text-ok-badge">
                                  文本连通
                                </Badge>
                              )}
                              {effectiveTextStatus === 'failed' && (
                                <Badge tone="wrong" data-slot="engine-text-fail-badge">
                                  连通失败
                                </Badge>
                              )}
                              {effectiveVisionVerified === true && (
                                <Badge tone="correct" data-slot="engine-vision-ok-badge">
                                  视觉读图已验证
                                </Badge>
                              )}
                              {effectiveVisionVerified === false && (
                                <Badge tone="wrong" data-slot="engine-vision-fail-badge">
                                  未支持视觉
                                </Badge>
                              )}
                            </>
                          )}
                          {eng.thinking && eng.thinking !== 'off' && (
                            <Badge tone="review">推理: {eng.thinking}</Badge>
                          )}
                          {eng.hasApiKey && (
                            <Badge tone="neutral">
                              <CheckCircle2 className="h-3 w-3 text-[var(--verdict-correct)]" />
                              密钥已加密
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="space-y-1.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-[11px] text-[var(--ink-secondary)]">
                        <p className="flex items-center gap-1.5">
                          <UserIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                          <span className="text-[var(--ink-muted)]">所属账号：</span>
                          <span className="font-medium text-[var(--ink-primary)]">
                            {eng.ownerUsername || '未关联账号'}
                          </span>
                        </p>
                        <p className="truncate font-mono-data" title={eng.baseUrl}>
                          <span className="font-sans text-[var(--ink-muted)]">服务地址：</span>
                          {eng.baseUrl}
                        </p>
                        <p className="font-mono-data">
                          <span className="font-sans text-[var(--ink-muted)]">
                            计费单价（$/1M Token）：
                          </span>
                          输入 ${eng.inputCost} / 输出 ${eng.outputCost}
                        </p>
                        {eng.embeddingModel && (
                          <p className="truncate font-mono-data">
                            <span className="font-sans text-[var(--ink-muted)]">向量模型：</span>
                            {eng.embeddingModel}
                          </p>
                        )}
                      </div>

                      {result && !isStale && (
                        <div
                          className={cn(
                            'inline-flex flex-wrap items-center gap-2 rounded-[4px] border px-2.5 py-1 font-mono-data text-[11px]',
                            result.textOk && result.visionOk !== false
                              ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                              : result.textOk && result.visionOk === false
                                ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)]'
                                : 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
                          )}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                          最近测试（{result.at}）：
                          {!result.textOk
                            ? '连通失败'
                            : result.visionOk === true
                              ? `连通正常 · 视觉读图已验证 · ${result.durationMs} ms`
                              : result.visionOk === false
                                ? `文本连通正常 · 未支持视觉${result.visionError ? `（${result.visionError}）` : ''}`
                                : `连通正常 · ${result.durationMs} ms`}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3">
                      <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
                        <Switch
                          aria-label={`切换 ${eng.name} 全校共享`}
                          checked={eng.shared}
                          disabled={isToggling}
                          onCheckedChange={(checked) =>
                            toggleShareMutation.mutate({ id: eng.id, shared: Boolean(checked) })
                          }
                        />
                        <span>全校共享</span>
                      </label>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={isTesting}
                          disabled={isTesting}
                          onClick={() => testMutation.mutate(eng.id)}
                        >
                          <PlugZap className="h-3.5 w-3.5" />
                          连通测试
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => openEditModal(eng)}>
                          <Edit3 className="h-3.5 w-3.5" />
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-[var(--verdict-wrong)]"
                          onClick={() => {
                            setDeleteError(undefined);
                            setDeletingEngine(eng);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          删除
                        </Button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 共享 AI 引擎接入 / 编辑弹窗 */}
      <EngineFormModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        editingEngine={editingEngine}
        isAdmin
        defaultShared
        onSaved={(saved, isEdit, configChanged) => {
          if (isEdit && configChanged) {
            setLocallyStaleIds((prev) => {
              const next = new Set(prev);
              next.add(saved.id);
              return next;
            });
            setTestResults((prev) => {
              if (!(saved.id in prev)) return prev;
              const next = { ...prev };
              delete next[saved.id];
              return next;
            });
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(deletingEngine)}
        onOpenChange={(v) => {
          if (!v && (deleteMutation.isPending || deleteLock.locked)) return;
          if (!v) {
            setDeletingEngine(null);
            setDeleteError(undefined);
          }
        }}
        title={`确认删除 AI 引擎「${deletingEngine?.name ?? ''}」？`}
        description="删除后无法恢复；引用此引擎的阅卷任务需要切换其他可用批改模型。"
        confirmLabel="确认删除"
        loading={deleteMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deletingEngine) return;
          setDeleteError(undefined);
          deleteLock.trigger(() => deleteMutation.mutate(deletingEngine.id));
        }}
      />
    </div>
  );
}
