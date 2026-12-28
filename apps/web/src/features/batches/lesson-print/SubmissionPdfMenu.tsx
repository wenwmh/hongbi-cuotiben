import { lazy, Suspense, useEffect, useState } from 'react';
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

interface Props {
  open: boolean;
  setOpen: (open: boolean) => void;
  current: boolean;
  submission: Submission;
  batch: string;
  classId?: string | null;
  batchVersion: number;
  result?: EnrichedSubmissionResult;
  page: number;
  busy: boolean;
  dirty: () => boolean;
  triggerGuardedPdf: (action: 'preview' | 'download', mode: ExportPdfMode) => void;
}

export function SubmissionPdfMenu({
  open, setOpen, current, submission, batch, classId, batchVersion, result, page, busy, dirty, triggerGuardedPdf,
}: Props) {
  const { push } = useToast();
  const [preview, setPreview] = useState<string>();
  const snapshot = JSON.stringify([
    submission.id, submission.updatedAt, submission.studentId, result?.id, result?.updatedAt,
    result?.paperQuestion?.updatedAt, batch, classId, batchVersion, page,
  ]);
  const eligible = current && result && submission.id === result.submissionId && submission.status === 'done'
    && result.status === 'ok' && result.score != null && result.verdict !== 'review'
    && !result.partResults?.some(row => row.score == null || row.verdict === 'review')
    && (!result.reviewState || result.reviewState === 'resolved') && !requiresReview(result) && !busy;

  useEffect(() => {
    if (!eligible || preview !== snapshot) setPreview(undefined);
  }, [eligible, preview, snapshot]);

  function openLesson() {
    if (dirty()) return push('请先保存或撤销未提交的改动。', 'error');
    if (!eligible) return push('请先完成当前题的复核与定分。', 'error');
    setPreview(snapshot);
  }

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
          <DropdownMenuItem disabled={!result} onSelect={openLesson}>
            <Printer className="h-3.5 w-3.5" />
            当前题 · 四页讲评与复练 (PDF)
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {eligible && preview === snapshot && (
        <Suspense fallback={null}>
          <LessonDialog
            source={{ result, student: submission.label, batch, page, pageCount: submission.pageCount }}
            studentId={submission.studentId}
            classId={classId}
            dirty={dirty}
            close={() => setPreview(undefined)}
          />
        </Suspense>
      )}
    </>
  );
}
