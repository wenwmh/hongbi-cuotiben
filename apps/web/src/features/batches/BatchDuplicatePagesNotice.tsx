import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BatchDetail } from '@hongbi/schema';
import { ChevronDown, Copy, Files } from 'lucide-react';
import { cn } from '@/components/ui/utils';

type DuplicatePages = NonNullable<BatchDetail['duplicatePages']>;
type DuplicateGroup = DuplicatePages['groups'][number];
type DuplicateEntry = DuplicateGroup['entries'][number];

function groupBySubmission(entries: readonly DuplicateEntry[]) {
  const bySubmission = new Map<
    string,
    {
      submissionId: string;
      studentName: string;
      label: string;
      pages: Array<{ pageIndex: number; sha256Prefix: string }>;
    }
  >();
  for (const entry of entries) {
    const item = bySubmission.get(entry.submissionId) ?? {
      submissionId: entry.submissionId,
      studentName: entry.studentName,
      label: entry.label,
      pages: [],
    };
    item.pages.push({
      pageIndex: entry.pageIndex,
      sha256Prefix: entry.sha256Prefix,
    });
    bySubmission.set(entry.submissionId, item);
  }
  return [...bySubmission.values()].map((item) => ({
    ...item,
    pages: item.pages.sort((a, b) => a.pageIndex - b.pageIndex),
  }));
}

function submissionLink(batchId: string, submissionId: string, pageIndex: number) {
  return `/batches/${batchId}/submissions/${submissionId}?page=${pageIndex}`;
}

export function BatchDuplicatePagesNotice({
  batchId,
  duplicatePages,
}: {
  batchId: string;
  duplicatePages: DuplicatePages;
}) {
  const [expanded, setExpanded] = useState(false);
  const groups = duplicatePages.groups;
  const fullCount = groups.filter((group) => group.kind === 'full_duplicate').length;
  if (groups.length === 0) return null;

  return (
    <div data-slot="batch-duplicate-pages" className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/45">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full items-center gap-2.5 px-5 py-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)]/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)] cursor-pointer"
      >
        <Files className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1">
          检出 <strong className="font-semibold text-[var(--ink-primary)]">{groups.length}</strong> 组跨学生相同图片页
          {fullCount > 0 ? `（含 ${fullCount} 组整卷一致）` : ''}，请核对是否误传或需要确认
        </span>
        <span className="shrink-0 text-[11px] font-medium text-[var(--ink-muted)]">
          {expanded ? '收起对照' : '展开对照'}
        </span>
        <ChevronDown
          className={cn('h-3.5 w-3.5 shrink-0 transition-transform', expanded && 'rotate-180')}
          aria-hidden="true"
        />
      </button>

      {expanded && (
        <div data-slot="batch-duplicate-page-groups" className="grid gap-2 border-t border-[var(--border-default)] px-5 py-3">
          {groups.map((group) => (
            <DuplicateGroupCard key={group.id} batchId={batchId} group={group} />
          ))}
        </div>
      )}
    </div>
  );
}

function DuplicateGroupCard({ batchId, group }: { batchId: string; group: DuplicateGroup }) {
  const submissions = useMemo(() => groupBySubmission(group.entries), [group.entries]);
  const full = group.kind === 'full_duplicate';
  return (
    <article
      data-slot="duplicate-page-group"
      data-kind={group.kind}
      className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span
          className={cn(
            'rounded-[3px] border px-1.5 py-0.5 font-medium',
            full
              ? 'border-[var(--ink-primary)]/25 bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
              : 'border-[var(--border-default)] text-[var(--ink-secondary)]',
          )}
        >
          {full ? '整卷一致' : '部分页相同'}
        </span>
        <span className="text-[var(--ink-muted)]">
          {submissions.length} 份答卷
        </span>
      </div>
      <div className="mt-2 grid gap-1.5">
        {submissions.map((submission) => {
          const firstPage = submission.pages[0]?.pageIndex ?? 1;
          return (
            <div
              key={submission.submissionId}
              data-slot="duplicate-page-row"
              className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
            >
              <Link
                to={submissionLink(batchId, submission.submissionId, firstPage)}
                className="font-medium text-[var(--brand)] hover:underline"
              >
                {submission.studentName}
              </Link>
              {submission.label !== submission.studentName && (
                <span className="text-[var(--ink-muted)]">{submission.label}</span>
              )}
              <span className="font-mono-data text-[11px] text-[var(--ink-secondary)]">
                {submission.pages.map((page, index) => (
                  <span key={page.pageIndex}>
                    {index > 0 && '、'}
                    <Link
                      className="hover:underline"
                      to={submissionLink(batchId, submission.submissionId, page.pageIndex)}
                    >
                      第 {page.pageIndex} 页 · {page.sha256Prefix}
                    </Link>
                  </span>
                ))}
              </span>
              <Link
                to={submissionLink(batchId, submission.submissionId, firstPage)}
                className="ml-auto text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--brand)] hover:underline"
              >
                查看答卷
              </Link>
            </div>
          );
        })}
      </div>
    </article>
  );
}

export function SubmissionDuplicatePageNotice({
  batchId,
  currentSubmissionId,
  duplicatePages,
}: {
  batchId: string;
  currentSubmissionId: string;
  duplicatePages?: DuplicatePages;
}) {
  const matches = useMemo(() => {
    const found: Array<{
      key: string;
      pageIndex: number;
      otherPageIndex: number;
      otherStudentName: string;
      otherSubmissionId: string;
    }> = [];
    const seen = new Set<string>();
    for (const group of duplicatePages?.groups ?? []) {
      const current = group.entries.filter((entry) => entry.submissionId === currentSubmissionId);
      if (current.length === 0) continue;
      for (const entry of current) {
        for (const other of group.entries) {
          if (
            other.submissionId === currentSubmissionId ||
            other.studentId === entry.studentId ||
            other.sha256Prefix !== entry.sha256Prefix
          ) {
            continue;
          }
          const key = `${currentSubmissionId}:${entry.pageIndex}:${other.submissionId}:${other.pageIndex}`;
          if (seen.has(key)) continue;
          seen.add(key);
          found.push({
            key,
            pageIndex: entry.pageIndex,
            otherPageIndex: other.pageIndex,
            otherStudentName: other.studentName,
            otherSubmissionId: other.submissionId,
          });
        }
      }
    }
    return found.sort((a, b) => a.pageIndex - b.pageIndex || a.otherPageIndex - b.otherPageIndex);
  }, [currentSubmissionId, duplicatePages?.groups]);

  if (matches.length === 0) return null;
  const visible = matches.slice(0, 3);
  const hiddenCount = matches.length - visible.length;

  return (
    <aside
      data-slot="submission-duplicate-pages"
      role="note"
      className="flex shrink-0 items-start gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-4 py-2 text-xs sm:px-5"
    >
      <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
      <div className="min-w-0 text-[var(--ink-secondary)]">
        <span className="mr-1 font-medium text-[var(--ink-primary)]">重复页线索：</span>
        {visible.map((match, index) => (
          <span key={match.key}>
            {index > 0 ? '；' : ''}第 {match.pageIndex} 页与 {match.otherStudentName} 第{' '}
            {match.otherPageIndex} 页内容完全一致（
            <Link
              to={submissionLink(batchId, match.otherSubmissionId, match.otherPageIndex)}
              className="font-medium text-[var(--brand)] hover:underline"
            >
              对比
            </Link>
            ）
          </span>
        ))}
        {hiddenCount > 0 ? `；另有 ${hiddenCount} 处` : ''}
      </div>
    </aside>
  );
}
