import type { PoolQuestionView } from '@hongbi/schema';
import { isMathVectorFigureKind } from '@/lib/format';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import type { AssessmentSource } from '../mistakes/assessment';

export {
  listQuestions,
  loadCatalog,
  pageSize,
  useCatalogSources,
  useClassRates,
  usePaperSources,
  useVisibleFigureDetails,
  type PageParams,
} from './catalogQueries';

export type QuestionReadiness = {
  canVerify: boolean;
  canConfirmAnswer: boolean;
  canAssemble: boolean;
  blockers?: Array<{ code: string; message: string }>;
};

// Optional projections are absent on pre-assessment servers.
export type BankQuestion = PoolQuestionView & {
  summary?: boolean;
  hasFigureSvg?: boolean;
  evidenceImageKey?: string;
  panelEvidence?: Record<string, string>;
  paperIds?: string[];
  topicIds?: string[];
  difficulty?: 'easy' | 'medium' | 'hard' | null;
  assessmentSource?: AssessmentSource | null;
  primaryTopic?: string;
  secondaryTopics?: string[];
  aiTopicSuggestions?: string[] | null;
  pendingVector?: boolean;
  readiness?: QuestionReadiness | null;
  classErrorRate?: number | null;
  classApplicableCount?: number;
  assemblyCount?: number;
};

/** 仅返回教师已审定的正式考点（未入库 AI 题未绑正式考点时不冒充正式徽章）。 */
export function officialTopicsOf(q: BankQuestion): string[] {
  const curated = [q.primaryTopic, ...(q.secondaryTopics ?? [])].filter((t): t is string => !!t);
  if (curated.length) return [...new Set(curated)];
  if (q.poolStatus === 'verified') return [...new Set(q.knowledgePoints ?? [])];
  return [];
}

/** 仅在「校题与标签」中展示的 AI 候选考点建议。 */
export function suggestedTopicsOf(q: BankQuestion): string[] {
  const official = new Set(officialTopicsOf(q));
  const candidates = [
    ...(q.aiTopicSuggestions ?? []),
    ...(q.poolStatus !== 'verified' && !official.size ? (q.knowledgePoints ?? []) : []),
  ];
  return [...new Set(candidates.map((t) => t.trim()).filter((t) => t && !official.has(t)))];
}

export function topicsOf(q: BankQuestion): string[] {
  return officialTopicsOf(q);
}

export function classRate(q: BankQuestion, fallback?: { missed: number; count: number }) {
  if (q.classErrorRate != null) return q.classErrorRate;
  if (q.classApplicableCount === 0) return undefined;
  return fallback?.count ? fallback.missed / fallback.count : undefined;
}

export function category(q: PoolQuestionView) {
  if (q.kind === 'choice') return '选择题';
  if (q.kind === 'boolean') return '判断题';
  if (q.kind === 'fill') return '填空题';
  return /求证|证明|证得/.test(q.stemLatex) ? '证明题' : '解答题';
}

export function difficulty(q: BankQuestion) {
  if (q.difficulty) return { easy: '基础', medium: '中等', hard: '压轴' }[q.difficulty];
  const tagged = officialTopicsOf(q).find((t) => /^(基础|中等|压轴)$/.test(t));
  if (tagged) return tagged;
  if (q.defaultMaxScore <= 0) return '未标注';
  if (q.defaultMaxScore >= 10) return '压轴';
  return q.defaultMaxScore <= 4 ? '基础' : '中等';
}

type Figure = { hasFigureSvg?: boolean; figureImageKey?: string | null; figureSvg?: string | null };

export function hasCatalogSvg(q: BankQuestion) {
  const available = (panel: Figure) => !!(panel.hasFigureSvg || panel.figureSvg);
  return available(q) || q.structuredOptions?.some(available) ||
    q.parts?.some((part) => available(part) || part.structuredOptions?.some(available));
}

export function evidencePanels(q: BankQuestion) {
  const labels = new Map<string, string[]>();
  const add = (key: string | undefined, label: string) => {
    if (!key) return;
    const names = labels.get(key) ?? [];
    if (!names.includes(label)) names.push(label);
    labels.set(key, names);
  };
  add(q.evidenceImageKey, '题干');
  for (const [panel, key] of Object.entries(q.panelEvidence ?? {})) {
    const [parent, option] = panel.split('/option/');
    const partId = parent.slice('part/'.length);
    const part = q.parts?.find((p) => p.id === partId);
    const name = parent === 'stem' ? '题干' : '小问 ' + (part?.partNo ?? partId);
    add(key, option ? name + ' · 选项 ' + option : name);
  }
  return Array.from(labels, ([key, names]) => ({ key, label: names.join('、') }));
}

function missingVector(figures: Figure[]) {
  const media = figures.filter((item) => item.figureImageKey || item.figureSvg || item.hasFigureSvg);
  return !media.length || media.some((item) => !item.hasFigureSvg && !sanitizeSvgClient(item.figureSvg ?? ''));
}

export function needsVector(q: PoolQuestionView) {
  const parts = q.parts ?? [];
  const figures = (part: (typeof parts)[number]) => [part, ...(part.structuredOptions ?? [])];
  if (isMathVectorFigureKind(q.figureKind)) {
    return missingVector([q, ...(q.structuredOptions ?? []), ...parts.flatMap(figures)]);
  }
  return parts.some((part) => isMathVectorFigureKind(part.figureKind) && missingVector(figures(part)));
}

/** 根本缺图（与已有矢量图但待人工确认严格区分）。 */
export function isMissingFigure(q: BankQuestion) {
  if (needsVector(q)) return true;
  if (q.figureKind === 'none' || q.figureKind == null) return false;
  return /^\s*如图/.test(q.stemLatex.trim()) && !hasCatalogSvg(q) && !q.figureImageKey;
}

/** 已有矢量图，等待教师目视审核确认。 */
export function isPendingVectorReview(q: BankQuestion) {
  if (isMissingFigure(q) || !hasCatalogSvg(q)) return false;
  return Boolean(q.pendingVector ?? (q.poolStatus === 'candidate' && isMathVectorFigureKind(q.figureKind)));
}

export function requiresReview(q: BankQuestion) {
  return isMissingFigure(q) || Boolean(
    q.pendingVector ?? (q.poolStatus === 'candidate' && isMathVectorFigureKind(q.figureKind)),
  );
}

export function isAssemblablePoolQuestion(q: BankQuestion) {
  if (q.readiness) return q.readiness.canAssemble;
  if (q.poolStatus !== 'verified' || isMissingFigure(q)) return false;
  const hasWarn = (text?: string | null) =>
    Boolean(text && (text.includes('冲突待核') || text.includes('未经数值沙箱验证')));
  return !hasWarn(q.analysisLatex) && !(q.parts ?? []).some((p) => hasWarn(p.analysisLatex));
}
