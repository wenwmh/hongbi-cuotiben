import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { BookOpen, Files, FileText, Plus, Upload, X } from 'lucide-react';
import { useToast } from '@/app/providers';
import { IconButton } from '@/components/ui/icon-button';
import { Select, Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import {
  analyzeClassAnswerImport,
  getClassAnswerImportPath,
  importSourcePath,
  readClassAnswerSources,
  matchRosterStudent,
  readClassAnswerDataTransfer,
} from '@/lib/classAnswerImport';
import { extractClipboardImageFiles, MAX_UPLOAD_FILENAME_LENGTH, validateFileGroup, validateUploadFile } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { newRequestId } from '@/lib/requestId';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';
import {
  answerStudent,
  confirmAnswer,
  createAnswerRow,
  pendingAnswer,
  retryRequestOn429,
  type AnswerRow,
} from './classAnswerUploadQueue';

interface TaskProps {
  quickOpen: boolean;
  busy: boolean;
  onSingle: (files: File[]) => number;
  onClass: (files: File[]) => void;
  onAssignment: () => void;
  onCreate: () => void;
}

function buildAnswerRows(
  files: File[],
  students: Array<{ id: string; username: string }>,
): AnswerRow[] {
  const analysis = analyzeClassAnswerImport(
    files.map((file) => ({ file, path: getClassAnswerImportPath(file) })),
    students,
  );
  if (!analysis.groups.length) return files.map((file, index) => createAnswerRow(file, index + 1));
  return analysis.groups.map((group, index) =>
    createAnswerRow(
      group.files.map((entry) => entry.file),
      index + 1,
      {
        sourceName: group.sourceName,
        requireConfirmation: group.match.kind !== 'unique' && group.sourceKind === 'directory',
        blockedReason: group.blockedReasons.join('；') || undefined,
      },
    ),
  );
}

export function TeacherTaskActionBar({ quickOpen, busy, onSingle, onClass, onAssignment, onCreate }: TaskProps) {
  const { push } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const zip = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  async function openZip(files: File[]) {
    setReading(true);
    try {
      const read = await readClassAnswerSources(files);
      for (const error of read.errors) push(error, 'error');
      for (const warning of read.warnings) push(warning, 'info');
      if (read.files.length) onClass(read.files.map((entry) => entry.file));
      else if (!read.errors.length) push('压缩包里没有可导入的答卷', 'error');
    } catch (error) {
      push((error as Error).message, 'error');
    } finally {
      setReading(false);
    }
  }
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState<File[]>([]);
  const depth = useRef(0);
  const single = validateFileGroup(pending);

  useEffect(() => {
    const enter = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      depth.current++;
      setDragging(true);
    };
    const leave = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    };
    const over = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      depth.current = 0;
      setDragging(false);
      if (!event.dataTransfer) return;
      event.preventDefault();
      if (busy || reading || pending.length) return;
      const hasDirectoryOrZip =
        Array.from(event.dataTransfer.items ?? []).some((item) => {
          const entry = (item as DataTransferItem & {
            webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
          }).webkitGetAsEntry?.();
          return Boolean(entry?.isDirectory);
        }) ||
        Array.from(event.dataTransfer.files).some((file) => file.name.toLowerCase().endsWith('.zip'));
      const files = Array.from(event.dataTransfer.files);
      if (hasDirectoryOrZip) {
        void readClassAnswerDataTransfer(event.dataTransfer)
          .then((read) => {
            if (read.errors.length) push(read.errors[0], 'error');
            if (read.skippedFiles > 0) push(`已跳过 ${read.skippedFiles} 个损坏、不支持或系统垃圾文件`, 'info');
            const imported = read.files.map((entry) => entry.file);
            if (!imported.length) {
              if (!read.errors.length) push('没有可导入的 JPG、PNG 或 PDF 答卷', 'error');
              return;
            }
            onClass(imported);
          })
          .catch((error) => push((error as Error).message, 'error'));
        return;
      }
      if (!files.length) return;
      if (quickOpen || files.length === 1) {
        onSingle(files);
        return;
      }
      // 全班按每份答卷校验，多人合计可以超过单份的文件数和体积上限。
      const valid = files.filter((file) => validateUploadFile(file).ok);
      if (valid.length < files.length) push(`已忽略 ${files.length - valid.length} 个格式或大小不符的文件`, 'error');
      setPending(valid);
    };
    const paste = (event: ClipboardEvent) => {
      if (busy || reading || pending.length) return;
      const images = extractClipboardImageFiles(event.clipboardData);
      if (!images.length) return;
      event.preventDefault();
      const accepted = onSingle(images);
      if (accepted) push(`已从剪贴板${quickOpen ? '追加' : '读取'} ${accepted} 页截图`, 'success');
    };
    window.addEventListener('paste', paste);
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('paste', paste);
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [busy, onSingle, onClass, pending, push, quickOpen, reading]);

  return (
    <header className="desk-heading">
      <div>
        <h1>作业与阅卷</h1>
        <p data-slot="quick-grade-dropbar">
          {dragging ? '松开以添加答卷' : '可拖入图片或 PDF，也可粘贴截图快速整卷直批'}
        </p>
      </div>
      <div className="desk-create">
        <Button disabled={busy || reading} onClick={() => zip.current?.click()}>
          <Upload size={16} />{reading ? '正在解压…' : '全班 ZIP 导入'}
        </Button>
        <Button variant="primary" aria-label="新建作业 / 阅卷" disabled={reading} onClick={onCreate}>
          <Plus size={17} />新建作业 / 传卷直批
        </Button>
      </div>
      <div role="group" aria-label="教学任务" className="desk-direct">
        <input ref={input} type="file" multiple hidden aria-label="选择整套试卷文件"
          accept="application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
          onChange={(event) => {
            if (event.target.files?.length) onSingle(Array.from(event.target.files));
            event.target.value = '';
          }} />
        <input ref={zip} hidden multiple type="file" accept=".zip,application/zip" aria-label="选择全班 ZIP"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (files.length) void openZip(files);
          }} />
        <Button variant="ghost" disabled={reading} onClick={() => input.current?.click()}>
          <FileText className="size-4" />批一份答卷
        </Button>
        <Button variant="ghost" disabled={reading} onClick={() => onClass([])}><Files className="size-4" />批全班答卷</Button>
        <Button variant="ghost" disabled={reading} onClick={onAssignment}><BookOpen className="size-4" />布置作业</Button>
      </div>
      <ModalDialog open={pending.length > 0} onOpenChange={(open) => { if (!open) setPending([]); }}
        title="这是同一位学生的多页答卷，还是全班多位同学的答卷？"
        description={`已选 ${pending.length} 个文件，确认后可切换批改方式。`} widthClass="max-w-lg">
        <div className="flex flex-wrap gap-2">
          <Button disabled={!single.ok} onClick={() => { onSingle(pending); setPending([]); }}>批一份答卷</Button>
          <Button onClick={() => { onClass(pending); setPending([]); }}>批全班答卷</Button>
        </div>
        {!single.ok && pending.length > 0 && <p className="mt-2 text-xs">合为一份答卷时，{single.error}</p>}
      </ModalDialog>
    </header>
  );
}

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
          const uploadFiles =
            row.files.length === 1
              ? (() => {
                  const filename = row.name.trim() + row.extension;
                  const file = row.files[0];
                  return filename === file.name || row.name.trim() === row.originalName
                    ? row.files
                    : [new File([file], filename, { type: file.type })];
                })()
              : row.files;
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
                  {students.map((student) => <option key={student.id} value={student.id}>{student.username}</option>)}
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
                      {state.student.username}
                    </span>
                  )}
                  <span role="status" className="text-xs">{upload.locked ? '待确认' : '待确认 · 继续时按原信息核对'}</span>
                </div>
              )}
              {state.status === 'confirmed' && (
                <div className="max-w-full break-all text-right text-[var(--brand)]">
                  已提交 · {state.student.username}{state.needsRun && ' · 待重新批改'}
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
