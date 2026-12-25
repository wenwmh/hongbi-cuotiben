import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { BookOpen, Files, FileText, Plus } from 'lucide-react';
import { useToast } from '@/app/providers';
import { IconButton } from '@/components/ui/icon-button';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { extractClipboardImageFiles, matchStudentFromFilename, stripExtension, validateFileGroup, validateUploadFile } from '@/lib/files';
import { prepareMultipartFiles } from '@/lib/multipartUpload';
import { newRequestId } from '@/lib/requestId';
import { getSessionEpoch, StaleSessionError } from '@/lib/sessionChanges';
import { useSubmitLock } from '@/lib/useSubmitLock';

interface TaskProps {
  quickOpen: boolean;
  busy: boolean;
  onSingle: (files: File[]) => number;
  onClass: (files: File[]) => void;
  onAssignment: () => void;
  onCreate: () => void;
}

export function TeacherTaskActionBar({ quickOpen, busy, onSingle, onClass, onAssignment, onCreate }: TaskProps) {
  const { push } = useToast();
  const input = useRef<HTMLInputElement>(null);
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
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      if (busy || pending.length) return;
      const files = Array.from(event.dataTransfer.files);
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
      if (busy || pending.length) return;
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
  }, [busy, onSingle, pending, push, quickOpen]);

  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="font-serif text-[length:var(--type-display-size)] font-semibold tracking-tight">作业与阅卷</h1>
          <IconButton aria-label="新建作业 / 阅卷" tooltip="新建作业 / 阅卷" onClick={onCreate}>
            <Plus className="size-4" />
          </IconButton>
        </div>
        <p data-slot="quick-grade-dropbar" className="mt-1 text-xs text-[var(--ink-muted)]">
          {dragging ? '松开以添加答卷' : '可拖入图片或 PDF，也可粘贴截图快速整卷直批'}
        </p>
      </div>
      <div role="group" aria-label="教学任务"
        className="flex gap-2 max-sm:w-full max-sm:[&_button]:min-h-[44px] max-sm:[&_button]:flex-1 max-sm:[&_button]:px-1 max-sm:[&_svg]:hidden">
        <input ref={input} type="file" multiple hidden aria-label="选择整套试卷文件"
          accept="application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
          onChange={(event) => {
            if (event.target.files?.length) onSingle(Array.from(event.target.files));
            event.target.value = '';
          }} />
        <Button variant="primary" onClick={() => input.current?.click()}>
          <FileText className="size-4" />批一份答卷
        </Button>
        <Button onClick={() => onClass([])}><Files className="size-4" />批全班答卷</Button>
        <Button onClick={onAssignment}><BookOpen className="size-4" />布置作业</Button>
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
  const roster = useQuery({
    queryKey: ['class', classId, 'students'],
    queryFn: () => api.listClassStudents(classId),
    enabled: Boolean(classId),
  });
  const [requests] = useState(() => files.map(() => newRequestId()));
  const [bindings, setBindings] = useState<Record<number, string>>({});
  const [done, setDone] = useState(0);
  const [error, setError] = useState('');
  const upload = useSubmitLock();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const students = roster.data ?? [];
  const ids = files.map((file, index) => {
    if (!classId) return '';
    if (bindings[index] !== undefined) return bindings[index];
    const match = matchStudentFromFilename(file.name, students);
    return match.kind === 'unique' ? match.student.id : undefined;
  });
  const assigned = ids.filter(Boolean);
  const duplicate = assigned.length !== new Set(assigned).size;
  const finish = () => {
    void client.invalidateQueries({ queryKey: ['batches'] });
    navigate(`/batches/${batchId}`);
  };
  const submit = async () => {
    setError('');
    const epoch = getSessionEpoch();
    controller.current = new AbortController();
    const { signal } = controller.current;
    try {
      // 保留已成功的进度和每份请求号，网络中断后从当前答卷继续。
      for (let index = done; index < files.length; index++) {
        const file = files[index];
        const payload = await prepareMultipartFiles([file], { signal });
        if (signal.aborted || getSessionEpoch() !== epoch) return;
        const submission = await api.createSubmission(batchId, {
          requestId: requests[index],
          label: stripExtension(file.name) || `答卷 ${index + 1}`,
          studentId: ids[index] || null,
          files: payload,
        }, { signal });
        if (signal.aborted || getSessionEpoch() !== epoch) return;
        if (submission.status === 'failed') await api.runSubmission(submission.id, undefined, { signal });
        if (signal.aborted || getSessionEpoch() !== epoch) return;
        // 名册刷新后仍按实际提交的学生判断重复归属。
        setBindings((previous) => ({ ...previous, [index]: ids[index] ?? '' }));
        setDone(index + 1);
      }
      finish();
    } catch (err) {
      if (!signal.aborted && !(err instanceof StaleSessionError)) {
        setError((err as Error).message);
      }
    }
  };
  return (
    <ModalDialog open preventClose={upload.locked} onOpenChange={(open) => { if (!open && !upload.locked) finish(); }}
      title="确认全班答卷" description="每个文件按一份独立答卷批改，请核对文件与学生的对应关系。"
      footer={
        <DialogActionBar error={error}>
          {upload.locked ? (
            <Button onClick={() => controller.current?.abort()}>暂停上传</Button>
          ) : (
            <Button onClick={finish}>跳过剩余文件，进入阅卷</Button>
          )}
          <Button variant="primary" disabled={upload.locked || duplicate || ids.includes(undefined)}
            onClick={() => void upload.run(submit)}>
            {upload.locked ? `已提交 ${done}/${files.length}` : `提交批改（${files.length - done} 份）`}
          </Button>
        </DialogActionBar>
      }>
      {roster.isError && <Button onClick={() => void roster.refetch()}>重新加载学生名单</Button>}
      {duplicate && <p role="alert">一位学生只能绑定一份答卷，请检查重复选择。</p>}
      <ol className="divide-y divide-[var(--border-default)] text-sm">
        {files.map((file, index) => (
          <li key={requests[index]} className="flex items-center justify-between gap-3 py-2">
            <span className="break-all">{file.name}</span>
            {index < done ? <span className="shrink-0">已提交</span> : classId && (
              <select aria-label={`第 ${index + 1} 份答卷对应学生`} disabled={upload.locked || roster.isPending}
                className="max-w-[50%] rounded-[4px] border border-[var(--border-strong)] bg-white p-2"
                value={ids[index] ?? 'pending'}
                onChange={(event) => setBindings({ ...bindings, [index]: event.target.value })}>
                <option disabled value="pending">选择学生</option>
                <option value="">不绑定学生</option>
                {students.map((student) => <option key={student.id} value={student.id}>{student.username}</option>)}
              </select>
            )}
          </li>
        ))}
      </ol>
    </ModalDialog>
  );
}
