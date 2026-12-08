import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  BookOpenCheck,
  CalendarClock,
  ChevronRight,
  Paperclip,
  Plus,
} from 'lucide-react';
import { api } from '@/lib/api';
import { assignmentsApi, type AssignmentSummaryView } from '@/lib/assignmentsApi';
import { formatDateTime } from '@/lib/format';
import { Badge, Button, Card, EmptyState } from '@/components/ui/primitives';
import { Skeleton } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { AssignmentFormModal } from './AssignmentFormModal';
import { AssignmentWorkspace } from './AssignmentWorkspace';

interface ClassAssignmentsPanelProps {
  classId: string;
  classOwnerId: string;
  className: string;
  selectedAssignmentId: string | null;
  onSelectAssignment: (assignmentId: string | null) => void;
}

export function ClassAssignmentsPanel({
  classId,
  classOwnerId,
  className,
  selectedAssignmentId,
  onSelectAssignment,
}: ClassAssignmentsPanelProps) {
  const [createOpen, setCreateOpen] = useState(false);

  const assignmentsQuery = useQuery({
    queryKey: ['assignments', classId],
    queryFn: () => assignmentsApi.listAssignments(classId),
    enabled: Boolean(classId),
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.counts.gradingCount > 0) ? 3000 : false,
  });

  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
  });

  const papers = papersQuery.data ?? [];
  const paperTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of papers) map.set(p.id, p.title);
    return map;
  }, [papers]);

  const assignments = assignmentsQuery.data ?? [];

  if (selectedAssignmentId) {
    return (
      <AssignmentWorkspace
        assignmentId={selectedAssignmentId}
        classId={classId}
        classOwnerId={classOwnerId}
        className={className}
        papers={papers}
        paperTitleMap={paperTitleMap}
        onBack={() => onSelectAssignment(null)}
        onDeleted={() => onSelectAssignment(null)}
      />
    );
  }

  return (
    <div className="space-y-4" data-slot="class-assignments-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
            班级作业列表
            {assignmentsQuery.isSuccess && (
              <span className="ml-1.5 font-mono-data text-xs font-normal text-[var(--ink-muted)]">
                （共 {assignments.length} 份）
              </span>
            )}
          </h3>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            点击任意作业进入收交看板，批量送批、核清存疑题并向学生发还成绩与错题。
          </p>
        </div>
        <Button size="sm" variant="brand" onClick={() => setCreateOpen(true)}>
          <Plus className="h-3.5 w-3.5" />
          发布班级作业
        </Button>
      </div>

      {assignmentsQuery.isLoading ? (
        <div className="space-y-3">
          <Card className="space-y-2.5 p-4">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3.5 w-72" />
            <Skeleton className="h-2 w-full" />
          </Card>
          <Card className="space-y-2.5 p-4">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-3.5 w-64" />
            <Skeleton className="h-2 w-full" />
          </Card>
        </div>
      ) : assignmentsQuery.isError ? (
        <Card className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-xs text-[var(--verdict-wrong)]">
          <span className="flex items-center gap-1.5">
            <AlertCircle className="h-4 w-4 shrink-0" />
            加载班级作业失败：{(assignmentsQuery.error as Error).message}
          </span>
          <Button size="sm" variant="secondary" onClick={() => void assignmentsQuery.refetch()}>
            重试
          </Button>
        </Card>
      ) : assignments.length === 0 ? (
        <EmptyState
          icon={<BookOpenCheck className="h-7 w-7" />}
          title="还没有发布班级作业"
          description="发布后学生凭 6 位班级码进班即可在线交卷，老师一键批量送批、核对存疑题并统一发还。"
          action={
            <Button variant="brand" onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" />
              发布首份班级作业
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {assignments.map((asgn) => (
            <AssignmentSummaryCard
              key={asgn.id}
              assignment={asgn}
              paperTitle={asgn.paperId ? paperTitleMap.get(asgn.paperId) ?? '已关联试卷' : null}
              onOpen={() => onSelectAssignment(asgn.id)}
            />
          ))}
        </div>
      )}

      <AssignmentFormModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        mode="create"
        classId={classId}
        classOwnerId={classOwnerId}
        className={className}
        papers={papers}
        onSaved={(created) => onSelectAssignment(created.id)}
      />
    </div>
  );
}

