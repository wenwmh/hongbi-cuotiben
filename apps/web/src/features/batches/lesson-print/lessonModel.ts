import { normalizeQuestionNo, type PartResult, type QuestionPart, type SimilarItem } from '@hongbi/schema';
import { normalizeDisplayChoiceOptions } from '@/components/CompositeQuestionView';
import { api } from '@/lib/api';
import type { EnrichedSubmissionResult } from '@/lib/batchReviewApi';
import { formatQuestionHeading, getErrorTagMeta, sanitizeGradingDisplayText } from '@/lib/format';
import { resultPosition } from '../resultPosition';

type Result = EnrichedSubmissionResult;
type Paper = NonNullable<Result['paperQuestion']>;
type Mark = Pick<PartResult, 'verdict' | 'score' | 'maxScore'>;
const proofPrompt = /证明|求证/;

export interface LessonSource {
  result: Result;
  student: string;
  batch: string;
  page: number;
  pageCount: number;
  practice?: SimilarItem;
}

export interface LessonFigure {
  label: string;
  svg?: string | null;
  image?: string;
}

function partLabel(no: string) {
  const trimmed = no.trim();
  return /^\d+$/.test(trimmed) ? '(' + trimmed + ')' : trimmed;
}

function partKey(no: string) {
  return normalizeQuestionNo(no).replace(/^\((\d+)\)$/, '$1');
}

// Only historical records without IDs may use a unique number in both lists.
function findPart(part: QuestionPart, parts: QuestionPart[], rows: PartResult[]) {
  const exact = rows.filter(row => row.partId === part.id);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const sameNo = (row: { partNo: string }) => partKey(row.partNo) === partKey(part.partNo);
  const matches = rows.filter(sameNo);
  if (parts.filter(sameNo).length === 1 && matches.length === 1 && !matches[0].partId) return matches[0];
}

function grade(mark: Mark): { tone: 'pending' | 'full' | 'partial' | 'lost'; text: string } {
  const { score, maxScore, verdict } = mark;
  if (score == null || verdict === 'review') return { tone: 'pending', text: '待核对' };
  if (verdict === 'blank') return { tone: 'lost', text: '未作答' };
  if (score === maxScore && maxScore > 0) return { tone: 'full', text: '满分' };
  if (score > 0) return { tone: 'partial', text: '过程得分' };
  return { tone: 'lost', text: '失分' };
}

function questionBlock(q: Paper, part?: QuestionPart) {
  const source = part ?? q;
  const label = part ? partLabel(part.partNo) : '';
  const key = source.figureImageKey;
  let image: string | undefined;
  if (key) {
    if (part) image = api.paperQuestionPartFigureUrl(q.paperId, q.id, part.id, key);
    else if (q.fromPool) image = api.poolQuestionFigureUrl(q.id, key);
    else image = api.paperQuestionFigureUrl(q.paperId, q.id, key);
  }
  const figures: LessonFigure[] = [];
  if (image || source.figureSvg || (source.figureKind && source.figureKind !== 'none')) {
    figures.push({ label: label ? '第 ' + label + ' 问' : q.figureCaption || '原题图', svg: source.figureSvg, image });
  }
  const { options } = normalizeDisplayChoiceOptions({ ...source, hasFigure: figures.length > 0 });
  for (const option of options) {
    if (!option.figureSvg && !option.figureImageKey) continue;
    const url = q.fromPool
      ? api.poolQuestionOptionFigureUrl(q.id, option.key, option.figureImageKey, part?.id)
      : api.paperQuestionOptionFigureUrl(q.paperId, q.id, option.key, option.figureImageKey, part?.id);
    figures.push({
      label: label + ' 选项 ' + option.key,
      svg: option.figureSvg,
      image: option.figureImageKey ? url : undefined,
    });
  }
  return {
    label,
    stem: source.stemLatex?.trim(),
    options: options.map(o => o.key + '. ' + o.contentLatex).join('　　 '),
    figures,
  };
}

