import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCheck } from 'lucide-react';
import { resolveConsensusGroup } from '@/lib/internalGradingApi';
import { formatScore } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { Button } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import type { SameQuestionEntry } from './SameQuestionNav';

function normalizeAnswerKey(raw: string | null | undefined): string {
  return (raw ?? '').replace(/^\$+|\$+$/g, '').replace(/\s+/g, '').trim();
}

function isPendingEntry(entry: SameQuestionEntry): boolean {
  return entry.status === 'needs_review' || entry.verdict === 'review' || entry.score === null;
}

export function ConsensusGroupBar({
  batchId,
  questionNo,
  paperQuestionId,
  entries,
  defaultScore,
  maxScore,
  disabled,
  onResolved,
}: {
  batchId?: string;
  questionNo: string;
  paperQuestionId?: string | null;
  entries: readonly SameQuestionEntry[];
  defaultScore: number | null;
  maxScore: number;
  disabled: boolean;
  onResolved: (resolvedIds: string[], score: number, verdict: 'correct' | 'partial' | 'wrong') => void;
}) {
  const client = useQueryClient();
  const { push } = useToast();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const groups = useMemo(() => {
    const map = new Map<string, { display: string; entries: SameQuestionEntry[] }>();
    for (const entry of entries) {
      if (!isPendingEntry(entry)) continue;
      const key = normalizeAnswerKey(entry.studentAnswerLatex);
      if (!key) continue;
      const existing = map.get(key);
      if (existing) existing.entries.push(entry);
      else map.set(key, { display: entry.studentAnswerLatex!.trim(), entries: [entry] });
    }
    return [...map.entries()]
      .filter(([, group]) => group.entries.length >= 2)
      .sort((a, b) => b[1].entries.length - a[1].entries.length)
      .map(([key, group]) => ({ key, ...group }));
  }, [entries]);

  const activeGroup = groups.find((g) => g.key === selectedKey) ?? groups[0];

  const resolve = useMutation({
    mutationFn: async (group: (typeof groups)[number]) => {
      if (!batchId) throw new Error('缺少批次编号');
      const score = defaultScore !== null && Number.isFinite(defaultScore)
        ? Math.min(maxScore, Math.max(0, defaultScore))
        : maxScore;
      const verdict: 'correct' | 'partial' | 'wrong' =
        score >= maxScore ? 'correct' : score <= 0 ? 'wrong' : 'partial';
      const resultIds = group.entries.map((e) => e.resultId);
      const res = await resolveConsensusGroup(batchId, {
        questionNo,
        paperQuestionId: paperQuestionId ?? undefined,
        studentAnswerLatex: group.display,
        resultIds,
        score,
        verdict,
      });
      return { res, resultIds, score, verdict };
    },
    onSuccess: async ({ res, resultIds, score, verdict }) => {
      const doneIds = res.resolvedIds?.length ? res.resolvedIds : resultIds;
      onResolved(doneIds, score, verdict);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['batch', batchId] }),
        client.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] }),
        client.invalidateQueries({ queryKey: ['submission'] }),
      ]);
      push(`已批量裁决同组 ${res.resolvedCount ?? doneIds.length} 位学生`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  if (!batchId || !activeGroup) return null;

  const targetScore = defaultScore !== null && Number.isFinite(defaultScore)
    ? Math.min(maxScore, Math.max(0, defaultScore))
    : maxScore;

  return (
    <div
      data-slot="consensus-group-bar"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-4 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        {groups.map((g) => (
          <button
            key={g.key}
            type="button"
            onClick={() => setSelectedKey(g.key)}
            className={`cursor-pointer rounded-[4px] border px-2 py-0.5 text-[12px] transition-colors ${
              g.key === activeGroup.key
                ? 'border-[var(--brand)] bg-[var(--bg-surface)] font-medium text-[var(--brand-ink)]'
                : 'border-[var(--border-default)] bg-transparent text-[var(--ink-secondary)] hover:border-[var(--brand)]'
            }`}
          >
            同答「<MathText text={g.display} />」共 {g.entries.length} 人待裁定
          </button>
        ))}
      </div>
      <Button
        size="sm"
        variant="brand"
        disabled={disabled || resolve.isPending}
        loading={resolve.isPending}
        onClick={() => resolve.mutate(activeGroup)}
      >
        <CheckCheck className="h-3.5 w-3.5" />
        批量裁决本组 {activeGroup.entries.length} 人（{formatScore(targetScore)} 分）
      </Button>
    </div>
  );
}
