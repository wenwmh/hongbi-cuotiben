import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { sumPartsMaxScore } from '@hongbi/schema';
import { api, type EnrichedMistakeView } from '@/lib/api';
import type { AssembleCandidateItem } from '@/components/AssemblePaperModal';
import { useToast } from '@/app/providers';
import { chunkMistakeIds, useMistakeBulkDelete, type MistakeBulkTarget } from '../useMistakeBulkDelete';
import type { MistakeCluster } from '../clusters';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeSearch } from './useMistakeSearch';

export function useMistakeSelection({ filters, search }: {
  filters: ReturnType<typeof useMistakeFilters>;
  search: ReturnType<typeof useMistakeSearch>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const {
    favoriteOnly, activeSearchQuery, imageSearchState, setImageSearchState, selectedClassId,
    selectedTopicId, selectedStudentId,
  } = filters;
  const { isListLoading, isListError, renderedClusters } = search;
  const [assembleOpen, setAssembleOpen] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [bulkTopicId, setBulkTopicId] = useState('');
  const bulkMutation = useMutation({
    mutationFn: async (body: Parameters<typeof api.bulkMistakes>[0]) => {
      const chunks = chunkMistakeIds(body.ids);
      let updated = 0;
      for (const ids of chunks) {
        const res = await api.bulkMistakes({ ...body, ids });
        updated += res?.updated ?? ids.length;
      }
      return { updated };
    },
    onSuccess: (res, vars) => {
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of vars.ids) next.delete(id);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(`已批量更新 ${res.updated} 条错题记录`, 'success');
    },
    onError: (err) => {
      push((err as Error).message, 'error');
    },
  });

  const visibleCheckedClusters = useMemo(
    () =>
      renderedClusters.filter(
        (c) => c.memberIds.length > 0 && c.memberIds.every((id) => checkedIds.has(id)),
      ),
    [renderedClusters, checkedIds],
  );
  const visibleCheckedMemberIds = useMemo(
    () => visibleCheckedClusters.flatMap((c) => c.memberIds),
    [visibleCheckedClusters],
  );
  const visibleBulkTargets = useMemo<MistakeBulkTarget[]>(
    () =>
      renderedClusters.map((c) => ({
        key: c.key,
        title: c.primary.title,
        memberIds: c.memberIds,
        errorCount: c.errorCount,
      })),
    [renderedClusters],
  );
  const visibleCheckedTargets = useMemo<MistakeBulkTarget[]>(
    () =>
      visibleCheckedClusters.map((c) => ({
        key: c.key,
        title: c.primary.title,
        memberIds: c.memberIds,
        errorCount: c.errorCount,
      })),
    [visibleCheckedClusters],
  );
  const handleBulkRemovedIds = useCallback((deletedIds: string[]) => {
    const deletedSet = new Set(deletedIds);
    setImageSearchState((prev) =>
      prev ? { ...prev, items: prev.items.filter((m) => !deletedSet.has(m.id)) } : prev,
    );
    setCheckedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of deletedIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, []);

  const bulkDelete = useMistakeBulkDelete({
    visibleTargets: visibleBulkTargets,
    onRemovedIds: handleBulkRemovedIds,
  });

  // 班级/学生/专题/搜索/拍照搜题变化，或「收藏」放宽回全量时立即清空勾选并关闭批删确认框，防止跨筛选或筛选放宽导致共性簇静默膨胀（仅切排序或由全量收窄至收藏保留可见收敛）
  const mistakeScopeKey = `${selectedClassId ?? ''}|${selectedStudentId ?? ''}|${selectedTopicId ?? ''}|${activeSearchQuery}|${imageSearchState?.extractedQuery ?? ''}`;
  const prevFavoriteOnlyRef = useRef(favoriteOnly);

  useLayoutEffect(() => {
    setCheckedIds(new Set());
    bulkDelete.dismissDialog();
  }, [mistakeScopeKey, bulkDelete.dismissDialog]);

  useLayoutEffect(() => {
    const prevFavoriteOnly = prevFavoriteOnlyRef.current;
    prevFavoriteOnlyRef.current = favoriteOnly;
    if (prevFavoriteOnly !== favoriteOnly) {
      bulkDelete.dismissDialog();
      if (prevFavoriteOnly && !favoriteOnly) {
        setCheckedIds(new Set());
      }
    }
  }, [favoriteOnly, bulkDelete.dismissDialog]);

  // 列表稳定加载完成后清理已不可见或已膨胀为非全选簇的勾选 ID，杜绝任何跨筛选/后台刷新导致的误删范围扩大
  useEffect(() => {
    if (isListLoading || isListError) return;
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set<string>();
      for (const c of renderedClusters) {
        if (c.memberIds.length > 0 && c.memberIds.every((id) => prev.has(id))) {
          for (const id of c.memberIds) validIds.add(id);
        }
      }
      if (validIds.size === prev.size) {
        let same = true;
        for (const id of prev) {
          if (!validIds.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return validIds;
    });
  }, [isListLoading, isListError, renderedClusters]);

  const assembleCandidatesFromChecked = useMemo<AssembleCandidateItem[]>(() => {
    const seen = new Set<string>();
    const out: AssembleCandidateItem[] = [];
    for (const cluster of visibleCheckedClusters) {
      const qid =
        cluster.primary.questionId ??
        cluster.members.find((m) => Boolean(m.questionId))?.questionId ??
        null;
      if (!qid || seen.has(qid)) continue;
      seen.add(qid);
      const em = cluster.primary as EnrichedMistakeView;
      const partTotal = em.parts && em.parts.length > 0 ? sumPartsMaxScore(em.parts) : 0;
      out.push({
        questionId: qid,
        title: cluster.primary.title,
        stemLatex: cluster.primary.stemLatex,
        defaultMaxScore: partTotal > 0 ? partTotal : 5,
        parts: em.parts,
        figureKind: em.figureKind,
      });
    }
    return out;
  }, [visibleCheckedClusters]);

  const skippedWithoutQuestionIdCount = useMemo(
    () =>
      visibleCheckedClusters.filter(
        (cluster) =>
          !cluster.primary.questionId && !cluster.members.some((m) => Boolean(m.questionId)),
      ).length,
    [visibleCheckedClusters],
  );

  const toggleClusterChecked = (cluster: MistakeCluster, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const id of cluster.memberIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const c of renderedClusters) {
        for (const id of c.memberIds) {
          if (checked) next.add(id);
          else next.delete(id);
        }
      }
      return next;
    });
  };

  useEffect(() => {
    if (visibleCheckedMemberIds.length === 0 && bulkDelete.confirmTargets) {
      bulkDelete.dismissDialog();
    }
  }, [visibleCheckedMemberIds.length, bulkDelete]);

  return {
    assembleOpen, setAssembleOpen, checkedIds, setCheckedIds, bulkTopicId, setBulkTopicId,
    bulkMutation, visibleCheckedClusters, visibleCheckedMemberIds, visibleCheckedTargets,
    bulkDelete, assembleCandidatesFromChecked, skippedWithoutQuestionIdCount,
    toggleClusterChecked, toggleSelectAllVisible,
  };
}
