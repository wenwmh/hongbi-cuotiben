import { Plus } from 'lucide-react';
import { Button, DialogActionBar, ModalDialog } from '@/components/ui/primitives';
import { DraftQuestionFields } from './DraftQuestionFields';
import type { useDraftStandard } from './useDraftStandard';

export function DraftStandardDialog({ draft }: {
  draft: ReturnType<typeof useDraftStandard>;
}) {
  const {
    draftEditorOpen, setDraftEditorOpen, setDraftEditorBaseUpdatedAt, draftQuestions,
    setDraftQuestions, setDraftFieldErrors, draftEditorFormError, setDraftEditorFormError,
    draftSaveLock, saveDraftStandardMutation, handleSaveDraftStandard,
  } = draft;
  return (
    <ModalDialog
      open={draftEditorOpen}
      preventClose={saveDraftStandardMutation.isPending || draftSaveLock.locked}
      onOpenChange={(open) => {
        if (!open && (saveDraftStandardMutation.isPending || draftSaveLock.locked)) return;
        setDraftEditorOpen(open);
        if (!open) {
          setDraftEditorBaseUpdatedAt(null);
          setDraftFieldErrors({});
          setDraftEditorFormError(undefined);
        }
      }}
      title="查看与编辑批次共享草稿标准"
      description="修改后的标准答案、满分与采分点将立即用于本批后续批改与单题重批，也可随时保存为正式试卷。"
      widthClass="max-w-3xl"
      footer={
        <DialogActionBar error={draftEditorFormError}>
          <Button
            variant="secondary"
            disabled={saveDraftStandardMutation.isPending || draftSaveLock.locked}
            onClick={() => {
              setDraftEditorOpen(false);
              setDraftEditorBaseUpdatedAt(null);
              setDraftFieldErrors({});
              setDraftEditorFormError(undefined);
            }}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="batch-draft-standard-form"
            variant="primary"
            loading={saveDraftStandardMutation.isPending || draftSaveLock.locked}
          >
            保存草稿标准
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="batch-draft-standard-form"
        onSubmit={(e) => {
          e.preventDefault();
          handleSaveDraftStandard();
        }}
        className="space-y-3"
      >
        {draftQuestions.map((q, qIdx) => (
          <DraftQuestionFields key={q.localKey} draft={draft} qIdx={qIdx} />
        ))}
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            setDraftQuestions((prev) => [
              ...prev,
              {
                localKey: `dq-new-${Date.now()}-${prev.length}`,
                no: String(prev.length + 1),
                kind: 'written',
                maxScoreText: '5',
                stemLatex: '',
                answerLatex: '',
                analysisLatex: '',
                rubric: [],
              },
            ])
          }
        >
          <Plus className="h-3.5 w-3.5" />
          添加一道题
        </Button>
      </form>
    </ModalDialog>
  );
}
