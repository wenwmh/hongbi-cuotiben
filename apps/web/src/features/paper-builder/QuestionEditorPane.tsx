import { useQuestionEditor } from './useQuestionEditor';
import { cn } from '@/components/ui/utils';
import { QuestionToolbar } from './QuestionToolbar';
import { ChoiceFields } from './ChoiceFields';
import { CompositeParts } from './CompositeParts';
import { SolutionFields } from './SolutionFields';
import { RubricFields } from './RubricFields';
import { QuestionPreview } from './QuestionPreview';
import { SplitQuestionDialog } from './SplitQuestionDialog';
import { FigureDialogs } from './FigureDialogs';
import { SaveDialogs } from './SaveDialogs';

/** 按 question.id 强隔离的单题 LaTeX & 矢量配图编辑器（含复合小问、图形选项、AI 矢量重绘与原地拆合题） */
export function QuestionEditorPane(props: Parameters<typeof useQuestionEditor>[0]) {
  const editor = useQuestionEditor(props);
  const { focusLayout } = editor;
  return (
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto', !focusLayout && 'lg:grid lg:grid-cols-2 lg:overflow-hidden')}>
      {/* 中栏：LaTeX / SVG 源码编辑 */}
      <div className={cn('shrink-0 min-w-0 border-b border-[var(--border-default)] bg-white p-4 space-y-3', !focusLayout && 'lg:overflow-y-auto lg:border-r lg:border-b-0')}>
        <QuestionToolbar editor={editor} />
        <ChoiceFields editor={editor} />
        <CompositeParts editor={editor} />
        <SolutionFields editor={editor} />
        <RubricFields editor={editor} />
      </div>

      <QuestionPreview editor={editor} />
      <SplitQuestionDialog editor={editor} />
      <FigureDialogs editor={editor} />
      <SaveDialogs editor={editor} />
    </div>
  );
}
