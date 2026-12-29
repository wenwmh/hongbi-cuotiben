import type {
  GenerationCoverage,
  AdminClassSummary,
  AdminEngineSummary,
  AdminOverview as OverviewBase,
  ModelCatalogSnapshot,
  SyncEnginesPricingInput,
  SyncEnginesPricingResponse,
  SyncModelCatalogInput,
} from '@hongbi/schema';
import { requestJson } from './api';

export type {
  AdminClassSummary,
  AdminEngineSummary,
  SyncEnginesPricingInput,
  SyncEnginesPricingResponse,
  SyncModelCatalogInput,
};

export type StageUsage = OverviewBase['usage'] & {
  cachedInputTokens: number;
  uncachedTokens: number;
  hasUnpriced: boolean;
  unpricedModels?: string[];
};

export type AdminOverview = Omit<OverviewBase, 'usage'> & {
  usage: OverviewBase['usage'] & Partial<StageUsage>;
  usageByStage?: Record<string, StageUsage>;
};

export interface StudentQuotaUsage {
  todayRequests: number;
  todayTokens: number;
  todayCostUsd: number;
  totalRequests: number;
  totalTokens: number;
  totalCostUsd: number;
}

export type ModelCatalogSyncSummary = Omit<ModelCatalogSnapshot, 'entries'>;

export interface SearchIndexHealth {
  generations?: GenerationCoverage[];
  basicAvailable: boolean;
  semanticTotal: number;
  semanticReady: number;
  pending: number;
  failed: number;
  failures: { reason: string; retryable: boolean; count: number }[];
}

export const adminApi = {
  storageOrphans: (dryRun = true) =>
    requestJson<{ dryRun: boolean; files: number; bytes: number; deleted: number }>('/admin/storage/orphans', {
      method: 'POST',
      body: JSON.stringify({ dryRun }),
    }),
  searchIndex: () => requestJson<SearchIndexHealth>('/admin/search-index'),
  retryIndex: () => requestJson<{ queued: number }>('/admin/search-index/retry', { method: 'POST' }),
  getOverview: () => requestJson<AdminOverview>('/admin/overview'),
  listClasses: () => requestJson<AdminClassSummary[]>('/admin/classes'),
  listEngines: () => requestJson<AdminEngineSummary[]>('/admin/engines'),
  syncModelCatalog: (body?: SyncModelCatalogInput) =>
    requestJson<ModelCatalogSyncSummary>('/admin/model-catalog/sync', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  syncEnginesPricing: (body?: SyncEnginesPricingInput) =>
    requestJson<SyncEnginesPricingResponse>('/admin/engines/sync-pricing', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
};

export const getOverview = () => adminApi.getOverview();
export const listClasses = () => adminApi.listClasses();
export const listEngines = () => adminApi.listEngines();
export const syncModelCatalog = (body?: SyncModelCatalogInput) => adminApi.syncModelCatalog(body);
export const syncEnginesPricing = (body?: SyncEnginesPricingInput) => adminApi.syncEnginesPricing(body);
