import { Check, Copy } from 'lucide-react';
import { Button, DialogActionBar, Field, ModalDialog, Textarea } from '@/components/ui/primitives';
import { usePageTimeout } from '../usePageTimeout';
import { ActivationReceipts } from './ActivationReceipts';
import type { useClassDirectory } from './useClassDirectory';
import type { useActivationImport } from './useActivationImport';

export function ActivationImportDialog({ directory, activation }: {
  directory: ReturnType<typeof useClassDirectory>;
  activation: ReturnType<typeof useActivationImport>;
}) {
  const schedule = usePageTimeout();
  const { selectedId, activeClass } = directory;
  const {
    importDraft, setImportDraft, studentsText, studentsFieldError, setStudentsFieldError,
    addStudentsFormError, setAddStudentsFormError, bulkImportResult, setBulkImportResult,
    copiedActivationKey, addStudentsLock, parsedBatchStudents, addStudentsMutation, releaseImport,
    showImportResult, copyActivationText,
  } = activation;
  return (
    <ModalDialog
      open={!!importDraft && importDraft.classId === selectedId}
      preventClose={addStudentsMutation.isPending || addStudentsLock.locked}
      onOpenChange={(open) => {
        if (open || addStudentsMutation.isPending || addStudentsLock.locked) return;
        setImportDraft(null);
        setBulkImportResult(null);
      }}
      title={
        bulkImportResult
          ? `「${activeClass?.name ?? ''}」批量导入结果`
          : `向「${activeClass?.name ?? ''}」录入学生`
      }
      description={
        bulkImportResult
          ? '新建账号需由学生凭一次性激活码或激活链接自主设密（7 天内有效），请勿让学生前往普通注册页重复注册。'
          : '每行输入一个明确的登录账号。已有英文账号可直接入班，新账号将生成一次性激活码。按姓名、学号开户请使用「批量开户」。'
      }
      widthClass={bulkImportResult ? 'max-w-2xl' : 'max-w-lg'}
      footer={
        bulkImportResult ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setBulkImportResult(null)}
            >
              继续录入
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              {bulkImportResult.activations.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
                    const lines = bulkImportResult.activations.map((item) => {
                      let fullUrl = item.activateUrlPath;
                      try {
                        fullUrl = new URL(item.activateUrlPath, origin).toString();
                      } catch {
                        fullUrl = `${origin}${item.activateUrlPath}`;
                      }
                      return `${item.username}\t激活码: ${item.activationCode}\t激活链接: ${fullUrl}`;
                    });
                    void copyActivationText(
                      'all',
                      lines.join('\n'),
                      `已复制 ${bulkImportResult.activations.length} 名学生的激活码与链接`,
                    );
                  }}
                >
                  {copiedActivationKey === 'all' ? (
                    <Check className="h-3.5 w-3.5 text-[var(--verdict-correct)]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  复制全部激活信息
                </Button>
              )}
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  setBulkImportResult(null);
                  setImportDraft(null);
                }}
              >
                完成
              </Button>
            </div>
          </div>
        ) : (
          <DialogActionBar error={addStudentsFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={addStudentsMutation.isPending || addStudentsLock.locked}
              onClick={() => setImportDraft(null)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="add-class-students-form"
              variant="primary"
              loading={addStudentsMutation.isPending || addStudentsLock.locked}
            >
              确认录入（{parsedBatchStudents.valid.length} 人）
            </Button>
          </DialogActionBar>
        )
      }
    >
      {bulkImportResult ? (
        <ActivationReceipts activation={activation} />
      ) : (
        <form
          id="add-class-students-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (addStudentsLock.lockedRef.current || !importDraft || importDraft.classId !== selectedId) return;
            if (!parsedBatchStudents.valid.length && parsedBatchStudents.invalid.length === 0) {
              setStudentsFieldError('请输入至少一个合法学生用户名');
              setAddStudentsFormError(undefined);
              schedule(() => document.getElementById('add-class-students-text')?.focus(), 0);
              return;
            }
            if (parsedBatchStudents.invalid.length > 0) {
              setStudentsFieldError(
                `用户名「${parsedBatchStudents.invalid[0]}」格式不合法（请使用中文姓名、学号或英文用户名）`,
              );
              setAddStudentsFormError(undefined);
              schedule(() => document.getElementById('add-class-students-text')?.focus(), 0);
              return;
            }
            setStudentsFieldError(undefined);
            setAddStudentsFormError(undefined);
            addStudentsLock.trigger(() => addStudentsMutation.mutate(
              { classId: importDraft.classId, usernames: parsedBatchStudents.valid },
              {
                onSuccess: showImportResult,
                onError: (err) => setAddStudentsFormError(err.message),
                onSettled: releaseImport,
              },
            ));
          }}
          className="space-y-3"
        >
          <Field id="add-class-students-text" label="学生用户名列表" required error={studentsFieldError}>
            <Textarea
              rows={6}
              value={studentsText}
              onChange={(e) => {
                if (importDraft) setImportDraft({ ...importDraft, text: e.target.value });
                if (studentsFieldError) setStudentsFieldError(undefined);
              }}
              placeholder={'zhang_san\nli_si\nwang_wu'}
              className="font-mono-data sm:text-xs max-sm:text-[16px]"
              autoFocus
            />
          </Field>
          {studentsText.trim() && (
            <div className="space-y-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-3 font-mono-data">
                <span className="text-[var(--verdict-correct)]">有效 {parsedBatchStudents.valid.length} 人</span>
                {parsedBatchStudents.duplicates.length > 0 && (
                  <span className="text-[var(--verdict-review)]">
                    <span>去重 {parsedBatchStudents.duplicates.length} 行</span>，重名请改用学号或追加数字区分
                  </span>
                )}
                {parsedBatchStudents.invalid.length > 0 && (
                  <span className="text-[var(--verdict-wrong)]">
                    格式不合法 {parsedBatchStudents.invalid.length} 行
                  </span>
                )}
              </div>
              {parsedBatchStudents.invalid.length > 0 && (
                <p className="text-[var(--verdict-wrong)]">
                  不合法标识：{parsedBatchStudents.invalid.slice(0, 5).join('、')}
                  {parsedBatchStudents.invalid.length > 5 ? ' 等' : ''}（请使用中文姓名、学号或英文用户名）
                </p>
              )}
            </div>
          )}
        </form>
      )}
    </ModalDialog>
  );
}
