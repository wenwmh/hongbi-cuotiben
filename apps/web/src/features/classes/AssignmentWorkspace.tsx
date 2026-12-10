import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  FileText,
  Lock,
  LockOpen,
  Paperclip,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { Paper } from '@hongbi/schema';
import {
  assignmentsApi,
  type AssignmentDetailView,
  type AssignmentRosterRow,
  type GradeAssignmentResult,
  type ReturnAssignmentResult,
} from '@/lib/assignmentsApi';
import { formatDateTime, formatScore } from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Skeleton, Switch } from '@/components/ui/controls';
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  DialogActionBar,
  Field,
  Input,
  ModalDialog,
  Textarea,
} from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { useToast } from '@/app/providers';
import { AssignmentFormModal } from './AssignmentFormModal';

type RosterFilter =
  | 'all'
  | 'not_submitted'
  | 'submitted'
  | 'grading'
  | 'needs_review'
  | 'ready_to_return'
  | 'returned';

interface ActionFeedback {
  kind: 'grade' | 'return';
  successCount: number;
  skipped: Array<{ studentId: string; reason: string }>;
}

function classifyRosterRow(row: AssignmentRosterRow): Exclude<RosterFilter, 'all'> {
  if (row.state === 'not_submitted') return 'not_submitted';
  if (row.submissionStatus === 'failed') return 'submitted';
  if (row.state === 'submitted') return 'submitted';
  if (row.state === 'grading') return 'grading';
  if (row.state === 'returned') return 'returned';
  return row.needsReviewCount > 0 ? 'needs_review' : 'ready_to_return';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface AssignmentWorkspaceProps {
  assignmentId: string;
  classId: string;
  classOwnerId: string;
  className: string;
  papers: Paper[];
  paperTitleMap: ReadonlyMap<string, string>;
  onBack: () => void;
  onDeleted: () => void;
}

export function AssignmentWorkspace({
  assignmentId,
  classId,
  classOwnerId,
  className,
  papers,
  paperTitleMap,
  onBack,
  onDeleted,
}: AssignmentWorkspaceProps) {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [rosterFilter, setRosterFilter] = useState<RosterFilter>('all');
  const [rosterSearch, setRosterSearch] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteLock = useSubmitLock();

  // 批量发还确认弹窗
  const [returnModalOpen, setReturnModalOpen] = useState(false);
  const [batchTeacherNote, setBatchTeacherNote] = useState('');
  const [returnModalError, setReturnModalError] = useState<string>();
  const batchReturnLock = useSubmitLock();
  const batchGradeLock = useSubmitLock();
  const singleGradeLock = useSubmitLock();
  const singleReturnLock = useSubmitLock();

  // 单人操作 pending 跟踪
  const [gradingStudentId, setGradingStudentId] = useState<string | null>(null);
  const [returningStudentId, setReturningStudentId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<ActionFeedback | null>(null);

  useEffect(() => {
    setRosterFilter('all');
    setRosterSearch('');
    setActionFeedback(null);
  }, [assignmentId]);

  const detailQuery = useQuery({
    queryKey: ['assignment', assignmentId],
    queryFn: () => assignmentsApi.getAssignment(assignmentId),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      const activeGrading =
        data.counts.gradingCount > 0 ||
        data.roster.some((row) => row.state === 'grading' && row.submissionStatus !== 'failed');
      return activeGrading ? 3000 : false;
    },
  });

  const detail = detailQuery.data ?? null;

  const invalidateAssignmentCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ['assignment', assignmentId] });
    void queryClient.invalidateQueries({ queryKey: ['assignments', classId] });
  };

  const toggleStatusMutation = useMutation({
    mutationFn: (nextStatus: 'open' | 'closed') =>
      assignmentsApi.updateAssignment(assignmentId, { status: nextStatus }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['assignment', assignmentId], updated);
      void queryClient.invalidateQueries({ queryKey: ['assignments', classId] });
      push(updated.status === 'open' ? '已重新开放作业收交' : '已停止收交本份作业', 'success');
    },
    onError: (err) => push(`更新状态失败：${(err as Error).message}`, 'error'),
  });

  const toggleShowAnswersMutation = useMutation({
    mutationFn: (nextShow: boolean) =>
      assignmentsApi.updateAssignment(assignmentId, { showAnswers: nextShow }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['assignment', assignmentId], updated);
      void queryClient.invalidateQueries({ queryKey: ['assignments', classId] });
      push(
        updated.showAnswers
          ? '已开启：发还后向学生公开参考答案与解析'
          : '已关闭：发还后隐藏参考答案与解析',
        'success',
      );
    },
    onError: (err) => push(`更新设置失败：${(err as Error).message}`, 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: () => assignmentsApi.deleteAssignment(assignmentId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['assignments', classId] });
      queryClient.removeQueries({ queryKey: ['assignment', assignmentId] });
      setDeleteOpen(false);
      setDeleteError(null);
      push('已删除该班级作业', 'success');
      onDeleted();
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const handleGradeSuccess = (res: GradeAssignmentResult, isSingle: boolean) => {
    invalidateAssignmentCaches();
    if (res.skipped.length > 0) {
      setActionFeedback({ kind: 'grade', successCount: res.queuedIds.length, skipped: res.skipped });
    } else {
      setActionFeedback(null);
    }
    if (res.queuedIds.length > 0) {
      push(
        isSingle
          ? '已送批该学生作业，AI 正在批改中'
          : `已送批 ${res.queuedIds.length} 份作业${res.skipped.length > 0 ? `，另有 ${res.skipped.length} 份跳过` : ''}`,
        'success',
      );
    } else if (res.skipped.length > 0) {
      push(`未能送批：${res.skipped[0].reason}`, 'info');
    } else {
      push('当前没有待送批的已交作业', 'info');
    }
  };

  const batchGradeMutation = useMutation({
    mutationFn: () => assignmentsApi.gradeAssignment(assignmentId),
    onSuccess: (res) => handleGradeSuccess(res, false),
    onError: (err) => push(`批量送批失败：${(err as Error).message}`, 'error'),
    onSettled: () => batchGradeLock.release(),
  });

  const singleGradeMutation = useMutation({
    mutationFn: (studentId: string) => {
      setGradingStudentId(studentId);
      return assignmentsApi.gradeAssignment(assignmentId, { studentIds: [studentId] });
    },
    onSuccess: (res) => handleGradeSuccess(res, true),
    onError: (err) => push(`送批失败：${(err as Error).message}`, 'error'),
    onSettled: () => {
      setGradingStudentId(null);
      singleGradeLock.release();
    },
  });

  const handleReturnSuccess = (res: ReturnAssignmentResult, isUpdate: boolean) => {
    invalidateAssignmentCaches();
    if (res.skipped.length > 0) {
      setActionFeedback({ kind: 'return', successCount: res.returnedIds.length, skipped: res.skipped });
    } else {
      setActionFeedback(null);
    }
    if (res.returnedIds.length > 0) {
      push(
        isUpdate
          ? '已更新发还结果，学生端得分与错题已同步刷新'
          : `已发还 ${res.returnedIds.length} 份答卷${res.skipped.length > 0 ? `，另有 ${res.skipped.length} 份被拦截跳过` : ''}`,
        'success',
      );
    } else if (res.skipped.length > 0) {
      push(`发还已拦截：${res.skipped[0].reason}`, 'info');
    } else {
      push('当前没有可发还的已核清答卷', 'info');
    }
  };

  const batchReturnMutation = useMutation({
    mutationFn: (teacherNote: string) =>
      assignmentsApi.returnAssignment(
        assignmentId,
        teacherNote.trim() ? { teacherNote: teacherNote.trim() } : undefined,
      ),
    onSuccess: (res) => {
      setReturnModalOpen(false);
      setBatchTeacherNote('');
      setReturnModalError(undefined);
      handleReturnSuccess(res, false);
    },
    onError: (err) => setReturnModalError((err as Error).message),
    onSettled: () => batchReturnLock.release(),
  });

  const singleReturnMutation = useMutation({
    mutationFn: (payload: { studentId: string; isUpdate: boolean }) => {
      setReturningStudentId(payload.studentId);
      return assignmentsApi
        .returnAssignment(assignmentId, { studentIds: [payload.studentId] })
        .then((res) => ({ res, isUpdate: payload.isUpdate }));
    },
    onSuccess: ({ res, isUpdate }) => handleReturnSuccess(res, isUpdate),
    onError: (err) => push(`发还失败：${(err as Error).message}`, 'error'),
    onSettled: () => {
      setReturningStudentId(null);
      singleReturnLock.release();
    },
  });

  const rosterStats = useMemo(() => {
    const roster = detail?.roster ?? [];
    const counts: Record<RosterFilter, number> = {
      all: roster.length,
      not_submitted: 0,
      submitted: 0,
      grading: 0,
      needs_review: 0,
      ready_to_return: 0,
      returned: 0,
    };
    const usernameById = new Map<string, string>();
    for (const row of roster) {
      usernameById.set(row.studentId, row.username);
      const bucket = classifyRosterRow(row);
      counts[bucket] += 1;
      if (row.state === 'returned' && row.needsReviewCount > 0) {
        counts.needs_review += 1;
      }
    }
    return { counts, usernameById };
  }, [detail?.roster]);

  const filteredRoster = useMemo(() => {
    const roster = detail?.roster ?? [];
    const keyword = rosterSearch.trim().toLowerCase();
    return roster.filter((row) => {
      if (keyword && !row.username.toLowerCase().includes(keyword)) return false;
      if (rosterFilter === 'all') return true;
      if (rosterFilter === 'needs_review') {
        return row.needsReviewCount > 0 && (row.state === 'graded' || row.state === 'returned');
      }
      return classifyRosterRow(row) === rosterFilter;
    });
  }, [detail?.roster, rosterFilter, rosterSearch]);

  if (detailQuery.isLoading) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeft className="h-3.5 w-3.5" />
            返回作业列表
          </Button>
        </div>
        <Card className="space-y-3 p-5">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-4 w-80" />
          <Skeleton className="h-10 w-full" />
        </Card>
        <Card className="space-y-2 p-5">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Card>
      </div>
    );
  }

  if (detailQuery.isError || !detail) {
    return (
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-[var(--verdict-wrong)]">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              加载作业详情失败：{(detailQuery.error as Error | null)?.message || '作业不存在或无权访问'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void detailQuery.refetch()}>
              重试
            </Button>
            <Button size="sm" variant="ghost" onClick={onBack}>
              返回作业列表
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  const gradeableCount = rosterStats.counts.submitted;
  const returnableCount = rosterStats.counts.ready_to_return;
  const needsReviewCount = rosterStats.counts.needs_review;
  const isGradingLive = detail.counts.gradingCount > 0 || rosterStats.counts.grading > 0;
  const linkedPaperTitle = detail.batch.paperId
    ? paperTitleMap.get(detail.batch.paperId) ?? '已关联试卷'
    : null;
  const isDuePast =
    Boolean(detail.dueAt) && !Number.isNaN(Date.parse(detail.dueAt!)) && Date.parse(detail.dueAt!) < Date.now();

  const filterItems: Array<{ value: RosterFilter; label: string; count: number; highlight?: boolean }> = [
    { value: 'all', label: '全部', count: rosterStats.counts.all },
    { value: 'not_submitted', label: '未交', count: rosterStats.counts.not_submitted },
    { value: 'submitted', label: '已交待批', count: rosterStats.counts.submitted },
    { value: 'grading', label: '批改中', count: rosterStats.counts.grading },
    {
      value: 'needs_review',
      label: '待核对',
      count: rosterStats.counts.needs_review,
      highlight: rosterStats.counts.needs_review > 0,
    },
    { value: 'ready_to_return', label: '待发还', count: rosterStats.counts.ready_to_return },
    { value: 'returned', label: '已发还', count: rosterStats.counts.returned },
  ];

  return (
    <div className="space-y-4" data-slot="assignment-workspace">
      {/* 顶部返回与直播批改状态条 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} className="-ml-2">
          <ArrowLeft className="h-3.5 w-3.5" />
          返回作业列表
        </Button>
        <div className="flex flex-wrap items-center gap-2">
          {isGradingLive && (
            <Badge tone="info" pulse>
              批改进行中（{rosterStats.counts.grading} 份）· 自动刷新
            </Badge>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void detailQuery.refetch()}
            disabled={detailQuery.isFetching}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', detailQuery.isFetching && 'animate-spin')} />
            刷新
          </Button>
        </div>
      </div>

      {/* 顶部作业控制卡 */}
      <Card className="overflow-hidden">
        <div className="space-y-3 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-display text-base font-semibold text-[var(--ink-primary)] break-words">
                  {detail.title}
                </h3>
                <Badge tone={detail.status === 'open' ? 'correct' : 'neutral'}>
                  {detail.status === 'open' ? '收交中' : '已截止'}
                </Badge>
                {linkedPaperTitle && (
                  <Badge tone="info">关联试卷：{linkedPaperTitle}</Badge>
                )}
                <Badge tone={detail.showAnswers ? 'correct' : 'neutral'}>
                  {detail.showAnswers ? '发还公开答案' : '发还隐藏答案'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
                <span className="font-mono-data">发布于 {formatDateTime(detail.createdAt)}</span>
                {detail.dueAt && (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 font-mono-data',
                      isDuePast && detail.status === 'open' && 'text-[var(--verdict-review)] font-medium',
                    )}
                  >
                    <CalendarClock className="h-3.5 w-3.5" />
                    截止 {formatDateTime(detail.dueAt)}
                  </span>
                )}
                <span>{detail.allowResubmit ? '允许送批前改交' : '送批前不可改交'}</span>
                <Link
                  to={`/batches/${detail.batchId}`}
                  className="inline-flex items-center gap-1 text-[var(--verdict-info)] hover:underline"
                >
                  进入批改批次
                  <ExternalLink className="h-3 w-3" />
                </Link>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={toggleStatusMutation.isPending}
                onClick={() =>
                  toggleStatusMutation.mutate(detail.status === 'open' ? 'closed' : 'open')
                }
              >
                {detail.status === 'open' ? (
                  <>
                    <Lock className="h-3.5 w-3.5" />
                    停止收交
                  </>
                ) : (
                  <>
                    <LockOpen className="h-3.5 w-3.5" />
                    重新开放收交
                  </>
                )}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setEditOpen(true)}>
                <Pencil className="h-3.5 w-3.5" />
                编辑作业
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  setDeleteError(null);
                  setDeleteOpen(true);
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除
              </Button>
            </div>
          </div>

          {detail.description && (
            <p className="whitespace-pre-wrap rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)]/65 px-3.5 py-2.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              {detail.description}
            </p>
          )}

          {/* 附件列表与公开答案开关 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-[var(--ink-secondary)]">
                <Paperclip className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                作业附件：
              </span>
              {detail.attachments.length === 0 ? (
                <span className="text-xs text-[var(--ink-muted)]">无附件</span>
              ) : (
                detail.attachments.map((att, idx) => (
                  <a
                    key={att.key}
                    href={assignmentsApi.assignmentAttachmentUrl(detail.id, idx)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface)]"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--brand)]" />
                    <span className="max-w-[180px] truncate">{att.name}</span>
                    <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                      {formatBytes(att.bytes)}
                    </span>
                  </a>
                ))
              )}
            </div>

            <div className="flex items-center gap-2.5">
              <label
                htmlFor="workspace-show-answers"
                className="cursor-pointer text-xs font-medium text-[var(--ink-secondary)]"
              >
                发还时公开答案
              </label>
              <Switch
                id="workspace-show-answers"
                checked={detail.showAnswers}
                disabled={toggleShowAnswersMutation.isPending}
                onCheckedChange={(checked) => toggleShowAnswersMutation.mutate(checked)}
              />
            </div>
          </div>
        </div>

        {/* 批量行动主栏 + 交付指标 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono-data text-xs tabular-nums">
            <span className="text-[var(--ink-primary)] font-medium">
              已交 {detail.counts.submittedCount} / 全班 {detail.counts.studentCount}
            </span>
            <span className={rosterStats.counts.grading > 0 ? 'text-[var(--verdict-info)] font-medium' : 'text-[var(--ink-muted)]'}>
              批改中 {rosterStats.counts.grading}
            </span>
            <span className={needsReviewCount > 0 ? 'text-[var(--verdict-review)] font-semibold' : 'text-[var(--ink-muted)]'}>
              待核对 {needsReviewCount}
            </span>
            <span className={returnableCount > 0 ? 'text-[var(--ink-primary)] font-medium' : 'text-[var(--ink-muted)]'}>
              待发还 {returnableCount}
            </span>
            <span className={detail.counts.returnedCount > 0 ? 'text-[var(--verdict-correct)] font-medium' : 'text-[var(--ink-muted)]'}>
              已发还 {detail.counts.returnedCount}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="brand"
              disabled={gradeableCount === 0 || batchGradeMutation.isPending || batchGradeLock.locked}
              loading={batchGradeMutation.isPending || batchGradeLock.locked}
              onClick={() => {
                if (batchGradeLock.lockedRef.current) return;
                batchGradeLock.trigger(() => batchGradeMutation.mutate());
              }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              批量送批已交作业（{gradeableCount}）
            </Button>

            <Button
              size="sm"
              variant="primary"
              disabled={returnableCount === 0 || batchReturnMutation.isPending || batchReturnLock.locked}
              onClick={() => {
                setReturnModalError(undefined);
                setReturnModalOpen(true);
              }}
            >
              <Send className="h-3.5 w-3.5" />
              批量发还已核清答卷（{returnableCount}）
            </Button>
          </div>
        </div>
      </Card>

      {/* 跳过/拦截原因提示条 */}
      {actionFeedback && actionFeedback.skipped.length > 0 && (
        <div
          role="status"
          data-slot="assignment-action-feedback"
          className="rounded-lg border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-4 py-3 text-xs text-[var(--ink-primary)]"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1.5">
              <p className="flex items-center gap-1.5 font-medium text-[var(--verdict-review)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {actionFeedback.kind === 'return'
                  ? `已发还 ${actionFeedback.successCount} 份答卷，以下 ${actionFeedback.skipped.length} 份已自动拦截跳过：`
                  : `已入队批改 ${actionFeedback.successCount} 份作业，以下 ${actionFeedback.skipped.length} 份已跳过：`}
              </p>
              <ul className="list-disc space-y-0.5 pl-5 text-[var(--ink-secondary)]">
                {actionFeedback.skipped.map((item) => (
                  <li key={`${item.studentId}-${item.reason}`}>
                    <span className="font-mono-data font-medium text-[var(--ink-primary)]">
                      {rosterStats.usernameById.get(item.studentId) ?? item.studentId}
                    </span>
                    ：{item.reason}
                  </li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setActionFeedback(null)}
              className="rounded p-1 text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 全班花名册交付矩阵 */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-default)] px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按交付状态筛选">
            {filterItems.map((item) => {
              const active = rosterFilter === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setRosterFilter(item.value)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                    active
                      ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                      : item.highlight
                        ? 'border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] text-[var(--verdict-review)] hover:bg-[var(--verdict-review-tint)]/80'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)]',
                  )}
                >
                  <span>{item.label}</span>
                  <span
                    className={cn(
                      'font-mono-data text-[11px] tabular-nums',
                      active ? 'text-white/85' : 'opacity-80',
                    )}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
          </div>

          {detail.roster.length > 0 && (
            <div className="relative w-full sm:w-44">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                value={rosterSearch}
                onChange={(e) => setRosterSearch(e.target.value)}
                placeholder="筛选学生…"
                className="h-7 pl-8 text-xs"
              />
            </div>
          )}
        </div>

        {detail.roster.length === 0 ? (
          <p className="px-5 py-10 text-center text-xs text-[var(--ink-muted)]">
            班级花名册暂无学生。把上方 6 位班级码或注册链接发到班级群，或点击「批量录入学生」添加名单。
          </p>
        ) : filteredRoster.length === 0 ? (
          <p className="px-5 py-8 text-center text-xs text-[var(--ink-muted)]">
            当前筛选条件下暂无匹配学生。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-default)]" data-slot="assignment-roster-list">
            {filteredRoster.map((row) => (
              <RosterRowItem
                key={row.studentId}
                row={row}
                batchId={detail.batchId}
                grading={gradingStudentId === row.studentId && singleGradeMutation.isPending}
                returning={returningStudentId === row.studentId && singleReturnMutation.isPending}
                disableGrade={
                  singleGradeLock.locked ||
                  singleGradeMutation.isPending ||
                  batchGradeLock.locked ||
                  batchGradeMutation.isPending
                }
                disableReturn={
                  singleReturnLock.locked ||
                  singleReturnMutation.isPending ||
                  batchReturnLock.locked ||
                  batchReturnMutation.isPending
                }
                onGrade={() => {
                  if (
                    singleGradeLock.lockedRef.current ||
                    singleGradeMutation.isPending ||
                    batchGradeLock.lockedRef.current ||
                    batchGradeMutation.isPending
                  ) {
                    return;
                  }
                  singleGradeLock.trigger(() => singleGradeMutation.mutate(row.studentId));
                }}
                onReturn={(isUpdate) => {
                  if (
                    singleReturnLock.lockedRef.current ||
                    singleReturnMutation.isPending ||
                    batchReturnLock.lockedRef.current ||
                    batchReturnMutation.isPending
                  ) {
                    return;
                  }
                  singleReturnLock.trigger(() =>
                    singleReturnMutation.mutate({ studentId: row.studentId, isUpdate }),
                  );
                }}
              />
            ))}
          </div>
        )}
      </Card>

      {/* 批量发还确认弹窗 */}
      <ModalDialog
        open={returnModalOpen}
        preventClose={batchReturnMutation.isPending || batchReturnLock.locked}
        onOpenChange={(open) => {
          if (!open && (batchReturnMutation.isPending || batchReturnLock.locked)) return;
          setReturnModalOpen(open);
          if (!open) setReturnModalError(undefined);
        }}
        title="批量发还已核清答卷"
        description={`本次将向 ${returnableCount} 名已完成核对的学生发还批改结果并自动同步错题。`}
        footer={
          <DialogActionBar error={returnModalError}>
            <Button
              type="button"
              variant="secondary"
              disabled={batchReturnMutation.isPending || batchReturnLock.locked}
              onClick={() => setReturnModalOpen(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="batch-return-assignment-form"
              variant="primary"
              loading={batchReturnMutation.isPending || batchReturnLock.locked}
            >
              确认发还（{returnableCount} 份）
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="batch-return-assignment-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (batchReturnLock.lockedRef.current) return;
            setReturnModalError(undefined);
            batchReturnLock.trigger(() => batchReturnMutation.mutate(batchTeacherNote));
          }}
          className="space-y-4"
        >
          <div className="rounded-lg border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--ink-primary)]">
            <p className="font-medium text-[var(--verdict-review)]">
              含存疑题或未批完的答卷会自动拦截跳过，保障分数准确
            </p>
            {needsReviewCount > 0 && (
              <p className="mt-1 text-[var(--ink-secondary)]">
                当前有 <span className="font-mono-data font-semibold">{needsReviewCount}</span>{' '}
                份答卷仍存在待核存疑题，发还时将自动跳过并在看板中展示跳过原因。
              </p>
            )}
          </div>

          <Field
            id="batch-return-teacher-note"
            label="统一发还评语（可选）"
            hint="填写后将附在本次所有发还答卷的教师评语栏中，学生端可见。"
          >
            <Textarea
              rows={3}
              maxLength={2000}
              value={batchTeacherNote}
              onChange={(e) => setBatchTeacherNote(e.target.value)}
              placeholder="例如：本次作业整体思路清晰，请重点订正错题本中的计算失误。"
              className="text-xs"
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 编辑作业弹窗 */}
      <AssignmentFormModal
        open={editOpen}
        onOpenChange={setEditOpen}
        mode="edit"
        classId={classId}
        classOwnerId={classOwnerId}
        className={className}
        initialAssignment={detail}
        papers={papers}
      />

      {/* 删除作业确认弹窗 */}
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open && (deleteMutation.isPending || deleteLock.locked)) return;
          setDeleteOpen(open);
          if (!open) setDeleteError(null);
        }}
        title={`确认删除作业「${detail.title}」？`}
        description="删除后将同步移除该作业关联的批改批次、学生交卷文件与批改记录，且不可恢复。"
        confirmLabel="确认删除"
        tone="danger"
        loading={deleteMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (deleteLock.lockedRef.current) return;
          setDeleteError(null);
          deleteLock.trigger(() => deleteMutation.mutate());
        }}
      />
    </div>
  );
}

