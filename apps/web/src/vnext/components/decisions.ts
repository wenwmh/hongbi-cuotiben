import { paperLabel } from '../api/paperOrder';
import type { FigureGroup } from './QuestionFigureRenderer';
import type { AssessmentCard, Outcome, Payload, Workspace } from '../api/assessment';

export type AssessmentChoice = Payload<'decisions'>['option_key'];
type FigureChoice = 'approve_svg' | 'redraw' | 'upload_svg' | 'defer';
export type Choice = AssessmentChoice | FigureChoice;
export type Decision<K extends Choice = Choice> = {
  card_id: string;
  expected_version: number;
  option_key: K;
  request_id: string;
};

export interface ReviewCard<K extends Choice = Choice> {
  card_id: string;
  expected_version: number;
  domain: 'extract_figure' | 'ingest_identity' | 'duplicate_pages' | 'review_result';
  subject: string;
  question: string;
  detail?: string;
  proposed?: FigureGroup;
  deferred?: boolean;
  pages: { id: string; caption: string }[];
  options: { key: K; label: string }[];
  affirmative?: K;
}

export const outcomeText: Record<Outcome, string> = {
  correct: '正确', partial: '部分正确', wrong: '错误', blank: '空白',
  ungraded: '待批改', unreadable: '看不清', missing: '缺页', exempt: '免评',
};

const labels: Record<AssessmentChoice, string> = {
  confirm: '确认判分', request_evidence: '请补充清晰作答', manual_review: '转人工批改',
  bind: '确认归属', keep_anonymous: '保留匿名', confirm_shared: '确认共用页',
  defer: '暂挂', resume: '继续核对',
};

export function identity(card: Pick<ReviewCard, 'card_id' | 'expected_version'>) {
  return JSON.stringify([card.card_id, card.expected_version]);
}

export function toReviewCard(card: AssessmentCard, data: Workspace): ReviewCard<AssessmentChoice> {
  const person = data.participants.find(p => p.participant_id === card.participant_id);
  const pages = card.page_ids.length ? card.page_ids : person?.pages ?? [];
  const leaf = data.leaves.find(l => l.scoring_leaf_id === card.scoring_leaf_id);
  const candidate = card.candidate_student_id
    ? data.participants.find(p => p.student_id === card.candidate_student_id) : undefined;
  const deferred = card.state === 'deferred';
  const common = {
    card_id: card.card_id,
    expected_version: card.expected_version,
    deferred,
    options: card.options.map(key => ({ key, label: labels[key] })),
    pages: pages.map(id => {
      const owner = data.participants.find(p => p.pages.includes(id));
      return { id, caption: owner ? `${owner.label || '未署名'} · 第 ${owner.pages.indexOf(id) + 1} 页` : '原卷' };
    }),
  };
  const who = person?.label || '未署名';
  if (card.kind === 'score') {
    const suggestion = card.outcome && outcomeText[card.outcome];
    const points = card.earned_units == null ? '' : `，得 ${card.earned_units / 100} 分`;
    return {
      ...common, domain: 'review_result',
      subject: leaf ? `${who} · ${paperLabel(leaf)}` : who,
      question: suggestion && card.options.includes('confirm')
        ? `这份作答判为「${suggestion}」${points}，合适吗？` : '这份作答需要怎样处理？',
      detail: leaf?.standard ?? undefined,
      affirmative: 'confirm',
    };
  }
  if (card.kind === 'claim') {
    return {
      ...common, domain: 'ingest_identity', subject: who,
      question: `这份作答属于${candidate?.label || '认领的学生'}吗？`,
      affirmative: 'bind',
    };
  }
  return {
    ...common, domain: 'duplicate_pages', subject: card.kind === 'whole' ? '整份重复' : '部分页面重复',
    question: '这些相同的页面是共用材料吗？', affirmative: 'confirm_shared',
  };
}
