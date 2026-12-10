import type { ErrorTag, Paper, PaperQuestion, QuestionResult, Submission, User } from '@hongbi/schema';

export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  return rounded.toFixed(2).replace(/\.?0+$/, '');
}

export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatUsd(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(4)}`;
}

export function formatPercent(rate: number): string {
  if (!Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export const SUBMISSION_STATUS_META: Record<
  Submission['status'],
  { label: string; tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong'; pulse?: boolean }
> = {
  queued: { label: '排队中', tone: 'info', pulse: true },
  grading: { label: '批改中', tone: 'info', pulse: true },
  done: { label: '已完成', tone: 'correct' },
  failed: { label: '失败', tone: 'wrong' },
};

export const PAPER_STATUS_META: Record<
  Paper['status'],
  { label: string; tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong'; pulse?: boolean }
> = {
  queued: { label: '排队提取', tone: 'info', pulse: true },
  extracting: { label: '正在提取', tone: 'info', pulse: true },
  done: { label: '已就绪', tone: 'correct' },
  failed: { label: '提取失败', tone: 'wrong' },
};

export const RESULT_STATUS_META: Record<
  QuestionResult['status'],
  { label: string; tone: 'correct' | 'review' | 'info'; pulse?: boolean }
> = {
  ok: { label: '已定分', tone: 'correct' },
  needs_review: { label: '待确认', tone: 'review' },
  regrading: { label: '重批中', tone: 'info', pulse: true },
};

export const VERDICT_META: Record<
  QuestionResult['verdict'],
  { label: string; symbol: string; tone: 'correct' | 'wrong' | 'review' }
> = {
  correct: { label: '正确', symbol: '✓', tone: 'correct' },
  partial: { label: '部分分', symbol: '△', tone: 'review' },
  wrong: { label: '错误', symbol: '×', tone: 'wrong' },
  blank: { label: '未作答', symbol: '—', tone: 'wrong' },
  review: { label: '存疑', symbol: '?', tone: 'review' },
};

export const QUESTION_KIND_LABEL: Record<PaperQuestion['kind'], string> = {
  choice: '选择题',
  boolean: '判断题',
  fill: '填空题',
  written: '解答题',
};

export const ERROR_TAG_META: Record<
  ErrorTag,
  { label: string; tone: 'wrong' | 'review' | 'info' | 'neutral' }
> = {
  calculation: { label: '计算/符号笔误', tone: 'review' },
  concept: { label: '公式/概念错误', tone: 'wrong' },
  reading: { label: '审题/漏条件', tone: 'review' },
  case_miss: { label: '分类讨论漏解', tone: 'review' },
  strategy: { label: '思路/辅助线缺失', tone: 'info' },
  blank: { label: '空白未作答', tone: 'wrong' },
  other: { label: '其他错因', tone: 'neutral' },
};

export const ERROR_TAG_OPTIONS: Array<{ value: ErrorTag; label: string }> = (
  Object.entries(ERROR_TAG_META) as Array<[ErrorTag, { label: string }]>
).map(([value, meta]) => ({ value, label: meta.label }));

export const ROLE_LABEL: Record<User['role'], string> = {
  admin: '管理员',
  teacher: '教师',
  student: '学生',
};

const FALLBACK_SUBMISSION_STATUS_META: {
  label: string;
  tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong';
  pulse?: boolean;
} = { label: '处理中', tone: 'neutral' };

export function getSubmissionStatusMeta(status: string | null | undefined) {
  if (status && Object.prototype.hasOwnProperty.call(SUBMISSION_STATUS_META, status)) {
    return SUBMISSION_STATUS_META[status as Submission['status']];
  }
  return status ? { label: status, tone: 'neutral' as const } : FALLBACK_SUBMISSION_STATUS_META;
}

const FALLBACK_PAPER_STATUS_META: {
  label: string;
  tone: 'neutral' | 'info' | 'review' | 'correct' | 'wrong';
  pulse?: boolean;
} = { label: '状态未知', tone: 'neutral' };

export function getPaperStatusMeta(status: string | null | undefined) {
  if (status && Object.prototype.hasOwnProperty.call(PAPER_STATUS_META, status)) {
    return PAPER_STATUS_META[status as Paper['status']];
  }
  return status ? { label: status, tone: 'neutral' as const } : FALLBACK_PAPER_STATUS_META;
}

export function getResultStatusMeta(status: string | null | undefined): {
  label: string;
  tone: 'correct' | 'review' | 'info';
  pulse?: boolean;
} {
  if (status && Object.prototype.hasOwnProperty.call(RESULT_STATUS_META, status)) {
    return RESULT_STATUS_META[status as QuestionResult['status']];
  }
  return { label: status || '待确认', tone: 'review' };
}

export function getVerdictMeta(verdict: string | null | undefined): {
  label: string;
  symbol: string;
  tone: 'correct' | 'wrong' | 'review';
} {
  if (verdict && Object.prototype.hasOwnProperty.call(VERDICT_META, verdict)) {
    return VERDICT_META[verdict as QuestionResult['verdict']];
  }
  return VERDICT_META.review;
}

export function getQuestionKindLabel(kind: string | null | undefined): string {
  if (kind && Object.prototype.hasOwnProperty.call(QUESTION_KIND_LABEL, kind)) {
    return QUESTION_KIND_LABEL[kind as PaperQuestion['kind']];
  }
  return '综合题';
}

export function getErrorTagMeta(tag: string | null | undefined) {
  if (tag && Object.prototype.hasOwnProperty.call(ERROR_TAG_META, tag)) {
    return ERROR_TAG_META[tag as ErrorTag];
  }
  return null;
}
