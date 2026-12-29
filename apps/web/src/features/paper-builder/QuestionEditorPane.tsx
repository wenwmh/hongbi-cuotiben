import { useLayoutEffect, useRef } from 'react';
import { useQuestionEditor } from './useQuestionEditor';
import { cn } from '@/components/ui/utils';
import { AdvancedSourceDrawer } from './AdvancedSourceDrawer';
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
  const { focusLayout, saving } = editor;
  const lastFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (saving) return;
    if (document.activeElement === document.body && lastFocus.current?.isConnected) {
      lastFocus.current.focus({ preventScroll: true });
    }
    lastFocus.current = null;
  }, [saving]);
  return (
    <>
      <span aria-live="polite" className="sr-only">{saving ? '正在保存本题，编辑已暂时锁定' : ''}</span>
      <fieldset
        disabled={saving}
        aria-busy={saving}
        aria-label="本题编辑与预览"
        onFocusCapture={(event) => { lastFocus.current = event.target; }}
        onChangeCapture={(event) => { if (saving) event.stopPropagation(); }}
        onClickCapture={(event) => { if (saving) event.stopPropagation(); }}
        className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto', !focusLayout && 'lg:grid lg:grid-cols-2 lg:overflow-hidden')}
      >
        {/* 中栏：LaTeX / SVG 源码编辑 */}
        <div className={cn('shrink-0 min-w-0 border-b border-[var(--border-default)] bg-white p-4 space-y-3', !focusLayout && 'lg:overflow-y-auto lg:border-r lg:border-b-0')}>
          <QuestionToolbar editor={editor} />
          <ChoiceFields editor={editor} />
          <CompositeParts editor={editor} />
          <SolutionFields editor={editor} />
          <RubricFields editor={editor} />
          <AdvancedSourceDrawer key={editor.question.id} editor={editor} />
        </div>

        <QuestionPreview editor={editor} />
      </fieldset>
      <SplitQuestionDialog editor={editor} />
      <FigureDialogs editor={editor} />
      <SaveDialogs editor={editor} />
    </>
  );
}
