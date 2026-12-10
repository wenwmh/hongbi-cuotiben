import type {
  AdminClassSummary,
  AdminEngineSummary,
  AdminOverview,
  ModelCatalogSnapshot,
  SyncEnginesPricingInput,
  SyncEnginesPricingResponse,
  SyncModelCatalogInput,
} from '@hongbi/schema';
import { requestJson } from './api';

export type {
  AdminClassSummary,
  AdminEngineSummary,
  AdminOverview,
  SyncEnginesPricingInput,
  SyncEnginesPricingResponse,
  SyncModelCatalogInput,
};

export type ModelCatalogSyncSummary = Omit<ModelCatalogSnapshot, 'entries'>;

export const adminApi = {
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
