import { Link } from 'react-router-dom';
import { ArrowRight, CalendarClock, Trash2 } from 'lucide-react';
import { formatDateTime, formatScore } from '@/lib/format';
import { Checkbox } from '@/components/ui/controls';
import { cn } from '@/components/ui/utils';
import { formatAssessmentDisplayTitle } from '../../desk/useDeskSnapshot';
import type { TeacherDeskModel } from '../BatchesPage';

export function AssessmentRow({ model, item }: { item: TeacherDeskModel['ledger']['items'][number]; model: TeacherDeskModel }) {
  const { navigate, focusedLink, batchesQuery, assignmentsQuery } = model.route;
  const { reports, focus } = model.ledger;

  const { row, meta } = item;
  const { classMap, paperMap, batchManagement, manageRowById } = model.ledger;
  const completed = focus?.row.batchId === row.batchId
    ? focus.submissions.filter(paper => paper.status === 'done' && paper.maxScore && paper.maxScore > 0 && paper.totalScore != null)
    : [];
  const average = completed.length && completed.every(paper => paper.maxScore === completed[0].maxScore)
    ? completed.reduce((sum, paper) => sum + (paper.totalScore ?? 0), 0) / completed.length
    : null;
  const displayTitle = formatAssessmentDisplayTitle(row.title, row.createdAt);
  const clsName =
    (row.classId ? classMap.get(row.classId) : null) ?? row.assignment?.className ?? null;
  const pName = row.paperId ? paperMap.get(row.paperId) : null;
  const bc = row.batch?.counts;
  const ac = row.assignment?.counts;
  const { reviewTopics, reviewPapers, failedCount, returnableCount, ungradedCount } = meta;

  const isDuePast =
    Boolean(row.assignment?.dueAt) &&
    !Number.isNaN(Date.parse(row.assignment!.dueAt!)) &&
    Date.parse(row.assignment!.dueAt!) < Date.now();
  const isChecked = batchManagement.selectedIds.has(row.batchId);
  const isDeleting = batchManagement.busy(row.batchId);
  const manageRow = manageRowById.get(row.batchId);

  return (
    <article
      key={row.batchId}
      data-slot="assessment-ledger-row"
      data-attention={meta.needsAttention ? 'true' : 'false'}
      className={cn(
        'group relative px-2 py-3 sm:px-3 sm:py-2.5 transition-colors hover:bg-[var(--bg-subtle)]/80 focus-within:bg-[var(--bg-subtle)]/80 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-[var(--brand)]',
        failedCount > 0 && 'shadow-[inset_2px_0_0_var(--verdict-wrong)]',
        meta.review && !failedCount && 'shadow-[inset_2px_0_0_var(--verdict-review)]',
        isChecked && 'bg-[var(--brand-tint)]/45',
        isDeleting && 'opacity-60',
      )}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        {/* 左侧：复选框 + 三级内容主角标题与五级元数据 */}
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center sm:gap-3">
          <label
            className="relative z-10 flex shrink-0 cursor-pointer items-center max-sm:-ml-1.5 max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:justify-center sm:py-1"
            onClick={(event) => event.stopPropagation()}
          >
            <Checkbox
              aria-label={`选择任务 ${displayTitle}`}
              checked={isChecked}
              disabled={isDeleting}
              onCheckedChange={(checked) => batchManagement.select(row.batchId, Boolean(checked))}
            />
          </label>
          <div className="min-w-0 flex-1">
            <h2 className="break-all text-[15.5px] sm:text-[16px] font-semibold leading-snug text-[var(--ink-primary)] transition-colors group-hover:text-[var(--brand)]">
              <Link
                id={`batch-link-${row.batchId}`}
                to={`/batches/${row.batchId}${reports ? '?tab=stats' : ''}`}
                onFocus={(event) => { focusedLink.current = event.currentTarget; }}
                onBlur={({ currentTarget }) => {
                  queueMicrotask(() => {
                    if (focusedLink.current === currentTarget) focusedLink.current = null;
                  });
                }}
                className="after:absolute after:inset-0 focus:outline-none"
              >
                {displayTitle}
              </Link>
            </h2>

            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-[var(--ink-muted)] max-sm:min-h-[42px]">
              {row.assignment ? (
                <>
                  <span className="font-medium text-[var(--brand-ink)]">
                    {clsName ? `${clsName} · ` : ''}班级在线收卷
                  </span>
                  <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                    ·
                  </span>
                  <span
                    className={
                      row.assignment.status === 'open'
                        ? 'font-medium text-[var(--verdict-correct)]'
                        : 'text-[var(--ink-muted)]'
                    }
                  >
                    {row.assignment.status === 'open' ? '收交中' : '已截止'}
                  </span>
                  {row.assignment.dueAt && (
                    <>
                      <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                        ·
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 font-mono-data text-[12px]',
                          isDuePast && row.assignment.status === 'open'
                            ? 'font-medium text-[var(--verdict-review)]'
                            : 'text-[var(--ink-muted)]',
                        )}
                      >
                        <CalendarClock className="h-3 w-3" />
                        截止 {formatDateTime(row.assignment.dueAt)}
                      </span>
                    </>
                  )}
                </>
              ) : !assignmentsQuery.isSuccess ? (
                <span className="text-[var(--ink-muted)]">{assignmentsQuery.isError ? '作业类型待确认' : '作业类型同步中'}</span>
              ) : row.classId ? (
                <span className="font-medium text-[var(--ink-secondary)]">
                  {clsName ? `${clsName} · ` : ''}教师传卷
                </span>
              ) : (
                <span className="text-[var(--ink-muted)]">教师传卷 · 自由直批</span>
              )}

              {pName && (
                <>
                  <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                    ·
                  </span>
                  <span className="max-w-[220px] truncate text-[var(--ink-muted)]">
                    试卷：{pName}
                  </span>
                </>
              )}

              <span aria-hidden="true" className="hidden sm:inline text-[var(--border-strong)]">
                ·
              </span>
              <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                {formatDateTime(row.createdAt)}
              </span>
            </div>
          </div>
        </div>

        {/* 右侧：核心行动标签 + 等宽数字锚点 + 单条删除入口 */}
        <div className="flex min-h-[24px] flex-wrap items-center gap-x-3 gap-y-1.5 sm:max-w-[55%] sm:justify-end">
          {average !== null && (
            <span className="text-[13px] tabular-nums text-[var(--ink-secondary)]">均分 {formatScore(average)}</span>
          )}
          {meta.review && (
            <button type="button" className="relative z-10 cursor-pointer py-1 text-[13px] font-semibold text-[var(--verdict-review)] hover:underline"
              onClick={() => navigate(`/batches/${row.batchId}/review`)}>
              {row.assignment && (reviewTopics ? '批次 ' : '线上 ')}{reviewTopics || reviewPapers} 份待复核 →
            </button>
          )}

          {failedCount > 0 && (
            <span className="inline-flex items-center font-mono-data text-[13px] font-semibold tabular-nums text-[var(--verdict-wrong)]">
              失败 {failedCount}
            </span>
          )}

          {ungradedCount > 0 && (
            <span className="inline-flex items-center font-mono-data text-[13px] font-semibold tabular-nums text-[var(--brand-ink)]">
              {ungradedCount} 份待送批
            </span>
          )}

          {batchesQuery.isSuccess && returnableCount > 0 && (
            <span className="inline-flex items-center text-[13px] font-semibold text-[var(--verdict-correct)]">
              线上待发还 {returnableCount} 份
            </span>
          )}

          {row.assignment && ac ? (
            <div className="flex flex-col gap-0.5 text-[12px] tabular-nums text-[var(--ink-secondary)] sm:items-end">
              {bc && bc.total > 0 && <span>批次已收 {bc.total} 份</span>}
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span>线上已交 {ac.submittedCount}/{ac.studentCount}</span>
                {ac.returnedCount > 0 && (
                  <span className="font-medium text-[var(--verdict-correct)]">
                    线上已发还 {ac.returnedCount}/{ac.submittedCount}
                  </span>
                )}
              </div>
            </div>
          ) : bc && !assignmentsQuery.isSuccess ? (
            <span className="text-xs tabular-nums text-[var(--ink-secondary)]">
              已批改 {bc.done} 份
            </span>
          ) : bc ? (
            <div className="inline-flex items-baseline gap-2">
              <span className="font-mono-data text-[15px] font-semibold tabular-nums text-[var(--ink-primary)]">
                <span className="mr-1 font-sans text-[12px] font-normal text-[var(--ink-muted)]">
                  {meta.review ? '已批改' : '已完成'}{' '}
                </span>
                {bc.done}/{bc.total}
                <span className="ml-0.5 font-sans text-[12px] font-normal text-[var(--ink-muted)]">
                  {' '}份
                </span>
              </span>
              {row.batch?.published && (
                <span className="text-[12px] font-medium text-[var(--verdict-correct)]">已发布</span>
              )}
            </div>
          ) : null}

          {manageRow && (
            <div
              className="relative z-10 inline-flex"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                aria-label={`删除任务 ${displayTitle}`}
                title={`删除「${displayTitle}」`}
                disabled={isDeleting}
                onClick={(event) => {
                  event.stopPropagation();
                  batchManagement.prepare([manageRow], event.currentTarget);
                }}
                className="inline-flex h-8 w-8 max-sm:min-h-[40px] max-sm:min-w-[40px] items-center justify-center rounded-[4px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {!meta.review && (
            <span className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--brand)]" aria-hidden="true">
              {reports ? '查看讲评' : '查看详情'} <ArrowRight className="size-4" />
            </span>
          )}
        </div>
      </div>
    </article>
  );
}