function RosterRowItem({
  row,
  batchId,
  grading,
  returning,
  disableGrade,
  disableReturn,
  onGrade,
  onReturn,
}: {
  row: AssignmentRosterRow;
  batchId: string;
  grading: boolean;
  returning: boolean;
  disableGrade: boolean;
  disableReturn: boolean;
  onGrade: () => void;
  onReturn: (isUpdate: boolean) => void;
}) {
  const isFailed = row.submissionStatus === 'failed';
  const isGrading = row.state === 'grading' && !isFailed;
  const isGraded = row.state === 'graded';
  const isReturned = row.state === 'returned';
  const isSubmitted = row.state === 'submitted';
  const isNotSubmitted = row.state === 'not_submitted';
  const hasReviewBlocker = row.needsReviewCount > 0;
  const submissionLink = row.submissionId ? `/batches/${batchId}/submissions/${row.submissionId}` : null;

  return (
    <div
      data-slot="assignment-roster-row"
      data-student-id={row.studentId}
      className="flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-[var(--bg-subtle)]/45 sm:flex-row sm:items-center sm:justify-between"
    >
      {/* 左：学生信息与状态徽章 */}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
            {row.username}
          </span>

          {isNotSubmitted && <Badge tone="neutral">未交</Badge>}
          {isFailed && <Badge tone="wrong">批改失败</Badge>}
          {isSubmitted && !isFailed && <Badge tone="info">已交待批</Badge>}
          {isGrading && (
            <Badge tone="info" pulse>
              批改中
            </Badge>
          )}
          {isGraded && !isFailed && hasReviewBlocker && <Badge tone="review">待核对</Badge>}
          {isGraded && !isFailed && !hasReviewBlocker && <Badge tone="info">待发还</Badge>}
          {isReturned && (
            <Badge tone="correct">
              <CheckCircle2 className="h-3 w-3" />
              已发还
            </Badge>
          )}

          {row.revision > 1 && <Badge tone="neutral">改交 v{row.revision}</Badge>}
          {hasReviewBlocker && <Badge tone="review">待核 {row.needsReviewCount} 题</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--ink-muted)]">
          {row.fileCount > 0 && <span className="font-mono-data">{row.fileCount} 份文件</span>}
          {row.submittedAt && (
            <span className="font-mono-data">交卷 {formatDateTime(row.submittedAt)}</span>
          )}
          {row.returnedAt && (
            <span className="font-mono-data">发还 {formatDateTime(row.returnedAt)}</span>
          )}
          {row.note && <span className="truncate max-w-xs">备注：{row.note}</span>}
          {row.teacherNote && (
            <span className="truncate max-w-xs text-[var(--ink-secondary)]">
              教师评语：{row.teacherNote}
            </span>
          )}
        </div>

        {row.submissionError && (
          <p className="flex items-center gap-1 text-[11px] text-[var(--verdict-wrong)]">
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span>{row.submissionError}</span>
          </p>
        )}
      </div>

      {/* 右：得分 + 行内操作 */}
      <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end">
        <div className="min-w-[76px] text-left sm:text-right">
          {row.totalScore !== null && row.maxScore !== null ? (
            <span className="font-mono-data text-sm font-semibold tabular-nums text-[var(--ink-primary)]">
              {formatScore(row.totalScore)}
              <span className="text-xs font-normal text-[var(--ink-muted)]">
                {' '}
                / {formatScore(row.maxScore)}
              </span>
            </span>
          ) : (
            <span className="font-mono-data text-xs text-[var(--ink-muted)]">—</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isNotSubmitted && (
            <span className="text-[11px] text-[var(--ink-muted)]">等待学生提交</span>
          )}

          {(isSubmitted || isFailed) && (
            <>
              {isFailed && submissionLink && (
                <Link
                  to={submissionLink}
                  className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'whitespace-nowrap')}
                >
                  查看详情
                </Link>
              )}
              <Button
                size="sm"
                variant="brand"
                loading={grading}
                disabled={disableGrade && !grading}
                onClick={onGrade}
              >
                <Play className="h-3 w-3" />
                {isFailed ? '重新送批' : '送批'}
              </Button>
            </>
          )}

          {isGrading && submissionLink && (
            <Link
              to={submissionLink}
              className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'whitespace-nowrap')}
            >
              查看进度
            </Link>
          )}

          {isGraded && !isFailed && hasReviewBlocker && (
            <div className="flex flex-wrap items-center gap-1.5">
              {submissionLink && (
                <Link
                  to={submissionLink}
                  className={cn(buttonVariants({ variant: 'brand', size: 'sm' }), 'whitespace-nowrap')}
                >
                  去核对
                </Link>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled
                title="请先核清存疑题"
                aria-label={`${row.username} 发还（请先核清存疑题）`}
              >
                发还
              </Button>
              <span className="text-[11px] font-medium text-[var(--verdict-review)] whitespace-nowrap">
                请先核清存疑题
              </span>
            </div>
          )}

          {isGraded && !isFailed && !hasReviewBlocker && (
            <>
              {submissionLink && (
                <Link
                  to={submissionLink}
                  className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'whitespace-nowrap')}
                >
                  去核对 / 改分
                </Link>
              )}
              <Button
                size="sm"
                variant="primary"
                loading={returning}
                disabled={disableReturn && !returning}
                onClick={() => onReturn(false)}
              >
                <Send className="h-3 w-3" />
                发还
              </Button>
            </>
          )}

          {isReturned && (
            <>
              {submissionLink && (
                <Link
                  to={submissionLink}
                  className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'whitespace-nowrap')}
                >
                  去核对 / 改分
                </Link>
              )}
              <Button
                size="sm"
                variant="secondary"
                loading={returning}
                disabled={disableReturn && !returning}
                onClick={() => onReturn(true)}
              >
                <RefreshCw className="h-3 w-3" />
                更新发还
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
