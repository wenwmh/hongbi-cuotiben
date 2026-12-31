import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle, ArrowRight, CheckCircle2, ClipboardCheck, Clock, FileCode2, Plus, RotateCw, Trash2,
} from 'lucide-react';
import { DOCX_MIME } from '@hongbi/schema';
import { formatDateTime, formatScore, getPaperStatusMeta } from '@/lib/format';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { CompactTaskProgress, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { StaggerItem, StaggerList } from '@/components/ui/motion';
import { Badge, Button, Card, EmptyState } from '@/components/ui/primitives';
import { Checkbox, Skeleton } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { paperEditorPath } from '../../bank/usePaperList';
import { PaperActions } from '../PaperDeletion';
import { BatchProgress } from '../LibraryBatch';
import type { PaperLibrary } from './usePaperLibrary';

export function PaperList({ library, create }: { library: PaperLibrary; create: () => void }) {
  const navigate = useNavigate();
  const {
    classId, papersQuery, papers, visiblePapers, deletion, retryMutation, promoteToLibraryMutation,
  } = library;

  if (papersQuery.isLoading) return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <Card key={i} className="p-5 space-y-3">
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-8 w-full" />
        </Card>
      ))}
    </div>
  );
  if (papersQuery.isError) return (
    <EmptyState
      icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
      title="加载试卷失败"
      description={(papersQuery.error as Error).message}
      action={
        <Button variant="secondary" onClick={() => void papersQuery.refetch()}>
          重试
        </Button>
      }
    />
  );
  if (!papers.length) return (
    <>
      <BatchProgress batch={deletion.batch} />
      <EmptyState
        icon={<FileCode2 className="h-7 w-7" />}
        title="还没有电子试卷"
        description="上传空白试卷（可选附参考答案），或直接导入 Word (.docx) 试卷，自动转为可编辑电子题库与清晰配图。"
        action={
          <Button variant="primary" onClick={create}>
            <Plus className="h-4 w-4" />
            上传第一份试卷
          </Button>
        }
      />
    </>
  );
  return (
    <>
      <PaperActions deletion={deletion} total={visiblePapers.length} />
      <StaggerList className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {visiblePapers.map((p, index) => {
          const meta = getPaperStatusMeta(p.status);
          const isRunning = p.status === 'queued' || p.status === 'extracting';
          const isDraft = p.sourceKind === 'draft';
          const deleting = deletion.batch.busy(p.id);
          const job = deletion.batch.byId.get(p.id);
          return (
            <StaggerItem key={p.id} index={index} className="flex">
              <Card
                className={cn(
                  'group relative flex w-full flex-col justify-between p-5 hover:border-[var(--border-strong)] focus-within:border-[var(--brand)] focus-within:ring-2 focus-within:ring-[var(--brand)]',
                  isRunning && 'border-[var(--verdict-info-border)]',
                  !isRunning && isDraft && 'border-[var(--verdict-review-border)]',
                )}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <Checkbox className="relative z-10 mt-1 shrink-0 after:absolute after:-inset-2 max-sm:h-5 max-sm:w-5"
                      aria-label={`选择试卷 ${p.title}`} disabled={isRunning || deleting}
                      checked={!isRunning && deletion.ids.has(p.id)}
                      onCheckedChange={(value) => deletion.select(p.id, value === true)} />
                    <h2 className="min-w-0 flex-1 break-all font-serif text-base font-semibold text-[var(--ink-primary)]">
                      {deleting ? <span>{p.title} · {job?.state}</span> : <Link
                        to={paperEditorPath(p.id, classId)}
                        className="rounded-[3px] after:absolute after:inset-0 hover:text-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                      >
                        {p.title}
                      </Link>}
                    </h2>
                    <div className="flex shrink-0 items-center gap-1">
                      {isDraft && <Badge tone="review">草稿卷</Badge>}
                      <Badge tone={meta.tone} pulse={meta.pulse}>
                        {meta.label}
                      </Badge>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                    {p.subject && <Badge tone="neutral">{p.subject}</Badge>}
                    {(p.questionCount ?? 0) > 0 && (
                      <Badge tone="info">
                        {p.questionCount} 题{p.totalScore != null && p.totalScore > 0 ? ` · ${formatScore(p.totalScore)} 分` : ''}
                      </Badge>
                    )}
                    {p.sourceFiles.length > 0 && p.sourceFiles.every((f) => f.mime === DOCX_MIME) ? (
                      <Badge tone="info">Word 直导</Badge>
                    ) : (
                      (p.sourceFiles.length > 1 || p.pageCount === 0) && p.sourceFiles.length > 0 && (
                        <Badge tone="neutral">{p.sourceFiles.length} 份原卷</Badge>
                      )
                    )}
                    {p.pageCount > 0 && <Badge tone="neutral">{p.pageCount} 页</Badge>}
                    {p.answerFiles.length > 0 && <Badge tone="info">含参考答案</Badge>}
                  </div>

                  {job?.error && (
                    <div role="alert" className="relative z-10 mt-2 text-xs text-[var(--verdict-wrong)]">
                      {job.error}
                      {!isRunning && <Button variant="ghost" size="sm" onClick={(event) => deletion.prepare([p], event.currentTarget)}>重试删除</Button>}
                    </div>
                  )}
                  {isRunning && (
                    <CompactTaskProgress
                      mode="extract"
                      status={p.status}
                      progressText={p.progressText}
                      pageCount={p.pageCount}
                      startedAt={resolveTaskStartedAt(p.createdAt, p.updatedAt)}
                      className="mt-3 rounded-[4px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] px-3 py-2"
                    />
                  )}
                  {(p.status === 'failed' || p.error) && (
                    <div className="relative z-10 mt-2.5" onClick={(e) => e.stopPropagation()}>
                      <ErrorDiagnosticPanel
                        error={p.error}
                        submissionLabel={p.title}
                        variant="inline"
                      />
                    </div>
                  )}
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-y-2 border-t border-[var(--border-default)] pt-3 text-xs text-[var(--ink-muted)]">
                  <span className="inline-flex items-center gap-1 font-mono-data">
                    <Clock className="h-3 w-3" />
                    {formatDateTime(p.createdAt)}
                  </span>
                  {!deleting && <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    {isDraft && p.status === 'done' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        title="将草稿卷转为正式试卷，题目入库状态另行管理"
                        className="relative z-10 max-sm:min-h-[40px]"
                        loading={
                          promoteToLibraryMutation.isPending && promoteToLibraryMutation.variables === p.id
                        }
                        onClick={() => promoteToLibraryMutation.mutate(p.id)}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 text-[var(--brand)]" />
                        转为正式卷
                      </Button>
                    )}
                    {p.status === 'done' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="relative z-10 max-sm:min-h-[40px]"
                        onClick={() => navigate(`/batches?create=assignment&paperId=${encodeURIComponent(p.id)}`)}
                      >
                        布置作业
                      </Button>
                    )}
                    {p.status === 'done' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="用此试卷发起阅卷"
                        className="relative z-10 max-sm:min-h-[40px]"
                        onClick={() => navigate(`/batches?paperId=${p.id}`)}
                      >
                        <ClipboardCheck className="h-3.5 w-3.5" />
                        去阅卷
                      </Button>
                    )}
                    {p.status === 'failed' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={retryMutation.isPending}
                        className="relative z-10 max-sm:min-h-[40px]"
                        onClick={() => retryMutation.mutate(p.id)}
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                        重试
                      </Button>
                    )}
                    {!isRunning && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="relative z-10 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:ml-1 text-[var(--verdict-wrong)]"
                        aria-label={`删除试卷 ${p.title}`}
                        onClick={(event) => deletion.prepare([p], event.currentTarget)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 text-xs font-medium',
                        isRunning
                          ? 'text-[var(--verdict-info)] group-hover:text-[var(--brand)]'
                          : 'text-[var(--ink-secondary)] group-hover:text-[var(--brand)]',
                      )}
                    >
                      {isRunning ? '查看进度' : '校对'}
                      <ArrowRight className="h-3 w-3" />
                    </span>
                  </div>}
                </div>
              </Card>
            </StaggerItem>
          );
        })}
      </StaggerList>
    </>
  );
}