function assessment(label: string, row: PartResult | Result, answer?: string, title?: string) {
  return {
    label, title, ...grade(row), score: row.score, max: row.maxScore,
    work: row.studentAnswerLatex?.trim() || ('selectedOption' in row && row.selectedOption?.trim()) || row.studentSteps?.join('\n'),
    comment: sanitizeGradingDisplayText(row.comment?.trim() || ''),
    tag: getErrorTagMeta(row.errorTag)?.label,
    steps: row.stepScores ?? [],
    answer: answer?.trim(),
  };
}

export function buildLessonPrintModel({ result, batch, student, page, pageCount, practice }: LessonSource) {
  const q = result.paperQuestion;
  const draft = result.draftQuestion;
  const parts = q?.parts ?? [];
  const rows = result.partResults ?? [];
  const main = assessment('整题', result, q?.answerLatex || draft?.answerLatex);
  const matched = new Set<PartResult>();
  const cards = parts.flatMap(part => {
    const row = findPart(part, parts, rows);
    if (!row) return [];
    matched.add(row);
    return [assessment(partLabel(part.partNo), row, part.answerLatex, part.stemLatex)];
  });
  for (const row of rows) {
    if (!matched.has(row)) cards.push(assessment(partLabel(row.partNo), row));
  }
  if (!cards.length) cards.push(main);
  const question = q ? [questionBlock(q), ...parts.map(p => questionBlock(q, p))] : [
    { label: '', stem: draft?.stemLatex?.trim(), options: '', figures: [] },
  ];
  const figures = question.flatMap(block => block.figures);
  const analysis = q?.analysisLatex?.trim() || draft?.analysisLatex?.trim() || draft?.keySteps?.join('\n');
  const solutions = parts.map(part => ({
    label: partLabel(part.partNo),
    title: part.stemLatex,
    isProof: proofPrompt.test(part.stemLatex),
    analysis: part.analysisLatex?.trim(),
    answer: part.answerLatex?.trim(),
  }));
  const hasPartAnswers = solutions.some(step => step.answer);
  if (analysis || (main.answer && !hasPartAnswers) || !parts.length) {
    solutions.unshift({
      label: '整题', title: '',
      isProof: !parts.length && [question[0].stem, result.questionNo, q?.no, draft?.no]
        .some(text => text && proofPrompt.test(text)),
      analysis: analysis || '', answer: hasPartAnswers ? '' : main.answer || '',
    });
  }
  const position = resultPosition(result, pageCount);
  const selectedPage = position.pages.includes(page) ? page : position.defaultPage;
  const slice = result.answerSliceKey && position.pages.length <= 1
    ? api.resultSliceUrl(result.id, { cacheBust: result.answerSliceKey }) : undefined;
  const pageUrl = selectedPage ? api.submissionPageUrl(result.submissionId, selectedPage, 'full') : undefined;
  const boxes = position.regions.filter(region =>
    region.page === selectedPage && region.source === 'teacher' && !region.warning,
  ).map(region => region.bbox);
  const focus = cards.find(card => card.tone === 'lost' || card.tone === 'partial') ?? main;
  const detail = result.wrongExcerptLatex?.trim() || focus.comment || main.comment;
  const diagnosis = detail && detail.length <= 70 ? detail : '逐步核对第 2 页的得分依据。';
  const heading = formatQuestionHeading(result.questionNo);
  const topics = q?.knowledgePoints?.filter(Boolean).slice(0, 3).join(' · ');
  return {
    batch, student, heading, topics, main,
    evidence: { slice, pageUrl, selectedPage, pages: position.pages, boxes, focus, diagnosis },
    review: { cards, practice: practice?.stemLatex?.trim() ? practice : undefined, unmatched: parts.length - matched.size },
    lesson: { solutions, figures },
    redo: { question, figures, hasStem: question.some(block => block.stem) },
  };
}

export type LessonPrintModel = ReturnType<typeof buildLessonPrintModel>;
