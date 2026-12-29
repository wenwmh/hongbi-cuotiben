import { RuleChoice } from '@/features/settings/RuleChoice';
import { UploadProgressBanner } from '@/components/UploadProgressBanner';
import { Button, DialogActionBar, Field, Input, ModalDialog, Select } from '@/components/ui/primitives';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { WordFields } from './WordFields';
import { VisualFields } from './VisualFields';
import type { PaperForm } from './usePaperForm';
import type { VisualUpload } from './useVisualUpload';
import type { WordImport } from './useWordImport';

export function CreatePaperDialog({ form, upload, word }: {
  form: PaperForm;
  upload: VisualUpload;
  word: WordImport;
}) {
  const {
    createOpen, setCreateOpen, closeCreateDialog, createMode, setCreateMode, createFormError,
    waitingForOrder, orderFailed, createPaperPendingRef, docxFile, setCreateTitleError,
    setCreateSourceError, setCreateFormError, title, subject, answerDocxFile, docxUseAi,
    promptTemplateId, omitPromptTemplate, sourceFiles, setWaitingForOrder, createTitleError,
    setTitle, setSubject, extractPromptOptions, setPromptTemplateOverride, extractTemplatesQuery,
    extractTemplates, effectiveDefaultExtractId,
  } = form;
  const { isCreatePending, paperUploadStage } = upload;
  const { startWordImport, isWordImporting } = word;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (createPaperPendingRef.current || waitingForOrder) return;
    if (createMode === 'docx') {
      const sourceError = docxFile ? undefined : '请选择一份 Word (.docx) 试卷文件';
      setCreateTitleError(undefined);
      setCreateSourceError(sourceError);
      setCreateFormError(undefined);
      if (sourceError || !docxFile) {
        window.setTimeout(() => document.getElementById('paper-docx-picker')?.focus(), 0);
        return;
      }
      if (isWordImporting) {
        setCreateFormError('当前已有 Word 导入任务正在后台进行，可先在顶部进度条取消后再发起新导入');
        return;
      }
      void startWordImport({
        title,
        subject,
        docxFile,
        answerDocxFile,
        useAi: docxUseAi,
        promptTemplateId: promptTemplateId || null,
        omitPromptTemplate,
      });
      return;
    }
    const titleError = title.trim() ? undefined : '请填写试卷名称';
    const sourceError = sourceFiles.length ? undefined : '请上传至少 1 份空白试卷 PDF 或图片';
    setCreateTitleError(titleError);
    setCreateSourceError(sourceError);
    setCreateFormError(undefined);
    if (titleError || sourceError) {
      window.setTimeout(() => {
        document.getElementById(titleError ? 'create-paper-title' : 'paper-source-picker')?.focus();
      }, 0);
      return;
    }
    setWaitingForOrder(true);
  }

  return (
    <ModalDialog
      open={createOpen}
      preventClose={isCreatePending}
      onOpenChange={(open) => {
        if (open) setCreateOpen(true);
        else closeCreateDialog();
      }}
      title={createMode === 'docx' ? 'Word (.docx) 原生直导试卷' : '上传试卷并提取题目'}
      description={
        createMode === 'docx'
          ? '直接导入 Word 中的公式和配图。可选择智能拆题或按题号拆分。'
          : '支持空白试卷 PDF 或扫描图；可选一并上传参考答案。拖入或选择 .docx 文件将自动切换至 Word 直导模式。'
      }
      widthClass="max-w-3xl"
      footer={
        <div className="w-full space-y-2.5">
          <UploadProgressBanner
            stage={paperUploadStage}
            ariaLabel="试卷上传进度"
            slot="paper-upload-progress"
            onCancel={paperUploadStage ? upload.cancel : undefined}
          />
          <DialogActionBar error={createFormError}>
            {!paperUploadStage && (
              <Button variant="secondary" disabled={isCreatePending} onClick={closeCreateDialog}>
                取消
              </Button>
            )}
            <Button
              type="submit"
              form="create-paper-form"
              variant="primary"
              className="shadow-none"
              loading={isCreatePending || (waitingForOrder && !orderFailed)}
              disabled={waitingForOrder}
            >
              {waitingForOrder ? (orderFailed ? '排页失败，未提交' : '等待页序确认…') : createMode === 'docx' ? '一键解析并导入题库' : '上传并开始提取 LaTeX'}
            </Button>
          </DialogActionBar>
        </div>
      }
    >
      <form id="create-paper-form" onSubmit={submit} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-3">
          <SegmentedControl
            aria-label="试卷导入方式"
            size="sm"
            value={createMode}
            onValueChange={(next) => {
              if (isCreatePending) return;
              setWaitingForOrder(false);
              setCreateMode(next as 'visual' | 'docx');
              setCreateSourceError(undefined);
              setCreateFormError(undefined);
            }}
            options={[
              { value: 'visual', label: 'PDF / 图片提取' },
              { value: 'docx', label: 'Word (.docx) 直导' },
            ]}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <Field
              id="create-paper-title"
              label={createMode === 'docx' ? '试卷名称（留空自动取文件名）' : '试卷名称'}
              required={createMode === 'visual'}
              error={createTitleError}
            >
              <Input
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (createTitleError) setCreateTitleError(undefined);
                }}
                placeholder="如：2026 春八年级下数学期中试卷"
                autoFocus
              />
            </Field>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">学科（可选）</label>
            <Input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="数学 / 物理"
            />
          </div>
        </div>

        {(createMode === 'visual' || docxUseAi) && (
          <div className="space-y-1">
            <Field label="试卷提取要求">
              <Select
                aria-label="试卷提取要求"
                value={promptTemplateId}
                disabled={isCreatePending}
                options={extractPromptOptions}
                onValueChange={(val) => setPromptTemplateOverride(val)}
              />
              {extractTemplatesQuery.isError && (
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-[var(--verdict-wrong)]">
                  <span>自定义模板列表加载失败</span>
                  <Button size="sm" variant="ghost" onClick={() => void extractTemplatesQuery.refetch()}>
                    重试
                  </Button>
                </div>
              )}
            </Field>

            <RuleChoice
              templates={extractTemplates}
              selectedId={promptTemplateId}
              defaultId={effectiveDefaultExtractId}
              onSelect={setPromptTemplateOverride}
              disabled={isCreatePending}
            />
          </div>
        )}

        {createMode === 'docx'
          ? <WordFields form={form} isCreatePending={isCreatePending} />
          : <VisualFields form={form} upload={upload} />}
      </form>
    </ModalDialog>
  );
}
