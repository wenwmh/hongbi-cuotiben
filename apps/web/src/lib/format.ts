import type {
  AnswerSource,
  ErrorTag,
  FigureKind,
  Paper,
  PaperQuestion,
  PoolStatus,
  QuestionResult,
  Submission,
  User,
} from '@hongbi/schema';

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

export const FIGURE_KIND_LABEL: Record<FigureKind, string> = {
  none: '无配图',
  geometry: '几何图形',
  function_plot: '函数图像',
  chart: '统计图表',
  circuit: '物理电路图',
  illustration: '实景/插图',
};

export const POOL_STATUS_META: Record<
  PoolStatus,
  { label: string; tone: 'correct' | 'review' | 'neutral' }
> = {
  verified: { label: '已入库', tone: 'correct' },
  candidate: { label: '待确认', tone: 'review' },
  incomplete: { label: '待补全', tone: 'neutral' },
};

export const ANSWER_SOURCE_LABEL: Record<AnswerSource, string> = {
  official: '原卷标准答案',
  ai_generated: 'AI 拟答 · 保存即确认',
  teacher: '教师审定',
  none: '暂无参考答案',
};

export function isMathVectorFigureKind(kind: FigureKind | null | undefined): boolean {
  return (
    kind === 'geometry' ||
    kind === 'function_plot' ||
    kind === 'chart' ||
    kind === 'circuit' ||
    ['number_line', 'coordinate', 'solid_geometry', 'statistical_chart'].includes(kind ?? '')
  );
}

export function getFigureKindLabel(kind: string | null | undefined): string {
  if (kind && Object.prototype.hasOwnProperty.call(FIGURE_KIND_LABEL, kind)) {
    return FIGURE_KIND_LABEL[kind as FigureKind];
  }
  return '配图';
}

export function getPoolStatusMeta(status: string | null | undefined) {
  if (status && Object.prototype.hasOwnProperty.call(POOL_STATUS_META, status)) {
    return POOL_STATUS_META[status as PoolStatus];
  }
  return POOL_STATUS_META.verified;
}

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

const INVALID_QUESTION_NO_RE =
  /(?:未显示|未知|无题号|未标号|未识别|不明|null|undefined|unknown|n\/a|none)/i;

function extractCleanQuestionNo(questionNo: string | null | undefined): string | null {
  const raw = (questionNo ?? '').trim();
  if (!raw || INVALID_QUESTION_NO_RE.test(raw) || raw.length > 16) {
    return null;
  }
  const stripped = raw.replace(/^第\s*/, '').replace(/\s*题$/, '').trim();
  if (!stripped || INVALID_QUESTION_NO_RE.test(stripped)) {
    return null;
  }
  return stripped;
}

/** 题号显示保护：空值或非题号描述词统一优雅渲染为「未标号题」，彻底消灭「第 题号未显示 题」 */
export function formatQuestionHeading(questionNo: string | null | undefined): string {
  const clean = extractCleanQuestionNo(questionNo);
  return clean ? `第 ${clean} 题` : '未标号题';
}

/** 矩阵紧凑列头专用题号：空值或无效题号显示「未标」 */
export function formatQuestionShortBadge(questionNo: string | null | undefined): string {
  return extractCleanQuestionNo(questionNo) ?? '未标';
}

/** 紧凑井号题号标签（如 #6），无效题号显示「未标号题」 */
export function formatQuestionHashLabel(questionNo: string | null | undefined): string {
  const clean = extractCleanQuestionNo(questionNo);
  return clean ? `#${clean}` : '未标号题';
}

const MATH_OR_LATEX_TEXT_SEGMENT_RE =
  /(\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\])+\$|\\(?:text|mathrm)\{[^{}]*\})/g;

function sanitizePlainGradingTextSegment(segment: string): string {
  return segment
    .replace(/\bmax_score\b(?:\s*(?=[\u4e00-\u9fa5]))?/gi, '满分')
    .replace(/\bstep_scores\b(?:\s*(?=[\u4e00-\u9fa5]))?/gi, '步骤分')
    .replace(/\bneeds_review\b(?:\s*(?=[\u4e00-\u9fa5]))?/gi, '待复核')
    .replace(
      /(?<![\\a-zA-Z0-9_-])score(?![a-zA-Z0-9_-])(\s*)/gi,
      (match, trailingWs: string, offset: number, whole: string) => {
        const before = whole.slice(0, offset);
        const after = whole.slice(offset + match.length);
        const hasZhAfter = /^[\u4e00-\u9fa5]/.test(after);
        const hasZhBefore = /[\u4e00-\u9fa5，、；：（(]\s*$/.test(before);
        if (!hasZhAfter && !hasZhBefore) return match;
        return hasZhAfter ? '得分' : `得分${trailingWs}`;
      },
    );
}

/**
 * 显示层净化函数：将历史 AI 评语/摘录中泄漏的内部字段名自然转为中文，
 * 同时跳过 $...$/$$...$$ 数学块、\text{...}/\mathrm{...}、z-score 与纯英文句子。
 */
export function sanitizeGradingDisplayText(raw: string): string {
  if (!raw) return '';
  const parts = raw.split(MATH_OR_LATEX_TEXT_SEGMENT_RE);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : sanitizePlainGradingTextSegment(part)))
    .join('');
}
