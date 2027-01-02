import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { patchSearchParams } from '@/lib/urlState';
import { RotateCw, Download, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { formatPercent, formatScore, getSubmissionStatusMeta } from '@/lib/format';
import { ErrorDiagnosticPanel } from '@/components/ErrorDiagnosticPanel';
import { CompactTaskProgress, resolveTaskStartedAt } from '@/components/TaskProgressPanel';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import { masteryBySubmission } from '../../mistakes/assessment';
import { BatchOnlineAssignmentRoster } from '../BatchOnlineAssignmentSection';
import { ClaimStudent } from './ClaimStudent';
import { UnclaimedSubmissionsBanner } from './UnclaimedSubmissionsBanner';
import type { useSubmissionActions } from './useSubmissionActions';
import type { useAnswerImport } from './useAnswerImport';
import type { LoadedBatch } from './useBatchDetail';

export function SubmissionList({ detail, actions, uploads }: {
  detail: LoadedBatch;
  actions: ReturnType<typeof useSubmissionActions>;
  uploads: ReturnType<typeof useAnswerImport>;
}) {
  const { push } = useToast();
  const navigate = useNavigate();
  const { assignmentDetail, isUploadBatch, assignmentReady, assignmentActions, batch, submissions, statsQuery } = detail;
  const { setDeleteSubTarget, retrySubLock, retrySubMutation } = actions;
  const { rosterQuery } = uploads;
  const [, setParams] = useSearchParams();
  const mastery = useMemo(() => masteryBySubmission(statsQuery?.data ?? []), [statsQuery?.data]);
  const rosterSubmissionIdSet = new Set(
    (assignmentDetail?.roster ?? [])
      .map((r) => r.submissionId)
      .filter((id): id is string => Boolean(id)),
  );
  const displayedSubmissions = assignmentDetail
    ? submissions.filter((s) => !rosterSubmissionIdSet.has(s.id))
    : submissions;

  return (
    <div className="space-y-4">
      {assignmentDetail && (
        <BatchOnlineAssignmentRoster
          detail={assignmentDetail}
          actions={assignmentActions}
        />
      )}

      {isUploadBatch && batch.classId && (
        <UnclaimedSubmissionsBanner
          batchId={batch.id}
          classId={batch.classId}
          submissions={displayedSubmissions}
        />
      )}

      {(isUploadBatch || displayedSubmissions.length > 0) && (
        <Card className="overflow-hidden">
          {assignmentDetail && displayedSubmissions.length > 0 && (
            <div className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs font-medium text-[var(--ink-secondary)]">
              教师额外补传答卷（{displayedSubmissions.length}）
            </div>
          )}
          {displayedSubmissions.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
              暂无答卷。把学生试卷拖到上方虚线框内即可自动开始批改。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-xs font-medium text-[var(--ink-secondary)]">
                  <tr>
                    <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">学生 / 答卷</th>
                    <th className="hidden whitespace-nowrap px-3 py-2.5 sm:table-cell sm:px-4">文件 / 页数</th>
                    <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">批改状态</th>
                    <th className="whitespace-nowrap px-3 py-2.5 sm:px-4">得分</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right sm:px-4">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {displayedSubmissions.map((sub) => {
                    const meta = getSubmissionStatusMeta(sub.status);
                    return (
                      <tr key={sub.id} className="hover:bg-[var(--bg-subtle)]/50">
                        <td className="min-w-[140px] px-3 py-3.5 sm:px-4">
                          <p className="text-[15px] font-semibold text-[var(--ink-primary)]">{sub.label}</p>
                          {isUploadBatch && (!batch.classId ? (
                            <button className="hb-link" onClick={() => patchSearchParams(setParams, { settings: 'class' })}>
                              先关联班级，再认领
                            </button>
                          ) : rosterQuery.isError ? (
                            <button className="hb-link" onClick={() => void rosterQuery.refetch()}>重试加载名单</button>
                          ) : (
                            <ClaimStudent sub={sub} students={rosterQuery.data} classId={batch.classId} />
                          ))}
                          <span className="block font-mono-data sm:hidden">
                            {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                          </span>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 font-mono-data text-[12.5px] text-[var(--ink-secondary)] sm:table-cell sm:px-4">
                          {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 sm:px-4">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={meta.tone} pulse={meta.pulse}>
                              {meta.label}
                            </Badge>
                            {sub.needsReviewCount > 0 && sub.status === 'done' && (
                              <Badge tone="wrong">{sub.needsReviewCount} 题待裁定</Badge>
                            )}
                          </div>
                          {(sub.status === 'queued' || sub.status === 'grading') && (
                            <CompactTaskProgress
                              mode="grade"
                              status={sub.status}
                              progressText={sub.progressText}
                              pageCount={sub.pageCount}
                              startedAt={resolveTaskStartedAt(sub.createdAt, sub.updatedAt)}
                              className="mt-2 max-w-xs"
                            />
                          )}
                          {(sub.status === 'failed' || sub.error) && (
                            <ErrorDiagnosticPanel
                              error={sub.error}
                              submissionLabel={sub.label}
                              variant="inline"
                            />
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3.5 font-mono-data text-[16px] font-bold tabular-nums text-[var(--ink-primary)] sm:px-4">
                          {sub.totalScore !== null && (sub.maxScore === null || sub.maxScore > 0 || sub.totalScore > 0) ? (
                            <>
                              {formatScore(sub.totalScore)}
                              {sub.maxScore !== null && (
                                <span className="text-[12.5px] font-normal text-[var(--ink-muted)]">
                                  {' '}
                                  / {formatScore(sub.maxScore)}
                                </span>
                              )}
                            </>
                          ) : sub.status === 'done' ? (
                            mastery.has(sub.id) ? (
                              <span className="text-sm font-semibold text-[var(--ink-primary)]">
                                掌握 {formatPercent(mastery.get(sub.id)!)}
                              </span>
                            ) : (
                              <span className="font-sans text-xs font-normal text-[var(--ink-muted)]">按对错批阅</span>
                            )
                          ) : (
                            <span className="text-[var(--ink-muted)]">—</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 sm:px-4">
                          <div className="flex items-center justify-end gap-1.5">
                            {(sub.status === 'queued' || sub.status === 'grading') && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="max-sm:min-h-[40px]"
                                onClick={() =>
                                  navigate(`/batches/${batch.id}/submissions/${sub.id}`)
                                }
                              >
                                查看进度
                              </Button>
                            )}
                            {sub.status === 'done' && (
                              <>
                                <Button
                                  size="sm"
                                  variant={sub.needsReviewCount > 0 ? 'brand' : 'secondary'}
                                  className="max-sm:min-h-[40px]"
                                  onClick={() =>
                                    navigate(
                                      `/batches/${batch.id}/submissions/${sub.id}${
                                        sub.needsReviewCount > 0 ? '?filter=review' : ''
                                      }`,
                                    )
                                  }
                                >
                                  {sub.needsReviewCount > 0 ? '去确认改分' : '查看/改分'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="导出红笔批注 PDF"
                                  className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                                  onClick={() =>
                                    void api
                                      .downloadSubmissionPdf(sub.id, sub.label)
                                      .catch((e) => push((e as Error).message, 'error'))
                                  }
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            )}
                            {sub.status === 'failed' && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="max-sm:min-h-[40px]"
                                onClick={() =>
                                  navigate(`/batches/${batch.id}/submissions/${sub.id}`)
                                }
                              >
                                查看详情
                              </Button>
                            )}
                            {assignmentReady && (sub.status === 'failed' || sub.status === 'done') && (
                              <Button
                                size="sm"
                                variant="ghost"
                                title="整卷重新批改"
                                className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                                disabled={retrySubMutation.isPending || retrySubLock.locked}
                                onClick={() =>
                                  retrySubLock.trigger(() => retrySubMutation.mutate(sub.id))
                                }
                              >
                                <RotateCw className="h-3.5 w-3.5" />
                                {sub.status === 'failed' ? '重试' : ''}
                              </Button>
                            )}
                            {assignmentReady && sub.status !== 'grading' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                title="删除答卷"
                                className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-wrong)]"
                                onClick={() =>
                                  setDeleteSubTarget({ id: sub.id, label: sub.label })
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
