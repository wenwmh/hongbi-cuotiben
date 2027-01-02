import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { CollapseMotion } from '@/components/ui/motion';
import { MathText } from '@/components/MathText';
import { api } from '@/lib/api';
import type { BankQuestion } from './catalog';

export { EditQuestion } from './EditQuestionDialog';

export function Question({ q, answers = false }: { q: BankQuestion; answers?: boolean }) {
  const deferredStem = q.summary && q.hasFigureSvg && !q.figureImageKey &&
    !q.structuredOptions?.length && !q.parts?.length;
  return (
    <>
      <CompositeQuestionView
        {...q}
        figureKind={deferredStem ? 'none' : q.figureKind}
        questionId={q.id}
        showPartAnswers={answers}
        sideFigure={!q.parts?.length}
        figureImageUrl={q.figureImageKey ? api.poolQuestionFigureUrl(q.id, q.figureImageKey) : null}
      />
      <CollapseMotion open={answers} fade={false}>
        <div className="hb-answer">
          <div>
            <b className="hb-answer-label">答案</b>
            <MathText text={q.answerLatex} emptyFallback={q.parts?.length ? '见各小问' : '暂无参考答案'} />
          </div>
          {q.analysisLatex && (
            <div>
              <b className="hb-answer-label">解析</b>
              <MathText text={q.analysisLatex} />
            </div>
          )}
        </div>
      </CollapseMotion>
    </>
  );
}
