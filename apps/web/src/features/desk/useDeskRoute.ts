import { useSearchParams } from 'react-router-dom';
import { parseEnumParam, parseIdParam, parseSearchParam, patchSearchParams } from '@/lib/urlState';

type ModeFilter = 'all' | 'assignment' | 'upload' | 'free';
type StatusFilter = 'all' | 'running' | 'review' | 'done' | 'failed';


const MODE_FILTERS: readonly ModeFilter[] = ['all', 'assignment', 'upload', 'free'];
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'running', 'review', 'done', 'failed'];
export function useDeskRoute() {
  const [searchParams, setSearchParams] = useSearchParams();
  const search = parseSearchParam(searchParams.get('q'));
  const filterClassId = parseIdParam(searchParams.get('classId')) ?? '';
  const modeFilter = parseEnumParam(searchParams.get('mode'), MODE_FILTERS, 'all');
  const statusFilter = parseEnumParam(searchParams.get('status'), STATUS_FILTERS, 'all');

  const setSearch = (val: string) => {
    patchSearchParams(setSearchParams, { q: val.trim() ? val : null });
  };
  const setFilterClassId = (next: string) => {
    patchSearchParams(setSearchParams, { classId: next || null });
  };
  const setModeFilter = (next: ModeFilter) => {
    patchSearchParams(setSearchParams, { mode: next === 'all' ? null : next });
  };
  const setStatusFilter = (next: StatusFilter) => {
    patchSearchParams(setSearchParams, { status: next === 'all' ? null : next });
  };

  return { searchParams, setSearchParams, search, filterClassId, modeFilter, statusFilter,
    setSearch, setFilterClassId, setModeFilter, setStatusFilter };
}

export type { StatusFilter };
