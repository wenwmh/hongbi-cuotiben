import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Sparkles, UserPlus } from 'lucide-react';
import type { Submission } from '@hongbi/schema';
import { autoClaimBatchStudents } from '@/lib/internalGradingApi';
import { Button } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import { isNonMachineSubmissionLabel } from './StudentEntityPicker';

export function UnclaimedSubmissionsBanner({
  batchId,
  classId,
  submissions,
}: {
  batchId: string;
  classId: string;
  submissions: readonly Submission[];
}) {
  const client = useQueryClient();
  const { push } = useToast();

  const candidates = submissions.filter(
    (sub) =>
      !sub.studentId &&
      (Boolean(sub.detectedStudentName?.trim()) || isNonMachineSubmissionLabel(sub.label)),
  );

  const autoClaim = useMutation({
    mutationFn: () => autoClaimBatchStudents(batchId, { createMissing: true }),
    onSuccess: async (res) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['batch', batchId] }),
        client.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] }),
        client.invalidateQueries({ queryKey: ['batch', batchId, 'report'] }),
        client.invalidateQueries({ queryKey: ['submission'] }),
        client.invalidateQueries({ queryKey: ['class', classId, 'students'] }),
        client.invalidateQueries({ queryKey: ['class-student-mistakes', classId] }),
        client.invalidateQueries({ queryKey: ['classes'] }),
      ]);
      push(
        `已完成归属：匹配 ${res.matched} 份、新建 ${res.created} 人` +
          (res.skipped > 0 ? `、跳过 ${res.skipped} 份` : ''),
        'success',
      );
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  if (candidates.length === 0) return null;

  return (
    <div
      data-slot="unclaimed-auto-claim-banner"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/65 px-4 py-2.5 text-xs"
    >
      <p className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--brand-ink)]">
        <Sparkles className="h-3.5 w-3.5 shrink-0" />
        <span>
          检测到 <span className="font-mono-data font-semibold">{candidates.length}</span> 份答卷带有学生姓名尚未归属
        </span>
      </p>
      <Button
        size="sm"
        variant="brand"
        className="max-sm:min-h-[40px]"
        loading={autoClaim.isPending}
        onClick={() => autoClaim.mutate()}
      >
        <UserPlus className="h-3.5 w-3.5" />
        自动匹配并补建花名册归属
      </Button>
    </div>
  );
}
