import type {
  FigureKind,
  MistakeFigureMode,
  OptionLayout,
  QuestionPart,
  StructuredOption,
} from '@hongbi/schema';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { cn } from '@/components/ui/primitives';

export interface PrintableWorksheetItem {
  key: string;
  title: string;
  metaLabel?: string;
  questionId?: string | null;
  paperId?: string | null;
  paperQuestionId?: string | null;
  stemLatex: string;
  figureImageUrl?: string | null;
  figureSvg?: string | null;
  figureMode?: MistakeFigureMode;
  figureKind?: FigureKind;
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  parts?: readonly QuestionPart[] | null;
  studentWrongLatex?: string;
  studentWrongLabel?: string;
  answerLatex?: string;
  analysisLatex?: string;
}

function formatPartLabel(partNo: string): string {
  const trimmed = partNo.trim();
  if (!trimmed) return '(1)';
  if (/^[（(]/u.test(trimmed) || /^[\u2460-\u2473]/u.test(trimmed)) return trimmed;
  return `(${trimmed})`;
}

interface AnswerBlock {
  key: string;
  heading: string;
  studentWrongLatex?: string;
  studentWrongLabel?: string;
  answerLatex?: string;
  analysisLatex?: string;
}

function collectWorksheetAnswerBlocks(
  items: readonly PrintableWorksheetItem[],
  includeAnswers: boolean,
  includeStudentWrong: boolean,
): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  items.forEach((item, idx) => {
    const baseHeading = `第 ${idx + 1} 题`;
    const wrong = item.studentWrongLatex?.trim() || '';
    if (!includeAnswers) {
      if (includeStudentWrong && wrong) {
        blocks.push({
          key: `${item.key}-wrong`,
          heading: `${baseHeading} · ${item.title}`,
          studentWrongLatex: wrong,
          studentWrongLabel: item.studentWrongLabel,
        });
      }
      return;
    }
    const parts = item.parts ?? [];
    const partsWithSol = parts.filter(
      (p) => p.answerLatex.trim().length > 0 || p.analysisLatex.trim().length > 0,
    );
    const parentAns = item.answerLatex?.trim() || '';
    const parentAna = item.analysisLatex?.trim() || '';

    if (partsWithSol.length > 0) {
      if (wrong || parentAns || parentAna) {
        blocks.push({
          key: `${item.key}-parent`,
          heading: `${baseHeading} · ${item.title}`,
          studentWrongLatex: wrong || undefined,
          studentWrongLabel: item.studentWrongLabel,
          answerLatex: parentAns || undefined,
          analysisLatex: parentAna || undefined,
        });
      }
      partsWithSol.forEach((part, pIdx) => {
        const label = formatPartLabel(part.partNo);
        blocks.push({
          key: `${item.key}-part-${part.id || pIdx}`,
          heading: `${baseHeading} ${label}`,
          answerLatex: part.answerLatex.trim() || undefined,
          analysisLatex: part.analysisLatex.trim() || undefined,
        });
      });
    } else if (wrong || parentAns || parentAna) {
      blocks.push({
        key: `${item.key}-ans`,
        heading: `${baseHeading} · ${item.title}`,
        studentWrongLatex: wrong || undefined,
        studentWrongLabel: item.studentWrongLabel,
        answerLatex: parentAns || undefined,
        analysisLatex: parentAna || undefined,
      });
    }
  });
  return blocks;
}

