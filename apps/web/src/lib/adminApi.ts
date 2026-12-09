import type { AdminClassSummary, AdminEngineSummary, AdminOverview } from '@hongbi/schema';
import { requestJson } from './api';

export type { AdminClassSummary, AdminEngineSummary, AdminOverview };

export const adminApi = {
  getOverview: () => requestJson<AdminOverview>('/admin/overview'),
  listClasses: () => requestJson<AdminClassSummary[]>('/admin/classes'),
  listEngines: () => requestJson<AdminEngineSummary[]>('/admin/engines'),
};

export const getOverview = () => adminApi.getOverview();
export const listClasses = () => adminApi.listClasses();
export const listEngines = () => adminApi.listEngines();
