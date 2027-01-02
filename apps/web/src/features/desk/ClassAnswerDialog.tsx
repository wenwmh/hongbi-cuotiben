import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { UserPlus, X } from 'lucide-react';
import { IconButton } from '@/components/ui/icon-button';
import { Select, Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import { importSourcePath, matchRosterStudent } from '@/lib/classAnswerImport';
import { MAX_UPLOAD_FILENAME_LENGTH } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { newRequestId } from '@/lib/requestId';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  answerStudent,
  answerUploadFiles,
  buildAnswerRows,
  confirmAnswer,
  INLINE_CREATE_STUDENT_ID,
  pendingAnswer,
  type AnswerRow,
} from './classAnswerRows';
import { ClassAnswerPagesDetails } from './ClassAnswerPagesDetails';
import { ensureRosterStudentsByName } from './resolveInlineStudents';
import { retryRequestOn429 } from '../batches/classAnswerUploadQueue';

export function ClassAnswerDialog({ batchId, classId, files }: { batchId: string; classId: string; files: File[] }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const rosterKey = ['class', classId, 'students'];
  const roster = useQuery({ queryKey: rosterKey, queryFn: () => api.listClassStudents(classId), enabled: Boolean(classId) });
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
      const untouched = previous.every((row) => row.state.status === 'unsent' && !row.state.studentId);
      return untouched ? buildAnswerRows(files, roster.data ?? []) : previous;
    });
  }, [files, roster.data]);
  const bindings = rows.map((row) => answerStudent(row, students, classId));
  const rosterMatches = rows.map((row) => matchRosterStudent(row.sourceName, students));
  const realAssigned = bindings.map((student) => student?.id).filter((id) => id && id !== INLINE_CREATE_STUDENT_ID);
  const duplicate = realAssigned.length !== new Set(realAssigned).size;
  const unnamed = rows.some((row) => !row.name.trim());
  const done = rows.filter(({ state }) => state.status === 'confirmed').length;
  const retryGrading = rows.some(({ state }) => state.status === 'confirmed' && state.needsRun);
  const pending = rows.some(({ state }) => state.status === 'pending_ack');
  const blocked = rows.find((row) => row.blockedReason);
  const canSubmit = !blocked && !unnamed && !duplicate && !bindings.includes(undefined);
  const missingNamesCount = classId
    ? rows.filter((row, idx) => row.state.status === 'unsent' && !bindings[idx] && row.name.trim()).length
    : 0;
  const action = retryGrading ? '继续批改' : `提交批改（${rows.length - done} 份）`;
  const update = (row: AnswerRow) => setRows((previous) => previous.map((item) => (item.key === row.key ? row : item)));
  const finish = () => {
    void client.invalidateQueries({ queryKey: ['batch', batchId] });
    void client.invalidateQueries({ queryKey: ['batches'] });
    navigate(`/batches/${batchId}`);
  };
  const markAllMissingForCreate = () => {
    setRows((prev) =>
      prev.map((row, idx) =>
        row.state.status === 'unsent' && !bindings[idx] && row.name.trim()
          ? { ...row, state: { status: 'unsent', studentId: INLINE_CREATE_STUDENT_ID, createStudentName: row.name.trim() } }
          : row,
      ),
    );
  };
  const submit = async () => {
    setError('');
    const epoch = getSessionEpoch();
    controller.current = new AbortController();
    const { signal } = controller.current;
    const stopped = () => signal.aborted || getSessionEpoch() !== epoch;
    try {
      const toCreate = rows
        .filter((r) => r.state.status === 'unsent' && r.state.studentId === INLINE_CREATE_STUDENT_ID && r.name.trim())
        .map((r) => r.name.trim());
      let createdByName = new Map<string, { id: string; username: string; displayName?: string }>();
      let rosterNow = students;
      if (classId && toCreate.length > 0) {
        const res = await ensureRosterStudentsByName(classId, toCreate, client);
        if (stopped()) return;
        if (res.errorByName.size > 0) {
          setError(`部分新学生未能录入：${[...res.errorByName.values()][0]}`);
          return;
        }
        createdByName = res.idByName;
        rosterNow = res.roster;
      }
      for (const [index, row] of rows.entries()) {
        let state = row.state;
        if (state.status === 'unsent') {
          const uploadFiles = answerUploadFiles(row);
          const prepared = await prepareMultipartFiles(uploadFiles, { signal });
          if (stopped()) return;
          const latest = client.getQueryData<typeof students>(rosterKey) ?? rosterNow;
          const student = state.studentId === INLINE_CREATE_STUDENT_ID
            ? createdByName.get(row.name.trim().toLowerCase())
            : answerStudent(row, latest, classId);
          if (!student || (state.studentId !== INLINE_CREATE_STUDENT_ID && (student.id !== bindings[index]?.id || student.username !== bindings[index]?.username))) {
            setError('学生名单已更新，请核对剩余答卷后继续。');
            return;
          }
          state = pendingAnswer(row, student, prepared, newRequestId());
          update({ ...row, state });
        }
        if (state.status === 'pending_ack') {
          const pendingRequest = state.request;
          let submission;
          try {
            submission = await retryRequestOn429(() => api.createSubmission(batchId, pendingRequest, { signal }), {
              signal,
              onRetry: (retry, delayMs) => { if (!stopped()) setError(`上传遇到限流，${delayMs} ms 后自动重试（第 ${retry} 次）`); },
            });
            if (!stopped()) setError('');
          } catch (err) {
            const rejected = err instanceof ApiError && [400, 403, 413, 415, 422].includes(err.status);
            if (row.state.status === 'unsent' && rejected && !stopped()) update(row);
            throw err;
          }
          if (stopped()) return;
          if (!submission?.id) throw new Error('未收到答卷编号，请再次确认上传。');
          state = confirmAnswer(state, submission, rosterNow);
          update({ ...row, state });
        } else if (state.needsRun) {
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
      if (!stopped() && !(err instanceof StaleSessionError)) setError((err as Error).message);
    }
  };
  return (
    <ModalDialog
      open
      preventClose={upload.locked || pending}
      onOpenChange={(open) => { if (!open) finish(); }}
      title="确认全班答卷"
      description="每个学生组按一份多页答卷批改；未建档姓名可一键自动录入本班并绑定。"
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
      }
    >
      {roster.isError && <Button onClick={() => void roster.refetch()}>重新加载学生名单</Button>}
      {missingNamesCount > 0 && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs">
          <span className="text-[var(--brand-ink)]">有 {missingNamesCount} 份答卷尚未匹配到班级学生</span>
          <Button size="sm" variant="secondary" disabled={upload.locked} onClick={markAllMissingForCreate}>
            <UserPlus className="h-3.5 w-3.5" />
            将未建档姓名自动录入本班并绑定
          </Button>
        </div>
      )}
      {blocked && <p role="alert" className="border-l-2 border-[var(--verdict-wrong)] pl-2 text-sm text-[var(--verdict-wrong)]">{blocked.blockedReason}</p>}
      {duplicate && <p role="alert">一位学生只能绑定一份答卷，请检查重复选择。</p>}
      {unnamed && <p role="alert">请填写答卷文件名。</p>}
      <ol className="divide-y divide-[var(--border-default)] text-sm text-[var(--ink-primary)]">
        {rows.map((row, index) => {
          const { state } = row;
          const number = index + 1;
          const rosterMatch = rosterMatches[index];
          return (
            <li key={row.key} className="flex flex-wrap items-center gap-2 py-2">
              {state.status === 'unsent' ? (
                <label className="flex min-w-28 flex-1 items-center rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 transition-colors focus-within:border-[var(--brand)]">
                  <input
                    aria-label={`第 ${number} 份答卷文件名`}
                    disabled={upload.locked}
                    className="min-w-0 flex-1 bg-transparent py-2 outline-none"
                    value={row.name}
                    maxLength={MAX_UPLOAD_FILENAME_LENGTH - row.extension.length}
                    onChange={(event) => update({ ...row, name: event.target.value })}
                  />
                  <span className="text-[var(--ink-muted)]">{row.extension}</span>
                </label>
              ) : (
                <span className="min-w-28 flex-1 break-all">{row.name.trim()}{row.extension}</span>
              )}
              {importSourcePath(row.files[0]) !== row.files[0].name && (
                <small className="basis-full break-all text-[var(--ink-muted)]">{importSourcePath(row.files[0])}</small>
              )}
              {row.files.length > 1 && (
                <span className="inline-flex items-center rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]">
                  {row.files.length} 页
                </span>
              )}
              {classId && state.status === 'unsent' && (
                <Select
                  aria-label={`第 ${number} 份答卷对应学生`}
                  disabled={upload.locked || roster.isPending}
                  className={`max-w-[45%] rounded-[4px] border bg-[var(--bg-surface)] p-2 transition-colors ${
                    rosterMatch?.kind === 'confirm' && state.studentId !== INLINE_CREATE_STUDENT_ID
                      ? 'border-[var(--verdict-review)] bg-[var(--verdict-review-tint)]/40'
                      : 'border-[var(--border-strong)]'
                  }`}
                  value={bindings[index]?.id ?? 'pending'}
                  onChange={(event) =>
                    update({ ...row, state: { status: 'unsent', studentId: event.target.value } })
                  }
                >
                  <option disabled value="pending">选择学生</option>
                  {row.name.trim() && (
                    <option value={INLINE_CREATE_STUDENT_ID}>+ 按姓名新建「{row.name.trim()}」并绑定</option>
                  )}
                  <option value="">不绑定学生</option>
                  {students.map((student) => (
                    <option key={student.id} value={student.id}>
                      {student.displayName && student.displayName !== student.username
                        ? `${student.displayName}（${student.username}）`
                        : student.username}
                    </option>
                  ))}
                </Select>
              )}
              {rosterMatch?.kind === 'confirm' && state.status === 'unsent' && state.studentId !== INLINE_CREATE_STUDENT_ID && (
                <p className="w-full border-l-2 border-[var(--verdict-review)] pl-2 text-xs text-[var(--verdict-review)]">
                  歧义高亮 · 候选：{rosterMatch.candidates.map((student) => student.username).join('、')}；请手动确认或按姓名新建
                </p>
              )}
              {state.status === 'unsent' && (
                <IconButton
                  aria-label={`移除第 ${number} 份答卷`}
                  tooltip="移除答卷"
                  tone="danger"
                  disabled={upload.locked}
                  className="max-sm:min-h-[44px] max-sm:min-w-[44px]"
                  onClick={() => setRows((previous) => previous.filter((item) => item.key !== row.key))}
                >
                  <X className="size-4" />
                </IconButton>
              )}
              {state.status === 'pending_ack' && (
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-[4px] bg-[var(--brand-tint)] px-2 py-1 text-[var(--brand)]">
                  {classId && <span className="min-w-0 break-all">{state.student.displayName || state.student.username}</span>}
                  <span role="status" className="text-xs">{upload.locked ? '待确认' : '待确认 · 继续时按原信息核对'}</span>
                </div>
              )}
              {state.status === 'confirmed' && (
                <div className="max-w-full break-all text-right text-[var(--brand)]">
                  已提交 · {state.student.displayName || state.student.username}{state.needsRun && ' · 待重新批改'}
                  <p className="text-xs text-[var(--ink-muted)]">答卷编号 {state.submissionId}</p>
                </div>
              )}
              <ClassAnswerPagesDetails row={row} number={number} locked={upload.locked} onUpdate={update} />
            </li>
          );
        })}
      </ol>
    </ModalDialog>
  );
}
