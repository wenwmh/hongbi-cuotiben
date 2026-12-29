import { useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useWorkbenchStore } from '@/lib/workbenchStore';
import { useToast } from '@/app/providers';
import { useDeskRoute } from '../../desk/useDeskRoute';
import { useDeskSnapshot } from '../../desk/useDeskSnapshot';

export function useDeskContext() {
  const navigate = useNavigate();
  const { searchParams, setSearchParams, search, filterClassId, modeFilter, statusFilter,
    setSearch, setFilterClassId, setModeFilter, setStatusFilter } = useDeskRoute();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { setupBannerDismissed, dismissSetupBanner } = useWorkbenchStore();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusedLink = useRef<HTMLAnchorElement | null>(null);
  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const me = meQuery.data;
  const viewer = { userId: me?.id, role: me?.role };
  const { batchesQuery, assignmentsQuery, classesQuery, papersQuery, unifiedRows } = useDeskSnapshot(me);

  return {
    navigate, searchParams, setSearchParams, search, filterClassId, modeFilter, statusFilter, setSearch,
    setFilterClassId, setModeFilter, setStatusFilter, queryClient, push, setupBannerDismissed,
    dismissSetupBanner, searchInputRef, focusedLink, me, viewer, batchesQuery, assignmentsQuery,
    classesQuery, papersQuery, unifiedRows,
  };
}
