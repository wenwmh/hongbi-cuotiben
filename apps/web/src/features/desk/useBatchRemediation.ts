import { useEffect, useMemo, useState } from 'react';
import type { BatchQuestionStat } from '@/lib/api';
import type { EnrichedBatchQuestionStat } from '@/lib/batchReviewApi';

export function useBatchRemediation(batchId: string | undefined, stats?: BatchQuestionStat[]) {
  const [open, setOpen] = useState(false);
  const [topN, setTopN] = useState(5);
  const [manualKeys, setManualKeys] = useState<string[] | null>(null);
  useEffect(() => {
    setOpen(false);
    setTopN(5);
    setManualKeys(null);
  }, [batchId]);

  const ranked = useMemo(() => {
    const rows = (stats ?? []) as EnrichedBatchQuestionStat[];
    // 历史批次可能有同号的不同原题，单独区分，避免勾选一题却收进两题。
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.paperQuestionId) counts.set(row.questionNo, (counts.get(row.questionNo) ?? 0) + 1);
    }
    return rows
      .map((row, index) => {
        let key = row.paperQuestionId || row.questionNo;
        if (!row.paperQuestionId && (counts.get(row.questionNo) ?? 0) > 1) {
          key = `${row.questionNo}:${row.samples?.[0]?.resultId || index}`;
        }
        return { ...row, key };
      })
      .sort((a, b) =>
        b.errorRate - a.errorRate ||
        (b.wrongCount ?? 0) - (a.wrongCount ?? 0) ||
        a.questionNo.localeCompare(b.questionNo, 'zh-CN', { numeric: true }),
      );
  }, [stats]);
  const missed = ranked.filter((row) =>
    row.errorRate > 0 && (row.wrongCount ?? Math.round(row.errorRate * row.count)) > 0,
  );
  const byKey = new Map(missed.map((row) => [row.key, row]));
  const defaultCount = Math.min(topN, missed.length);
  const defaults = missed.slice(0, defaultCount).map((row) => row.key);
  const keys = manualKeys?.filter((key) => byKey.has(key)) ?? defaults;

  return {
    ranked, missed, keys, defaultCount, open, setOpen,
    customized: manualKeys !== null,
    selected: keys.map((key) => byKey.get(key)!),
    setKeys: setManualKeys,
    selectTop(count: number) {
      setTopN(count);
      setManualKeys(missed.slice(0, count).map((row) => row.key));
    },
    toggle(key: string) {
      setManualKeys(keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]);
    },
    confirm() {
      // 预览期间保持教师确认的顺序，避免新增答卷改变题单。
      setManualKeys(keys.length ? keys : defaults);
      setOpen(true);
    },
  };
}

export type BatchRemediation = ReturnType<typeof useBatchRemediation>;
