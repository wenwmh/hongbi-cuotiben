import { lazy, Suspense, useEffect, useId, useState } from 'react';
import { ChevronDown, Download, Eye, Printer } from 'lucide-react';
import type { Submission } from '@hongbi/schema';
import { useToast } from '@/app/providers';
import { Button } from '@/components/ui/primitives';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { api, type ExportPdfMode } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { requiresReview } from '../CompactReviewEvidence';

const LessonDialog = lazy(() => import('./LessonDialog'));

interface LessonOptions {
  current: boolean;
  submission?: Submission;
  batch: string;
  classId?: string | null;
  batchVersion: number;
  result?: EnrichedSubmissionResult;
  page: number;
  busy: boolean;
  dirty: () => boolean;
  hasDraft: boolean;
}

export function useLessonExport({
  current, submission, batch, classId, batchVersion, result, page, busy, dirty, hasDraft,
}: LessonOptions) {
  const { push } = useToast();
  const [preview, setPreview] = useState<string>();
  const snapshot = JSON.stringify([
    submission?.id, submission?.updatedAt, submission?.studentId, result?.id, result?.updatedAt,
    result?.paperQuestion?.updatedAt, batch, classId, batchVersion, page,
  ]);
  function unavailableReason(unsaved: boolean) {
    if (!current || !submission || !result || submission.id !== result.submissionId) return '请先选择当前答卷中的题目。';
    if (busy || submission.status !== 'done') return '正在处理当前题，请稍候。';
    if (unsaved) return '本卷有未保存的改动，请先保存或撤销。';
    if (result.score == null || result.partResults?.some(row => row.score == null)) return '当前题或小问尚未定分。';
    if (result.status !== 'ok' || result.verdict === 'review' || result.partResults?.some(row => row.verdict === 'review')
      || (result.reviewState && result.reviewState !== 'resolved') || requiresReview(result)) return '当前题待复核，请先完成复核。';
  }
  const reason = unavailableReason(hasDraft);

  useEffect(() => {
    if (reason || preview !== snapshot) setPreview(undefined);
  }, [reason, preview, snapshot]);

  function openLesson() {
    const blocked = unavailableReason(dirty());
    if (blocked) return push(blocked, 'error');
    setPreview(snapshot);
  }

  const dialog = submission && result && !reason && preview === snapshot && (
    <Suspense fallback={<span role="status">正在加载四页讲评…</span>}>
      <LessonDialog
        source={{ result, student: submission.label, batch, page, pageCount: submission.pageCount }}
        studentId={submission.studentId}
        classId={classId}
        dirty={dirty}
        close={() => setPreview(undefined)}
      />
    </Suspense>
  );
  return { action: { reason, openLesson }, dialog };
}

interface Props {
  open: boolean;
  setOpen: (open: boolean) => void;
  current: boolean;
  submission: Submission;
  lesson: ReturnType<typeof useLessonExport>;
  triggerGuardedPdf: (action: 'preview' | 'download', mode: ExportPdfMode) => void;
}

export function SubmissionPdfMenu({ open, setOpen, current, submission, lesson, triggerGuardedPdf }: Props) {
  const reasonId = useId();
  const { reason, openLesson } = lesson.action;
  return (
    <>
      <DropdownMenu
        open={open && current}
        onOpenChange={(open) => {
          if (!current) {
            setOpen(false);
            return;
          }
          setOpen(open);
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="secondary"
            disabled={!current}
            aria-label="导出批注 PDF"
            className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">导出批注 PDF</span>
            <ChevronDown className="h-3 w-3 opacity-70" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[240px]">
          <DropdownMenuLabel>简洁版红笔批注</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => triggerGuardedPdf('preview', 'compact')}>
            <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
            预览红笔批注 PDF（简洁版）
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a
              href={api.submissionPdfUrl(submission.id, 'compact')}
              onClick={(e) => {
                e.preventDefault();
                triggerGuardedPdf('download', 'compact');
              }}
            >
              <Download className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
              下载红笔批注 PDF（简洁版）
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>讲评版（附扣分理由与错因）</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => triggerGuardedPdf('preview', 'detailed')}>
            <Eye className="h-3.5 w-3.5 text-[var(--brand)]" />
            预览讲评批注 PDF（附扣分理由）
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a
              href={api.submissionPdfUrl(submission.id, 'detailed')}
              onClick={(e) => {
                e.preventDefault();
                triggerGuardedPdf('download', 'detailed');
              }}
            >
              <Download className="h-3.5 w-3.5 text-[var(--brand)]" />
              下载讲评批注 PDF（附扣分理由）
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={Boolean(reason)} aria-describedby={reason ? reasonId : undefined} onSelect={openLesson}>
            <Printer className="h-3.5 w-3.5" />
            当前题 · 四页讲评与复练 (PDF)
          </DropdownMenuItem>
          {reason && <p id={reasonId} className="px-2.5 pb-2 text-xs text-[var(--ink-secondary)]">{reason}</p>}
        </DropdownMenuContent>
      </DropdownMenu>
      {lesson.dialog}
    </>
  );
}
