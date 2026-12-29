import { isMistakeSnapshotStale } from '../../mistakes/useCorrectionSources';
import { useMemo, useState } from 'react';
import type { StudentMistakeView } from '@hongbi/schema';
import type { TodayReviewQueueItem } from '../mistakeLearningState';

export function useTodayReview(
  rawMistakes: StudentMistakeView[],
  todayReviewQueue: TodayReviewQueueItem[],
  pinnedDetail: StudentMistakeView | null,
  setPinnedDetail: (mistake: StudentMistakeView | null) => void,
  setMobileDetailOpen: (open: boolean) => void,
) {
  // 今日复习专注队列状态
  const [todayFocusSession, setTodayFocusSession] = useState<{
    ids: string[];
    reasons: Record<string, string>;
    index: number;
    skippedIds: string[];
  } | null>(null);

  // 今日复习专注队列实时映射（保留用户锁定顺序，同时同步最新状态）
  const todaySessionMistakes = useMemo(() => {
    if (!todayFocusSession) return [];
    const byId = new Map<string, StudentMistakeView>();
    for (const m of rawMistakes) byId.set(m.id, m);
    if (pinnedDetail) {
      const existing = byId.get(pinnedDetail.id);
      if (!existing || !isMistakeSnapshotStale(pinnedDetail, existing)) {
        byId.set(pinnedDetail.id, pinnedDetail);
      }
    }
    return todayFocusSession.ids
      .map((id) => byId.get(id))
      .filter((item): item is StudentMistakeView => Boolean(item));
  }, [todayFocusSession, rawMistakes, pinnedDetail]);

  const startTodayReviewQueue = () => {
    if (todayReviewQueue.length === 0) return;
    const reasons: Record<string, string> = {};
    for (const item of todayReviewQueue) {
      reasons[item.mistake.id] = item.reasonLabel;
    }
    setTodayFocusSession({
      ids: todayReviewQueue.map((item) => item.mistake.id),
      reasons,
      index: 0,
      skippedIds: [],
    });
    setPinnedDetail(null);
    setMobileDetailOpen(true);
  };

  const exitTodayReviewQueue = () => {
    setTodayFocusSession(null);
    setPinnedDetail(null);
    setMobileDetailOpen(false);
  };

  const advanceTodayReview = (skipCurrent: boolean) => {
    setTodayFocusSession((prev) => {
      if (!prev) return prev;
      const currentId = prev.ids[prev.index];
      const nextSkipped =
        skipCurrent && currentId && !prev.skippedIds.includes(currentId)
          ? [...prev.skippedIds, currentId]
          : prev.skippedIds;
      return {
        ...prev,
        index: prev.index + 1,
        skippedIds: nextSkipped,
      };
    });
    setPinnedDetail(null);
  };

  const reviewSkippedTodayItems = () => {
    setTodayFocusSession((prev) => {
      if (!prev || prev.skippedIds.length === 0) return prev;
      return {
        ...prev,
        ids: [...prev.skippedIds],
        index: 0,
        skippedIds: [],
      };
    });
    setPinnedDetail(null);
  };

  const todayTotal = todaySessionMistakes.length;
  const todayDone = Boolean(todayFocusSession && todayFocusSession.index >= todayTotal);

  return {
    todayFocusSession, setTodayFocusSession, todaySessionMistakes,
    startTodayReviewQueue, exitTodayReviewQueue, advanceTodayReview,
    reviewSkippedTodayItems, todayTotal, todayDone,
  };
}
