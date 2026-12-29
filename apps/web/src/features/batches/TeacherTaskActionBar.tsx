import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BookOpen, Files, FileText, Plus, Upload } from 'lucide-react';
import { useToast } from '@/app/providers';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { readClassAnswerSources, readClassAnswerDataTransfer } from '@/lib/classAnswerImport';
import { extractClipboardImageFiles, validateFileGroup, validateUploadFile } from '@/lib/files';

interface TaskProps {
  reviewPrimary: boolean;
  quickOpen: boolean;
  busy: boolean;
  onSingle: (files: File[]) => number;
  onClass: (files: File[]) => void;
  onAssignment: () => void;
  onCreate: () => void;
  renderCreateDialog: (actions: ReactNode) => ReactNode;
}

export function TeacherTaskActionBar({ reviewPrimary, quickOpen, busy, onSingle, onClass, onAssignment, onCreate, renderCreateDialog }: TaskProps) {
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
        <Button variant={reviewPrimary ? 'secondary' : 'primary'} className={reviewPrimary ? 'desk-outline' : undefined}
          aria-label="新建作业 / 阅卷" disabled={busy || reading} onClick={onCreate}>
          <Plus size={17} />{reading ? '正在解压…' : '新建作业 / 阅卷'}
        </Button>
      </div>
      <div hidden>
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
      </div>
      {renderCreateDialog(
        <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-default)] pb-2">
          <div role="group" aria-label="教学任务" className="flex flex-wrap items-center gap-1">
            <Button variant="ghost" disabled={reading} onClick={() => input.current?.click()}>
              <FileText className="size-4" />批一份答卷
            </Button>
            <Button variant="ghost" disabled={reading} onClick={() => onClass([])}><Files className="size-4" />批全班答卷</Button>
            <Button variant="ghost" disabled={reading} onClick={onAssignment}><BookOpen className="size-4" />布置作业</Button>
          </div>
          <Button variant="ghost" disabled={reading} onClick={() => zip.current?.click()}>
            <Upload size={16} />{reading ? '正在解压…' : '全班 ZIP 导入'}
          </Button>
        </div>
      )}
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

export { ClassAnswerDialog } from '../desk/ClassAnswerDialog';
