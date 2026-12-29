import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { ReplaceQuestion, ReplaceResult } from '@hongbi/schema';
import { Button, ModalDialog } from '@/components/ui/primitives';
import { searchApi } from '@/lib/searchApi';
import { refreshSharedQuestion } from '../papers/libraryCache';
import { SwapChoices } from './SwapChoices';
import type { QuestionEditor } from './useQuestionEditor';

export function DraftSwap({ editor }: { editor: QuestionEditor }) {
  const { queryClient, question, paperId, isDirty, saveMutation, forkVariantMutation } = editor;
  const [target, setTarget] = useState<string>();
  const [undo, setUndo] = useState<ReplaceResult>();
  const command = useMutation({
    mutationFn: (body: ReplaceQuestion) => searchApi.replace(paperId, question.id, body),
    onSuccess: async (result, request) => {
      setUndo(request.undoToken ? undefined : result);
      setTarget(undefined);
      refreshSharedQuestion(queryClient);
      await queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
    },
  });
  const current = question.questionId;
  if (!current) return null;
  const open = target === current;
  const disabled = command.isPending || isDirty || saveMutation.isPending || forkVariantMutation.isPending;
  return (
    <>
      {isDirty && (
        <span id="swap-dirty-reason" className="text-xs text-[var(--ink-secondary)]">请先保存修改再换题</span>
      )}
      <Button size="sm" variant="ghost" disabled={disabled} aria-describedby={isDirty ? 'swap-dirty-reason' : undefined}
        title={isDirty ? '请先保存修改' : '换一道同考点题'}
        onClick={() => { command.reset(); setTarget(current); }}>
        换一题
      </Button>
      {undo?.questionId === current && (
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => command.mutate({
          questionId: undo.previousQuestionId, expectedQuestionId: current, undoToken: undo.undoToken,
        })}>撤销换题</Button>
      )}
      {!open && command.error && <span role="alert">{command.error.message}</span>}
      {open && (
        <ModalDialog open title={`第 ${question.no} 题 · 换一道同考点题`} widthClass="max-w-4xl"
          onClose={() => setTarget(undefined)} preventClose={command.isPending}>
          {command.error && <p role="alert">{command.error.message}</p>}
          <SwapChoices questionId={current} score={question.maxScore} paperId={paperId} busy={disabled}
            choose={next => command.mutate({ expectedQuestionId: current, questionId: next.id })} />
        </ModalDialog>
      )}
    </>
  );
}
