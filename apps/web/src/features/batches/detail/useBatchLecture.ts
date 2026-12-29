import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { formatQuestionHeading } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import type { useBatchDetail } from './useBatchDetail';

export function useBatchLecture({ detail }: {
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const { batchId, batch } = detail;
  const [expandedStatKey, setExpandedStatKey] = useState<string | null>(null);
  const [lectureOpen, setLectureOpen] = useState(false);
  const [lectureInitialKey, setLectureInitialKey] = useState<string | null>(null);
  const summaryLock = useSubmitLock();

  useEffect(() => {
    setLectureOpen(false);
    setLectureInitialKey(null);
  }, [batchId]);

  const generateSummaryMutation = useMutation({
    mutationFn: () => api.generateBatchSummary(batchId!),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push('AI 全班讲评总结已生成', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
    onSettled: () => summaryLock.release(),
  });

  const copySummaryMarkdown = async () => {
    const s = batch?.aiSummary;
    if (!s || !batch) return;
    const lines = [
      `# ${batch.title} · 全班讲评总结`,
      '',
      s.overview,
      '',
      ...(s.weakQuestions.length
        ? [
            '## 高频失分题与讲评切入点',
            ...s.weakQuestions.map(
              (q) =>
                `- **${formatQuestionHeading(q.questionNo)}**${q.errorRate !== undefined ? `（失分率 ${Math.round(q.errorRate * 100)}%）` : ''}：${q.issue} → 建议：${q.advice}`,
            ),
            '',
          ]
        : []),
      ...(s.attentionStudents.length
        ? [
            '## 重点关注学生',
            ...s.attentionStudents.map((st) => `- **${st.label}**：${st.reason}`),
            '',
          ]
        : []),
      ...(s.teachingAdvice.length
        ? ['## 课堂讲评与巩固建议', ...s.teachingAdvice.map((a, i) => `${i + 1}. ${a}`)]
        : []),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      push('讲评总结已复制到剪贴板', 'success');
    } catch {
      push('复制失败，请手动选中复制', 'error');
    }
  };

  return {
    expandedStatKey, setExpandedStatKey, lectureOpen, setLectureOpen, lectureInitialKey,
    setLectureInitialKey, summaryLock, generateSummaryMutation, copySummaryMarkdown,
  };
}
