import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import {
  buildPromptSelectOptions, DEFAULT_GRADE_PROMPT_ID, filterTemplatesForOwner,
  resolvePromptTemplateName,
} from '@/lib/prompts';
import { type ResultItem, REGRADE_SYSTEM_DEFAULT_VALUE } from './gradeRoute';
import type { useGradeRoute } from './useGradeRoute';
import type { useGradeDialogs } from './useGradeDialogs';

export function useGradeData(
  route: ReturnType<typeof useGradeRoute>,
  dialogs: ReturnType<typeof useGradeDialogs>,
) {
  const { batchId, submissionId, speedEntry, speedActive } = route;
  const { calibrateItem } = dialogs;

  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: async () => {
      const batch = await api.getBatch(batchId!);
      if (batch.id !== batchId) throw new Error('阅卷任务与当前批次不匹配');
      return batch;
    },
    enabled: Boolean(batchId),
  });

  const hasMultipleSiblings = (batchQuery.data?.submissions.length ?? 0) > 1;
  const batchStatsQuery = useQuery({
    queryKey: ['batch', batchId, 'stats'],
    queryFn: () => api.getBatchStats(batchId!),
    enabled: Boolean(batchId && (calibrateItem || hasMultipleSiblings)),
  });

  const subQuery = useQuery({
    queryKey: ['submission', submissionId],
    queryFn: async () => {
      const detail = await api.getSubmission(submissionId!);
      // 快判刷新失败时保留缓存中的题卡，避免卸载仍有草稿的编辑器。
      if (speedActive && speedEntry) {
        if (detail.id !== submissionId || detail.batchId !== batchId ||
            detail.results.some((row) => row.submissionId !== submissionId) ||
            !detail.results.some((row) => row.id === speedEntry.resultId && Number.isFinite(Date.parse(row.updatedAt)))) {
          throw new Error('未读取到当前答卷的最新裁定');
        }
      }
      return detail;
    },
    enabled: Boolean(submissionId),
    // 只使用目标卷自己的批次摘要维持外壳，绝不复用上一位学生的题卡、分数或页图。
    placeholderData: () => {
      const target = batchQuery.data?.submissions.find((s) => s.id === submissionId && s.batchId === batchId);
      return target ? { ...target, results: [] } : undefined;
    },
  });
  const gradeTemplatesQuery = useQuery({
    queryKey: ['prompt-templates', 'grade'],
    queryFn: () => api.listPromptTemplates('grade'),
  });

  const batch = batchQuery.isSuccess ? batchQuery.data : undefined;
  const submission = subQuery.data?.id === submissionId ? subQuery.data : undefined;
  const isCurrentSubmission = Boolean(submission && !subQuery.isPlaceholderData);
  const results = (submission?.results ?? []) as ResultItem[];

  const aiCallKeyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of results) {
      if (!r.aiMeta) continue;
      const k = r.aiMeta.callId
        ? `id:${r.aiMeta.callId}`
        : `legacy:${r.aiMeta.model}:${r.aiMeta.durationMs}:${r.aiMeta.inputTokens}:${r.aiMeta.outputTokens}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [results]);

  const gradeTemplates = gradeTemplatesQuery.data ?? [];
  const gradeTemplatesLoadState = gradeTemplatesQuery.isLoading
    ? 'loading'
    : gradeTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const usableGradeTemplates = useMemo(
    () => filterTemplatesForOwner(gradeTemplates, batch?.ownerId),
    [gradeTemplates, batch?.ownerId],
  );
  const batchTemplateName = useMemo(
    () => resolvePromptTemplateName(usableGradeTemplates, batch?.promptTemplateId, 'grade', gradeTemplatesLoadState),
    [usableGradeTemplates, batch?.promptTemplateId, gradeTemplatesLoadState],
  );
  const regradeTemplateOptions = useMemo(() => {
    const base = buildPromptSelectOptions(
      usableGradeTemplates,
      'grade',
      batch?.promptTemplateId ?? undefined,
      `沿用本批模板（${batchTemplateName}）`,
      undefined,
      gradeTemplatesLoadState,
    );
    const systemDefaultName = resolvePromptTemplateName(usableGradeTemplates, DEFAULT_GRADE_PROMPT_ID, 'grade');
    return [
      base[0],
      {
        value: REGRADE_SYSTEM_DEFAULT_VALUE,
        label: `恢复系统默认（${systemDefaultName}）`,
      },
      ...base.slice(1),
    ];
  }, [usableGradeTemplates, batch?.promptTemplateId, batchTemplateName, gradeTemplatesLoadState]);

  const batchMismatch = Boolean(submission && (submission.batchId !== batchId ||
    results.some((item) => item.submissionId !== undefined && item.submissionId !== submission.id)));

  return {
    batchQuery, batchStatsQuery, subQuery, gradeTemplatesQuery, batch, submission, isCurrentSubmission,
    results, aiCallKeyCounts, batchTemplateName, regradeTemplateOptions, batchMismatch,
  };
}
