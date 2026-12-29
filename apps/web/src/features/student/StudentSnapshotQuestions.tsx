import type { StudentAssignmentQuestionSnapshot, StructuredOption } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';

type QuestionBody = Omit<StudentAssignmentQuestionSnapshot, 'index' | 'orderIndex' | 'parts'>;

function displayOption(option: QuestionBody['structuredOptions'][number]): StructuredOption {
  return {
    key: option.key || option.label,
    contentLatex: option.text,
    figureSvg: option.figureSvg,
    figureImageKey: option.figureImageUrl,
  };
}

function QuestionContent({ item }: { item: QuestionBody }) {
  return (
    <CompositeQuestionView
      stemLatex={item.stemLatex}
      optionsJson={item.optionsJson}
      structuredOptions={item.structuredOptions?.map(displayOption)}
      optionLayout={item.optionLayout}
      figureKind={item.figureKind}
      figureSvg={item.figureSvg}
      figureImageUrl={item.figureImageUrl}
      optionFigureUrlResolver={(_, url) => url.startsWith('/api/') ? url : null}
      className="min-w-0 max-w-full overflow-x-auto font-editorial-serif [overflow-wrap:anywhere] [&_svg]:max-w-full [&_img]:max-w-full"
    />
  );
}

export function StudentSnapshotQuestions({ questions }: { questions: StudentAssignmentQuestionSnapshot[] }) {
  return (
    <section aria-label="在线题面" className="min-w-0 max-w-full divide-y divide-[var(--border-default)] bg-[var(--bg-surface)]">
      {[...questions].sort((a, b) => a.orderIndex - b.orderIndex).map((question) => (
        <details key={question.index} open className="min-w-0 py-3">
          <summary className="min-h-[44px] cursor-pointer py-3 text-sm font-semibold text-[var(--brand)]">
            第 {question.no} 题
          </summary>
          <QuestionContent item={question} />
          {question.parts?.map((part) => (
            <div key={part.id} className="mt-3 border-l-2 border-[var(--border-default)] pl-3">
              <p className="mb-1 text-sm font-semibold">{part.no}</p>
              <QuestionContent item={part} />
            </div>
          ))}
        </details>
      ))}
    </section>
  );
}