export function WorksheetPrintBody({
  heading, subtitle, items, includeAnswers, includeStudentWrong = false, isPrintPortal = false, className,
}: {
  heading: string;
  subtitle: string;
  items: readonly PrintableWorksheetItem[];
  includeAnswers: boolean;
  includeStudentWrong?: boolean;
  isPrintPortal?: boolean;
  className?: string;
}) {
  const answerBlocks = (includeAnswers || includeStudentWrong)
    ? collectWorksheetAnswerBlocks(items, includeAnswers, includeStudentWrong) : [];

  return (
    <div
      data-slot={isPrintPortal ? 'worksheet-print-portal-body' : 'worksheet-preview-body'}
      className={cn(
        isPrintPortal
          ? 'text-[#18181B]'
          : 'print-sheet mx-auto max-w-3xl bg-white p-6 sm:p-8 space-y-6 text-[#18181B]',
        className,
      )}
    >
      {/* 第一部分：纯净试题正文（严禁混入任何答案与解析，便于教师按页只打印试题） */}
      <section data-slot="worksheet-questions-section">
        <div className="mb-6 border-b-2 border-[#18181B] pb-3">
          <h2 className="font-serif text-xl font-bold">
            {heading}
            {includeAnswers ? '（卷末附参考答案与解析）' : includeStudentWrong ? '（卷末附原错解记录）' : '（重做练习版）'}
          </h2>
          <p
            className={cn(
              'mt-1 text-xs',
              isPrintPortal ? 'text-[#52525B]' : 'text-[var(--ink-muted)]',
            )}
          >
            {subtitle}
          </p>
        </div>

        <ol className="space-y-6">
          {items.map((item, idx) => (
            <li
              key={item.key}
              className={cn(
                'print-item space-y-2 border-b pb-5 last:border-b-0',
                isPrintPortal ? 'border-[#DCE2EC]' : 'border-[var(--border-default)]',
              )}
            >
              <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                <span className="font-mono-data">{idx + 1}.</span>
                <span>{item.title}</span>
                {item.metaLabel && (
                  <span
                    className={cn(
                      'font-normal text-xs',
                      isPrintPortal ? 'text-[#52525B]' : 'text-[var(--ink-muted)]',
                    )}
                  >
                    {item.metaLabel}
                  </span>
                )}
              </div>
              <CompositeQuestionView
                questionId={item.questionId}
                paperId={item.paperId}
                paperQuestionId={item.paperQuestionId}
                stemLatex={item.stemLatex}
                stemClassName="text-sm leading-relaxed"
                figureImageUrl={item.figureImageUrl}
                figureSvg={item.figureSvg}
                figureMode={item.figureMode}
                figureKind={item.figureKind}
                structuredOptions={item.structuredOptions}
                optionsJson={item.optionsJson}
                optionLayout={item.optionLayout}
                parts={item.parts}
                showPartAnswers={false}
              />
              <div
                className={cn(
                  'h-24 rounded-[4px] border border-dashed',
                  isPrintPortal ? 'border-[#BFC9D9]' : 'border-[var(--border-strong)]',
                )}
              />
            </li>
          ))}
        </ol>
      </section>

      {/* 第二部分：强制换页后的卷末集中参考答案与解析 */}
      {(includeAnswers || includeStudentWrong) && answerBlocks.length > 0 && (
        <section
          data-slot="worksheet-answers-section"
          className="worksheet-answer-section mt-8 space-y-4 pt-4"
        >
          {!isPrintPortal && (
            <div
              className="flex items-center gap-3 text-[11px] text-[var(--ink-muted)]"
              aria-hidden="true"
            >
              <div className="h-px flex-1 border-t border-dashed border-[var(--border-strong)]" />
              <span className="rounded-full border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-0.5 font-medium">
                打印时从此强制换页
              </span>
              <div className="h-px flex-1 border-t border-dashed border-[var(--border-strong)]" />
            </div>
          )}

          <div className="border-b-2 border-[#18181B] pb-2.5">
            <h3 className="font-serif text-lg font-bold">{includeAnswers ? '参考答案与解析' : '原错解记录'}</h3>
            <p className={cn('mt-0.5 text-xs', isPrintPortal ? 'text-[#52525B]' : 'text-[var(--ink-muted)]')}>
              {heading} · 共 {answerBlocks.length} 组{includeAnswers ? '答案解析' : '原错解记录'}
            </p>
          </div>

          <ol className="space-y-4">
            {answerBlocks.map((block) => (
              <li
                key={block.key}
                className={cn(
                  'print-item space-y-1.5 border-l-2 pl-3 text-xs',
                  isPrintPortal ? 'border-[#1E6B4B]' : 'border-[var(--verdict-correct-border)]',
                )}
              >
                <div className="font-mono-data text-xs font-semibold text-[#18181B]">
                  {block.heading}
                </div>
                {block.studentWrongLatex && (
                  <div>
                    <span
                      className={cn(
                        'font-semibold',
                        isPrintPortal ? 'text-[#A83A2A]' : 'text-[var(--verdict-wrong)]',
                      )}
                    >
                      {block.studentWrongLabel || '原错解'}：
                    </span>
                    <MathText text={block.studentWrongLatex} />
                  </div>
                )}
                {block.answerLatex && (
                  <div>
                    <span
                      className={cn(
                        'font-semibold',
                        isPrintPortal ? 'text-[#1E6B4B]' : 'text-[var(--verdict-correct)]',
                      )}
                    >
                      参考答案：
                    </span>
                    <MathText text={block.answerLatex} />
                  </div>
                )}
                {block.analysisLatex && (
                  <div>
                    <span
                      className={cn(
                        'font-semibold',
                        isPrintPortal ? 'text-[#1E6B4B]' : 'text-[var(--verdict-correct)]',
                      )}
                    >
                      解析：
                    </span>
                    <MathText text={block.analysisLatex} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
