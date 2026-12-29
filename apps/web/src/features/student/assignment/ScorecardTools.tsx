import { StudentStudyReviewModal } from '../StudentStudyReviewModal';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BookMarked,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  Paperclip,
} from 'lucide-react';
import type { StudentAssignmentDetailView } from '@hongbi/schema';
import { studentApi, type StudentPdfMode } from '@/lib/studentApi';
import { Button } from '@/components/ui/primitives';
import { CollapseMotion } from '@/components/ui/motion';
import { SafeImage } from '@/components/SafeImage';
import { useToast } from '@/app/providers';
import { type LightboxImageItem } from '../studentUi';
import type { OpenLightbox } from './AssignmentSpec';
import type { AssignmentFeedback } from './feedback';

export function ScorecardTools({ detail, feedback, openLightbox, assignmentSpec, masteryOnly }: {
  detail: StudentAssignmentDetailView;
  feedback: AssignmentFeedback;
  openLightbox: OpenLightbox;
  assignmentSpec: React.ReactNode;
  masteryOnly: boolean;
}) {
  const { push } = useToast();
  const paperViewerTriggerRef = useRef<HTMLButtonElement>(null);
  const returnedSpecTriggerRef = useRef<HTMLButtonElement>(null);
  const [paperViewerOpen, setPaperViewerOpen] = useState(false);
  const [returnedSpecOpen, setReturnedSpecOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pdfDownloading, setPdfDownloading] = useState<StudentPdfMode | null>(null);

  useEffect(() => {
    setPaperViewerOpen(false);
    setReturnedSpecOpen(false);
    setCurrentPage(1);
  }, [detail.id]);

  const handleDownloadPdf = async (mode: StudentPdfMode) => {
    if (pdfDownloading) return;
    setPdfDownloading(mode);
    try {
      await studentApi.downloadMyAssignmentPdf(detail.id, detail.title, mode);
    } catch (err) {
      push(`下载红笔批注 PDF 失败：${(err as Error).message}`, 'error');
    } finally {
      setPdfDownloading(null);
    }
  };

  return (
    <section
      data-slot="scorecard-secondary-tools"
      className="no-print mt-5 space-y-3.5 border-t border-[var(--border-default)] pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <StudentStudyReviewModal key={detail.id} detail={detail} />
          {feedback.showAnswers ? (
            <>
              <Button
                variant="secondary"
                size="md"
                loading={pdfDownloading === 'compact'}
                disabled={pdfDownloading !== null}
                onClick={() => void handleDownloadPdf('compact')}
                className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
              >
                <Download className="h-3.5 w-3.5" />
                下载简版成绩单
              </Button>
              <Button
                variant="secondary"
                size="md"
                loading={pdfDownloading === 'detailed'}
                disabled={pdfDownloading !== null}
                onClick={() => void handleDownloadPdf('detailed')}
                title="下载附带参考答案与逐题讲评的详细红笔批注 PDF"
                className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
              >
                下载详细含讲评版 PDF
              </Button>
            </>
          ) : (
            <Button
              variant="secondary"
              size="md"
              loading={pdfDownloading === 'compact'}
              disabled={pdfDownloading !== null}
              onClick={() => void handleDownloadPdf('compact')}
              className="h-auto min-h-[44px] max-w-full rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-left text-xs leading-snug whitespace-normal sm:min-h-[38px]"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              <span>下载简版成绩单（仅含题号{masteryOnly ? '' : '、得分'}与判定，教师未开放详细答案解析）</span>
            </Button>
          )}

          {feedback.pageCount > 0 && (
            <Button
              ref={paperViewerTriggerRef}
              type="button"
              variant="secondary"
              size="md"
              aria-expanded={paperViewerOpen}
              onClick={() => setPaperViewerOpen((v) => !v)}
              className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
            >
              {paperViewerOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              原卷翻页对照（{feedback.pageCount} 页）
            </Button>
          )}

          {assignmentSpec && (
            <Button
              ref={returnedSpecTriggerRef}
              type="button"
              variant="secondary"
              size="md"
              aria-expanded={returnedSpecOpen}
              onClick={() => setReturnedSpecOpen((v) => !v)}
              className="min-h-[44px] rounded-[4px] border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs sm:min-h-[38px]"
            >
              <Paperclip className="h-3.5 w-3.5" />
              作业要求与附件
            </Button>
          )}
        </div>

        <Link
          to="/student/mistakes"
          className="inline-flex min-h-[44px] items-center gap-1.5 py-1.5 text-xs font-medium text-[var(--brand-ink)] transition-colors hover:underline sm:min-h-[38px]"
        >
          <BookMarked className="h-3.5 w-3.5 text-[var(--ink-primary)]" />
          <span>查看全部错题本</span>
          <span aria-hidden="true">→</span>
        </Link>
      </div>

      {assignmentSpec && (
        <CollapseMotion open={returnedSpecOpen} triggerRef={returnedSpecTriggerRef}>
          <div className="border-t border-[var(--border-default)] pt-4">
            {assignmentSpec}
          </div>
        </CollapseMotion>
      )}

      {/* 内联展开原卷翻页对照 */}
      <CollapseMotion open={paperViewerOpen && feedback.pageCount > 0} triggerRef={paperViewerTriggerRef}>
        <div className="border-t border-[var(--border-default)] pt-4">
          <div className="flex items-center justify-between gap-2 pb-3">
            <Button
              variant="secondary"
              size="sm"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="min-h-[44px] sm:min-h-[34px] rounded-[4px]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <span className="font-mono-data tabular-nums text-xs text-[var(--ink-secondary)]">
              答卷原卷 · 第 {currentPage} / {feedback.pageCount} 页
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={currentPage >= feedback.pageCount}
              onClick={() => setCurrentPage((p) => Math.min(feedback.pageCount, p + 1))}
              className="min-h-[44px] sm:min-h-[34px] rounded-[4px]"
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          <button
            type="button"
            aria-label={`全屏放大查看答卷原卷第 ${currentPage} 页`}
            onClick={() => {
              const pages: LightboxImageItem[] = Array.from(
                { length: feedback.pageCount },
                (_, idx) => ({
                  url: studentApi.myAssignmentPageUrl(detail.id, idx + 1, 'full'),
                  title: `答卷原卷 第 ${idx + 1} 页`,
                }),
              );
              openLightbox(pages, currentPage - 1);
            }}
            className="block w-full overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] cursor-zoom-in"
          >
            <SafeImage
              src={studentApi.myAssignmentPageUrl(detail.id, currentPage, 'preview')}
              alt={`答卷原卷 第 ${currentPage} 页`}
              fallbackLabel={`第 ${currentPage} 页原卷加载失败`}
              fallbackClassName="min-h-[220px] rounded-none border-0"
              className="mx-auto max-h-[440px] w-full object-contain"
            />
          </button>
          <p className="mt-1.5 text-center text-[12px] text-[var(--ink-muted)]">
            点击答卷可全屏放大检视高清原卷
          </p>
        </div>
      </CollapseMotion>
    </section>
  );
}
