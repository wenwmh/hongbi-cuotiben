import { Paperclip, X } from 'lucide-react';
import { api } from '@/lib/api';
import { fileToBase64, isDocxFile, UPLOAD_LIMIT_HINT, validateIncomingFiles } from '@/lib/files';
import { Button, Field, Input, Select, Textarea } from '@/components/ui/primitives';
import { GradingOptions } from './GradingOptions';
import { AssessmentFields } from './AssessmentFields';
import type { TeacherDeskModel } from '../BatchesPage';

export function UploadForm({ model }: { model: TeacherDeskModel }) {
  const { push } = model.route;
  const {
    refFileInputRef, createBatchPendingRef, createTitleError, setCreateTitleError, setCreateFormError,
    title, setTitle, classId, setClassId, paperId, setPaperId, referenceText, setReferenceText,
    instructions, setInstructions, refFiles, setRefFiles,
  } = model.form;
  const { uploadClasses, usablePapers } = model.options;
  const { createBatchMutation, isCreateSubmitting } = model.create;

  return (
    <form
      id="create-batch-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (createBatchPendingRef.current) return;
        if (!title.trim()) {
          setCreateTitleError('请填写任务标题');
          setCreateFormError(undefined);
          window.setTimeout(() => document.getElementById('create-batch-title')?.focus(), 0);
          return;
        }
        setCreateTitleError(undefined);
        setCreateFormError(undefined);
        createBatchPendingRef.current = true;
        createBatchMutation.mutate();
      }}
      className="space-y-4"
    >
      <Field id="create-batch-title" label="任务标题" required error={createTitleError}>
        <Input
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            if (createTitleError) setCreateTitleError(undefined);
          }}
          placeholder="例如：八年级 3 班数学期中测验"
          autoFocus
        />
      </Field>

      <AssessmentFields fields={model.form.assessment} disabled={isCreateSubmitting} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="归属班级（可选）">
          <Select
            aria-label="归属班级"
            value={classId}
            disabled={isCreateSubmitting}
            onValueChange={setClassId}
            options={[
              { value: '', label: '自由批改（不绑定班级）' },
              ...uploadClasses.map((c) => ({
                value: c.id,
                label: `${c.name}（${c.code}）`,
              })),
            ]}
          />
        </Field>

        <Field label="关联题库试卷（可选）">
          <Select
            aria-label="关联结构化试卷"
            value={paperId}
            onValueChange={setPaperId}
            options={[
              { value: '', label: '不关联（或事后按题号回绑）' },
              ...usablePapers.map((p) => ({
                value: p.id,
                label: p.subject ? `${p.title} · ${p.subject}` : p.title,
              })),
            ]}
          />
        </Field>
      </div>

      <div className="space-y-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--ink-primary)]">
            参考答案材料（可选，PDF / 图片 / Word 或文本）
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => refFileInputRef.current?.click()}
          >
            <Paperclip className="h-3.5 w-3.5" />
            附加答案文件
          </Button>
          <input
            ref={refFileInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.docx"
            className="hidden"
            onChange={async (e) => {
              const picked = Array.from(e.target.files ?? []);
              e.target.value = '';
              const rawMediaFiles: File[] = [];
              for (const f of picked) {
                if (isDocxFile(f)) {
                  if (f.size === 0 || f.size > 15_000_000) {
                    push(`Word 参考文档「${f.name}」为空或超过 15 MB 大小上限`, 'error');
                    continue;
                  }
                  try {
                    const res = await api.parseDocx(await fileToBase64(f));
                    if (res.text.trim()) {
                      const MAX_REF_TEXT_LEN = 100_000;
                      let truncated = false;
                      setReferenceText((prev) => {
                        const merged = prev.trim() ? `${prev}\n\n${res.text}` : res.text;
                        if (merged.length > MAX_REF_TEXT_LEN) {
                          truncated = true;
                          return merged.slice(0, MAX_REF_TEXT_LEN);
                        }
                        return merged;
                      });
                      if (truncated) {
                        push(
                          `已从 Word 文档「${f.name}」导入参考文本，总字数超过 100,000 字上限，已自动保留前 100,000 字`,
                          'info',
                        );
                      } else {
                        push(`已从 Word 文档「${f.name}」导入 ${res.paragraphs} 段参考文本`, 'success');
                      }
                    }
                  } catch (err) {
                    push((err as Error).message, 'error');
                  }
                } else {
                  rawMediaFiles.push(f);
                }
              }
              if (rawMediaFiles.length) {
                const { valid, error } = validateIncomingFiles(rawMediaFiles, refFiles);
                if (error) push(error, 'error');
                if (valid.length) setRefFiles((prev) => [...prev, ...valid]);
              }
            }}
          />
        </div>
        <p className="text-[12px] text-[var(--ink-muted)]">{UPLOAD_LIMIT_HINT}</p>

        {refFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {refFiles.map((f, idx) => (
              <span
                key={`${f.name}_${idx}`}
                className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px]"
              >
                {f.name}
                <button
                  type="button"
                  onClick={() => setRefFiles((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        <Textarea
          rows={2}
          value={referenceText}
          onChange={(e) => setReferenceText(e.target.value)}
          placeholder="也可直接粘贴标准答案或采分要求（支持公式），留空则按关联试卷或自主求解批改…"
          className="bg-[var(--bg-surface)] sm:text-xs max-sm:text-[16px]"
        />
      </div>

      <Field label="本次补充要求（可选）">
        <Input
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
        />
      </Field>

      <GradingOptions model={model} formPrefix="create-batch" />
    </form>
  );
}
