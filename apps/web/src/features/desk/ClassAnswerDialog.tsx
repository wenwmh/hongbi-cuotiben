import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { X } from 'lucide-react';
import { IconButton } from '@/components/ui/icon-button';
import { Select, Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { importSourcePath, matchRosterStudent } from '@/lib/classAnswerImport';
import { MAX_UPLOAD_FILENAME_LENGTH, validateFileGroup } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { newRequestId } from '@/lib/requestId';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  answerStudent,
  answerUploadFiles,
  buildAnswerRows,
  confirmAnswer,
  pendingAnswer,
  type AnswerRow,
} from './classAnswerRows';
import { retryRequestOn429 } from '../batches/classAnswerUploadQueue';

// 从首页带入的学生答卷在批次创建后逐份提交，和创建批次时上传的参考卷分开。
export function ClassAnswerDialog({ batchId, classId, files }: { batchId: string; classId: string; files: File[] }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const rosterKey = ['class', classId, 'students'];
  const roster = useQuery({
    queryKey: rosterKey,
    queryFn: () => api.listClassStudents(classId),
    enabled: Boolean(classId),
  });
  const [rows, setRows] = useState(() => buildAnswerRows(files, []));
  const rosterGrouped = useRef(false);
  const [error, setError] = useState('');
  const upload = useSubmitLock();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const students = roster.data ?? [];
  useEffect(() => {
    if (!roster.data || rosterGrouped.current) return;
    rosterGrouped.current = true;
    setRows((previous) => {
      const untouched = previous.every(
        (row) => row.state.status === 'unsent' && !row.state.studentId,
      );
      return untouched ? buildAnswerRows(files, roster.data ?? []) : previous;
    });
  }, [files, roster.data]);
  const bindings = rows.map((row) => answerStudent(row, students, classId));
  const rosterMatches = rows.map((row) => matchRosterStudent(row.sourceName, students));
  const assigned = bindings.map((student) => student?.id).filter(Boolean);
  const duplicate = assigned.length !== new Set(assigned).size;
  const unnamed = rows.some((row) => !row.name.trim());
  const done = rows.filter(({ state }) => state.status === 'confirmed').length;
  const retryGrading = rows.some(({ state }) => state.status === 'confirmed' && state.needsRun);
  const pending = rows.some(({ state }) => state.status === 'pending_ack');
  const blocked = rows.find((row) => row.blockedReason);
  const canSubmit = !blocked && !unnamed && !duplicate && !bindings.includes(undefined);
  const action = retryGrading ? '继续批改' : `提交批改（${rows.length - done} 份）`;
  const update = (row: AnswerRow) => {
    setRows((previous) => previous.map((item) => item.key === row.key ? row : item));
  };
  const finish = () => {
    void client.invalidateQueries({ queryKey: ['batch', batchId] });
    void client.invalidateQueries({ queryKey: ['batches'] });
    navigate(`/batches/${batchId}`);
  };
  const submit = async () => {
    setError('');
    const epoch = getSessionEpoch();
    controller.current = new AbortController();
    const { signal } = controller.current;
    const stopped = () => signal.aborted || getSessionEpoch() !== epoch;
    try {
      for (const [index, row] of rows.entries()) {
        let state = row.state;
        if (state.status === 'unsent') {
          const uploadFiles = answerUploadFiles(row);
          const prepared = await prepareMultipartFiles(uploadFiles, { signal });
          if (stopped()) return;
          const latest = client.getQueryData<typeof students>(rosterKey) ?? [];
          const student = answerStudent(row, latest, classId);
          if (!student || student.id !== bindings[index]?.id || student.username !== bindings[index]?.username) {
            setError('学生名单已更新，请核对剩余答卷后继续。');
            return;
          }
          // 首次发送时保存实际上传的文件（含压缩结果），重放不再匹配名单或处理文件。
          state = pendingAnswer(row, student, prepared, newRequestId());
          update({ ...row, state });
        }
        if (state.status === 'pending_ack') {
          const pendingRequest = state.request;
          let submission;
          try {
            submission = await retryRequestOn429(
              () => api.createSubmission(batchId, pendingRequest, { signal }),
              {
                signal,
                onRetry: (retry, delayMs) => {
                  if (!stopped()) setError(`上传遇到限流，${delayMs} ms 后自动重试（第 ${retry} 次）`);
                },
              },
            );
            if (!stopped()) setError('');
          } catch (err) {
            // 重放被拒绝也不能排除前一次已落库。仅首次明确拒收时退回可编辑状态。
            const rejected = err instanceof ApiError && [400, 403, 413, 415, 422].includes(err.status);
            if (row.state.status === 'unsent' && rejected && !stopped()) update(row);
            throw err;
          }
          if (stopped()) return;
          if (!submission?.id) throw new Error('未收到答卷编号，请再次确认上传。');
          state = confirmAnswer(state, submission, students);
          update({ ...row, state });
          if (state.student.id !== bindings[index]?.id) {
            setError('已提交答卷的学生有变化，请进入阅卷核对归属。');
            return;
          }
        } else if (state.needsRun) {
          // 上次启动批改的响应可能丢失，先核对已创建答卷的状态。
          const current = await api.getSubmission(state.submissionId);
          if (stopped()) return;
          if (current.status !== 'failed') {
            update({ ...row, state: { ...state, needsRun: false } });
            continue;
          }
        }
        if (state.needsRun) {
          await api.runSubmission(state.submissionId, undefined, { signal });
          if (stopped()) return;
          update({ ...row, state: { ...state, needsRun: false } });
        }
      }
      finish();
    } catch (err) {
      if (!stopped() && !(err instanceof StaleSessionError)) {
        setError((err as Error).message);
      }
    }
  };
  return (
    <ModalDialog open preventClose={upload.locked || pending} onOpenChange={(open) => { if (!open) finish(); }}
      title="确认全班答卷" description="每个学生组按一份多页答卷批改；ZIP 或文件夹已按父目录自动聚合，请核对页序与学生归属。"
      footer={
        <DialogActionBar error={error}>
          {upload.locked ? (
            <Button className="max-sm:min-h-[44px]" onClick={() => controller.current?.abort()}>暂停上传</Button>
          ) : (
            <Button className="max-sm:min-h-[44px]" onClick={finish}>{pending ? '进入阅卷核对，跳过剩余文件' : '跳过剩余文件，进入阅卷'}</Button>
          )}
          {(done < rows.length || retryGrading) && (
            <Button className="max-sm:min-h-[44px]" variant="primary" disabled={upload.locked || !canSubmit} onClick={() => void upload.run(submit)}>
              {upload.locked ? `已提交 ${done}/${rows.length}` : action}
            </Button>
          )}
        </DialogActionBar>
      }>
      {roster.isError && <Button onClick={() => void roster.refetch()}>重新加载学生名单</Button>}
      {blocked && <p role="alert" className="border-l-2 border-[var(--verdict-wrong)] pl-2 text-sm text-[var(--verdict-wrong)]">{blocked.blockedReason}</p>}
      {duplicate && <p role="alert">一位学生只能绑定一份答卷，请检查重复选择。</p>}
      {unnamed && <p role="alert">请填写答卷文件名。</p>}
      <ol className="divide-y divide-[var(--border-default)] text-sm text-[#12161F]">
        {rows.map((row, index) => {
          const { state } = row;
          const number = index + 1;
          const rosterMatch = rosterMatches[index];
          return (
            <li key={row.key} className="flex flex-wrap items-center gap-2 py-2">
              {state.status === 'unsent' ? (
                <label className="flex min-w-28 flex-1 items-center rounded-[4px] border border-[var(--border-default)] bg-white px-2 transition-colors focus-within:border-[var(--brand)]">
                  <input aria-label={`第 ${number} 份答卷文件名`} disabled={upload.locked}
                    className="min-w-0 flex-1 bg-transparent py-2 outline-none" value={row.name}
                    maxLength={MAX_UPLOAD_FILENAME_LENGTH - row.extension.length}
                    onChange={(event) => update({ ...row, name: event.target.value })} />
                  <span className="text-[var(--ink-muted)]">{row.extension}</span>
                </label>
              ) : (
                <span className="min-w-28 flex-1 break-all">{row.name.trim()}{row.extension}</span>
              )}
              {importSourcePath(row.files[0]) !== row.files[0].name && (
                <small className="basis-full break-all text-[var(--ink-muted)]">{importSourcePath(row.files[0])}</small>
              )}
              {row.files.length > 1 && (
                <span className="inline-flex items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-data text-[11px] text-[var(--ink-secondary)]">
                  {row.files.length} 页
                </span>
              )}
              {classId && state.status === 'unsent' && (
                <Select aria-label={`第 ${number} 份答卷对应学生`} disabled={upload.locked || roster.isPending}
                  className={`max-w-[45%] rounded-[4px] border bg-white p-2 transition-colors ${
                    rosterMatch?.kind === 'confirm'
                      ? 'border-[var(--verdict-review)] bg-[var(--verdict-review-tint)]/40'
                      : 'border-[var(--border-strong)]'
                  }`}
                  value={bindings[index]?.id ?? 'pending'}
                  onChange={(event) => update({ ...row, state: { status: 'unsent', studentId: event.target.value } })}>
                  <option disabled value="pending">选择学生</option>
                  <option value="">不绑定学生</option>
                  {students.map((student) => <option key={student.id} value={student.id}>{student.displayName && student.displayName !== student.username ? `${student.displayName}（${student.username}）` : student.username}</option>)}
                </Select>
              )}
              {rosterMatch?.kind === 'confirm' && state.status === 'unsent' && (
                <p className="w-full border-l-2 border-[var(--verdict-review)] pl-2 text-xs text-[var(--verdict-review)]">
                  歧义高亮 · 候选：{rosterMatch.candidates.map((student) => student.username).join('、')}；请手动确认，不会自动绑定
                </p>
              )}
              {state.status === 'unsent' && (
                <IconButton aria-label={`移除第 ${number} 份答卷`} tooltip="移除答卷" tone="danger" disabled={upload.locked}
                  className="max-sm:min-h-[44px] max-sm:min-w-[44px]"
                  onClick={() => setRows((previous) => previous.filter((item) => item.key !== row.key))}>
                  <X className="size-4" />
                </IconButton>
              )}
              {state.status === 'pending_ack' && (
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-[4px] bg-[var(--brand-tint)] px-2 py-1 text-[var(--brand)]">
                  {classId && (
                    <span className="min-w-0 break-all">
                      <span className="sr-only">第 {number} 份答卷对应学生：</span>
                      {state.student.displayName || state.student.username}
                    </span>
                  )}
                  <span role="status" className="text-xs">{upload.locked ? '待确认' : '待确认 · 继续时按原信息核对'}</span>
                </div>
              )}
              {state.status === 'confirmed' && (
                <div className="max-w-full break-all text-right text-[var(--brand)]">
                  已提交 · {state.student.displayName || state.student.username}{state.needsRun && ' · 待重新批改'}
                  <p className="text-xs text-[var(--ink-muted)]">答卷编号 {state.submissionId}</p>
                </div>
              )}
              {row.files.length > 1 && state.status === 'unsent' && (
                <details className="w-full border-t border-[var(--border-default)] pt-1.5 text-xs">
                  <summary className="cursor-pointer text-[var(--ink-secondary)]">
                    查看页序与删页（{row.files.length} 页）
                  </summary>
                  <ol className="mt-1.5 space-y-1">
                    {row.files.map((file, pageIndex) => (
                      <li key={`${file.name}-${file.size}-${pageIndex}`} className="flex min-w-0 items-center gap-2">
                        <span className="w-5 shrink-0 font-mono-data text-[11px] text-[var(--ink-muted)]">
                          {pageIndex + 1}
                        </span>
                        <span className="min-w-0 flex-1 break-all">{importSourcePath(file)}</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 max-sm:min-h-[40px]"
                          disabled={pageIndex === 0 || upload.locked}
                          aria-label={`第 ${number} 份答卷第 ${pageIndex + 1} 页上移`}
                          onClick={() => {
                            const next = [...row.files];
                            [next[pageIndex - 1], next[pageIndex]] = [next[pageIndex], next[pageIndex - 1]];
                            update({ ...row, files: next });
                          }}
                        >
                          上移
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 max-sm:min-h-[40px]"
                          disabled={pageIndex === row.files.length - 1 || upload.locked}
                          aria-label={`第 ${number} 份答卷第 ${pageIndex + 1} 页下移`}
                          onClick={() => {
                            const next = [...row.files];
                            [next[pageIndex], next[pageIndex + 1]] = [next[pageIndex + 1], next[pageIndex]];
                            update({ ...row, files: next });
                          }}
                        >
                          下移
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[var(--verdict-wrong)] max-sm:min-h-[40px]"
                          disabled={row.files.length <= 1 || upload.locked}
                          aria-label={`删除第 ${number} 份答卷第 ${pageIndex + 1} 页`}
                          onClick={() => {
                            const nextFiles = row.files.filter((_, index) => index !== pageIndex);
                            const validation = validateFileGroup(nextFiles);
                            update({ ...row, files: nextFiles, blockedReason: validation.ok ? undefined : validation.error });
                          }}
                        >
                          删页
                        </Button>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </li>
          );
        })}
      </ol>
    </ModalDialog>
  );
}