function AssignmentSummaryCard({
  assignment,
  paperTitle,
  onOpen,
}: {
  assignment: AssignmentSummaryView;
  paperTitle: string | null;
  onOpen: () => void;
}) {
  const { counts } = assignment;
  const totalStudents = Math.max(counts.studentCount, 0);
  const submittedPct =
    totalStudents > 0 ? Math.min(100, Math.round((counts.submittedCount / totalStudents) * 100)) : 0;
  const returnedPct =
    totalStudents > 0 ? Math.min(100, Math.round((counts.returnedCount / totalStudents) * 100)) : 0;
  const isDuePast =
    Boolean(assignment.dueAt) &&
    !Number.isNaN(Date.parse(assignment.dueAt!)) &&
    Date.parse(assignment.dueAt!) < Date.now();

  return (
    <Card className="group transition-colors hover:border-[var(--border-strong)]">
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full items-start justify-between gap-4 p-4 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 rounded-[10px]"
      >
        <div className="min-w-0 flex-1 space-y-2.5">
          {/* 标题与徽章 */}
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-display text-sm font-semibold text-[var(--ink-primary)] group-hover:text-[var(--brand)] transition-colors break-words">
              {assignment.title}
            </h4>
            <Badge tone={assignment.status === 'open' ? 'correct' : 'neutral'}>
              {assignment.status === 'open' ? '收交中' : '已截止'}
            </Badge>
            {paperTitle && <Badge tone="info">关联试卷：{paperTitle}</Badge>}
            <Badge tone={assignment.showAnswers ? 'correct' : 'neutral'}>
              {assignment.showAnswers ? '发还公开答案' : '发还隐藏答案'}
            </Badge>
            {assignment.counts.gradingCount > 0 && (
              <Badge tone="info" pulse>
                批改中 {assignment.counts.gradingCount}
              </Badge>
            )}
          </div>

          {assignment.description && (
            <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
              {assignment.description}
            </p>
          )}

          {/* 元信息 */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--ink-muted)]">
            <span className="font-mono-data">发布于 {formatDateTime(assignment.createdAt)}</span>
            {assignment.dueAt && (
              <span
                className={cn(
                  'inline-flex items-center gap-1 font-mono-data',
                  isDuePast && assignment.status === 'open' && 'text-[var(--verdict-review)] font-medium',
                )}
              >
                <CalendarClock className="h-3 w-3" />
                截止 {formatDateTime(assignment.dueAt)}
              </span>
            )}
            {assignment.attachments.length > 0 && (
              <span className="inline-flex items-center gap-1 font-mono-data">
                <Paperclip className="h-3 w-3" />
                {assignment.attachments.length} 个附件
              </span>
            )}
          </div>

          {/* 交付进度条与计数统计 */}
          <div className="space-y-1.5 pt-0.5">
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)] ring-1 ring-inset ring-[var(--border-default)]">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-[var(--verdict-info)]/35 transition-[width] duration-300"
                style={{ width: `${submittedPct}%` }}
              />
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-[var(--verdict-correct)] transition-[width] duration-300"
                style={{ width: `${returnedPct}%` }}
              />
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-data text-[11px] tabular-nums">
              <span className="font-medium text-[var(--ink-primary)]">
                已交 {counts.submittedCount} / 全班 {counts.studentCount}
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className={counts.gradingCount > 0 ? 'font-medium text-[var(--verdict-info)]' : 'text-[var(--ink-muted)]'}>
                批改中 {counts.gradingCount}
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className={counts.needsReviewCount > 0 ? 'font-semibold text-[var(--verdict-review)]' : 'text-[var(--ink-muted)]'}>
                待核对 {counts.needsReviewCount}
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className={counts.returnedCount > 0 ? 'font-medium text-[var(--verdict-correct)]' : 'text-[var(--ink-muted)]'}>
                已发还 {counts.returnedCount}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 pt-1 text-xs font-medium text-[var(--ink-muted)] group-hover:text-[var(--ink-primary)]">
          <span className="hidden sm:inline">进入看板</span>
          <ChevronRight className="h-4 w-4" />
        </div>
      </button>
    </Card>
  );
}
