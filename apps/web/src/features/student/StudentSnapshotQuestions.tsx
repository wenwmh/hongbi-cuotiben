import type { FigureKind, OptionLayout, StructuredOption } from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';

// 题库预览与学生快照共用题面，后者只返回授权图片地址。
interface SnapshotOption {
  key: string;
  label?: string;
  text: string;
  figureSvg?: string | null;
  figureImageUrl?: string | null;
}

function displayOption(option: StructuredOption | SnapshotOption): StructuredOption {
  if ('contentLatex' in option) return option;
  return {
    key: option.key || option.label || '',
    contentLatex: option.text,
    figureSvg: option.figureSvg ?? null,
    figureImageKey: option.figureImageUrl ?? null,
  };
}

interface QuestionBody {
  no: string;
  stemLatex: string;
  optionsJson?: string[];
  structuredOptions?: Array<StructuredOption | SnapshotOption>;
  optionLayout?: OptionLayout;
  figureKind?: FigureKind;
  figureSvg?: string | null;
  figureImageUrl?: string | null;
}

export interface StudentAssignmentQuestionSnapshot extends QuestionBody {
  index: number;
  orderIndex: number;
  parts?: Array<QuestionBody & { id: string }>;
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
      className="min-w-0 max-w-full overflow-x-auto [overflow-wrap:anywhere] [&_svg]:max-w-full [&_img]:max-w-full"
    />
  );
}

export function StudentSnapshotQuestions({ questions }: { questions: StudentAssignmentQuestionSnapshot[] }) {
  return (
    <section aria-label="在线题面" className="min-w-0 max-w-full divide-y divide-[var(--border-default)] bg-white">
      {[...questions].sort((a, b) => a.orderIndex - b.orderIndex).map((question) => (
        <details key={question.index} open className="min-w-0 py-3">
          <summary className="cursor-pointer py-2 text-sm font-semibold text-[var(--brand)]">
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
