import { DraftSwap } from './DraftSwap';
import type { PaperQuestion } from '@hongbi/schema';
import { Save, Trash2, GitFork, Scissors, Merge, ChevronDown } from 'lucide-react';
import { formatScore, getQuestionKindLabel, QUESTION_KIND_LABEL } from '@/lib/format';
import { Button, Field, Input, Select, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { SOLID_FOCUS_RING } from './editorFocus';
import { defaultPaperSplitDrafts } from './questionFields';
import type { QuestionEditor } from './useQuestionEditor';

export function QuestionToolbar({ editor }: { editor: QuestionEditor }) {
  const {
    paperId, question, nextQuestion, onRequestMerge, queryClient, push, no, setNo, kind, setKind,
    maxScoreText, setMaxScoreText, stemLatex, setStemLatex, setRubricOpen, setDeleteOpen,
    setDeleteError, deleteVersionRef, deleteTrigger, setSplitOpen, setSplitDrafts,
    setSplitFieldErrors, setSplitFormError, saveButton, partsAnalysis, hasParts, saveMutation,
    forkVariantMutation, parsedMaxScore, scalePartsToParentTotal, stemRows,
  } = editor;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <h2
            data-slot="editor-active-question-title"
            className="font-display font-mono-data text-[19px] leading-tight font-bold tracking-tight text-[var(--ink-primary)]"
          >
            第 {no || '?'} 题
          </h2>
          <span className="font-mono-data text-xs text-[var(--ink-muted)]">
            {formatScore(Number.isFinite(parsedMaxScore) ? parsedMaxScore : question.maxScore)} 分 ·{' '}
            {getQuestionKindLabel(kind)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <DraftSwap key={question.id} editor={editor} />
          <Button
            size="sm"
            variant="ghost"
            title="将当前题拆分为多个小问"
            className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
            onClick={() => {
              const open = () => {
                setSplitDrafts(defaultPaperSplitDrafts(editor.baseQuestionRef.current));
                setSplitFieldErrors({});
                setSplitFormError(undefined);
                setSplitOpen(true);
              };
              if (editor.onRequestSplit) editor.onRequestSplit(open);
              else if (!editor.isDirty) open();
            }}
          >
            <Scissors className="h-3.5 w-3.5" />
            拆小问
          </Button>
          {nextQuestion && (
            <Button
              size="sm"
              variant="ghost"
              title={`将第 ${question.no} 题与第 ${nextQuestion.no} 题合并`}
              className={cn('max-sm:min-h-[40px]', SOLID_FOCUS_RING)}
              onClick={() => onRequestMerge([question, nextQuestion])}
            >
              <Merge className="h-3.5 w-3.5" />
              合下题
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-label="从本卷移除本题"
            title="从本卷移除本题"
            className={cn(
              'text-[var(--verdict-wrong)] max-sm:min-h-[40px] max-sm:min-w-[40px]',
              SOLID_FOCUS_RING,
            )}
            onClick={() => {
              setDeleteError(undefined);
              if (!question.updatedAt?.trim()) {
                deleteVersionRef.current = null;
                void queryClient.invalidateQueries({ queryKey: ['paper', paperId] });
                push('本题缺少更新时间，正在重新读取试卷，请核对后再操作', 'info');
                return;
              }
              deleteVersionRef.current = question.updatedAt;
              setDeleteOpen(true);
            }}
            ref={deleteTrigger}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
          <div className="inline-flex items-center">
            <Button
              size="sm"
              variant="primary"
              className={cn(
                'max-sm:min-h-[40px]',
                question.questionId && 'rounded-r-none',
                SOLID_FOCUS_RING,
              )}
              ref={saveButton}
              loading={saveMutation.isPending}
              disabled={forkVariantMutation.isPending}
              onClick={() => editor.save()}
            >
              <Save className="h-3.5 w-3.5" />
              保存本题
            </Button>
            {question.questionId && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label="更多保存方式"
                    title="切换原地勘误同步或另存为本卷独立变式题"
                    disabled={saveMutation.isPending || forkVariantMutation.isPending}
                    className={cn(
                      'max-sm:min-h-[40px] rounded-l-none border-l-0 px-1.5',
                      SOLID_FOCUS_RING,
                    )}
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-60">
                  <DropdownMenuItem onSelect={() => editor.save()}>
                    <Save className="h-3.5 w-3.5" />
                    <div className="flex flex-col">
                      <span>勘误同步（默认）</span>
                      <span className="text-[10.5px] text-[var(--ink-muted)]">
                        同步更新引用此题的所有试卷
                      </span>
                    </div>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={editor.fork}>
                    <GitFork className="h-3.5 w-3.5 text-[var(--brand)]" />
                    <div className="flex flex-col">
                      <span>另存为本卷独立变式题</span>
                      <span className="text-[10.5px] text-[var(--ink-muted)]">
                        在题库新建变式，仅将本卷这一题改为引用变式
                      </span>
                    </div>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>

      {question.questionId && (
        <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
          保存、重裁或重绘会同步题库原题、引用试卷和关联错题，已发回答卷中的题干、答案或配图也可能变化。仅改本卷这道题，请在“更多保存方式”中另存变式后再改图。
        </p>
      )}
      <div className="grid grid-cols-3 gap-2">
        <div>
          <label htmlFor={`q-${question.id}-no`} className="mb-1 block text-[11px] text-[var(--ink-secondary)]">
            题号
          </label>
          <Input
            id={`q-${question.id}-no`}
            value={no}
            onChange={(e) => setNo(e.target.value)}
            className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>
        <Field label="题型">
          <Select
            aria-label="题型"
            value={kind}
            onChange={(e) => {
              const nextKind = e.target.value as PaperQuestion['kind'];
              setKind(nextKind);
              if (nextKind === 'written') setRubricOpen(true);
            }}
            className={cn('sm:h-8 max-sm:min-h-[40px] sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          >
            {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(([k, lbl]) => (
              <option key={k} value={k}>
                {lbl}
              </option>
            ))}
          </Select>
        </Field>
        <div>
          <div className="mb-1 flex items-center justify-between gap-1">
            <label htmlFor={`q-${question.id}-max-score`} className="block text-[11px] text-[var(--ink-secondary)]">
              {hasParts ? '母题总分（自动汇总）' : '满分'}
            </label>
            {hasParts && Math.abs(Number(maxScoreText) - partsAnalysis.totalScore) > 0.01 && (
              <button
                type="button"
                onClick={scalePartsToParentTotal}
                className="text-[10.5px] font-medium text-[var(--brand)] hover:underline cursor-pointer"
              >
                等比缩放小问
              </button>
            )}
          </div>
          <Input
            id={`q-${question.id}-max-score`}
            value={maxScoreText}
            onChange={(e) => setMaxScoreText(e.target.value)}
            className={cn('sm:h-8 max-sm:min-h-[40px] font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
          />
        </div>
      </div>

      <div>
        <label
          htmlFor={`q-${question.id}-stem`}
          className="mb-1 block text-[11px] font-medium text-[var(--ink-secondary)]"
        >
          {hasParts ? '母题公共题干 LaTeX 源码 *' : '题干 LaTeX 源码 *'}
        </label>
        <Textarea
          id={`q-${question.id}-stem`}
          rows={stemRows}
          value={stemLatex}
          onChange={(e) => setStemLatex(e.target.value)}
          className={cn('font-mono-data sm:text-xs max-sm:text-[16px]', SOLID_FOCUS_RING)}
        />
      </div>

    </>
  );
}
