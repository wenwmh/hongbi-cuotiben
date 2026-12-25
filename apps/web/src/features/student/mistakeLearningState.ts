import type { StudentMistakeView } from '@hongbi/schema';
import { getReviewReminder } from '@/lib/mistakesApi';

export type MistakeLearningState =
  | 'unattempted'
  | 'submitted_unchecked'
  | 'needs_revision'
  | 'ai_passed'
  | 'self_mastered';

export type MistakeStateInput = Pick<
  StudentMistakeView,
  'corrected' | 'mastered' | 'createdAt' | 'corrections'
>;

export type TodayReviewPriority = 1 | 2 | 3;

export type TodayReviewReason = 'needs_revision' | 'unattempted' | 'due_review';

export interface TodayReviewQueueItem<T extends MistakeStateInput = StudentMistakeView> {
  mistake: T;
  state: MistakeLearningState;
  priority: TodayReviewPriority;
  reason: TodayReviewReason;
  reasonLabel: string;
  overdueDays: number;
}

export interface MistakeStateSummary {
  total: number;
  pendingReviewCount: number;
  unattemptedCount: number;
  submittedUncheckedCount: number;
  needsRevisionCount: number;
  aiPassedCount: number;
  selfMasteredCount: number;
  dueReviewCount: number;
}

export interface MistakeLearningStateMeta {
  state: MistakeLearningState;
  label: string;
  shortLabel: string;
  description: string;
  disclaimer?: string;
  badgeClass: string;
  tone: 'wrong' | 'info' | 'correct' | 'brand';
}

export const AI_PASS_DISCLAIMER = 'AI 复查参考，非教师批改确认';

export const MASTER_UNVERIFIED_CONFIRM_TEXT =
  '尚未通过订正复查，确认先自评为已掌握吗？';

function parseIsoMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 选取最新一条订正记录：优先比较有效 createdAt 时间戳，时间相同时以更大 index / 更靠后位置为准。
 */
export function getLatestCorrection(
  corrections: MistakeStateInput['corrections'],
): MistakeStateInput['corrections'][number] | null {
  if (!corrections || corrections.length === 0) return null;
  let latest = corrections[0];
  let latestMs = parseIsoMs(latest.createdAt);
  let latestPos = 0;

  for (let i = 1; i < corrections.length; i += 1) {
    const item = corrections[i];
    const ms = parseIsoMs(item.createdAt);
    if (ms > latestMs) {
      latest = item;
      latestMs = ms;
      latestPos = i;
    } else if (ms === latestMs) {
      const itemIdx = typeof item.index === 'number' ? item.index : i;
      const latestIdx = typeof latest.index === 'number' ? latest.index : latestPos;
      if (itemIdx >= latestIdx) {
        latest = item;
        latestMs = ms;
        latestPos = i;
      }
    }
  }
  return latest;
}

/**
 * 推导错题精细五态学习语义（零虚假归零）：
 * 1. self_mastered：mastered === true
 * 2. unattempted：无订正记录且未掌握
 * 3. submitted_unchecked：已提交订正但最新一条尚无 aiReview
 * 4. ai_passed：最新一条 aiReview.verdict === 'correct' 且未掌握
 * 5. needs_revision：最新一条 aiReview.verdict 为任意非通过判定（wrong / incorrect / partial / needs_revision 等）
 */
export function deriveMistakeLearningState(
  mistake: MistakeStateInput,
): MistakeLearningState {
  if (mistake.mastered) {
    return 'self_mastered';
  }

  const latest = getLatestCorrection(mistake.corrections);
  if (!latest) {
    return mistake.corrected ? 'submitted_unchecked' : 'unattempted';
  }

  if (!latest.aiReview) {
    return 'submitted_unchecked';
  }

  const verdict = String(latest.aiReview.verdict ?? '')
    .trim()
    .toLowerCase();
  if (verdict === 'correct') {
    return 'ai_passed';
  }
  return 'needs_revision';
}

// 作业队列统计本次是否已处理，三天后的复习提醒只影响今日复习队列。
export function isAssignmentCorrectionComplete(mistake: MistakeStateInput): boolean {
  const state = deriveMistakeLearningState(mistake);
  return state === 'ai_passed' || state === 'self_mastered' || state === 'submitted_unchecked';
}

/**
 * 是否需要二次确认后才允许自评为已掌握：
 * unattempted / submitted_unchecked / needs_revision 严禁顶部无门槛一键裸点标为已掌握。
 */
export function requiresMasteryConfirmation(
  state: MistakeLearningState,
): boolean {
  return (
    state === 'unattempted' ||
    state === 'submitted_unchecked' ||
    state === 'needs_revision'
  );
}

export function getMistakeLearningStateMeta(
  state: MistakeLearningState,
): MistakeLearningStateMeta {
  switch (state) {
    case 'unattempted':
      return {
        state,
        label: '未尝试',
        shortLabel: '未尝试',
        description: '尚未提交过订正，建议独立重做一遍',
        badgeClass:
          'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
        tone: 'wrong',
      };
    case 'submitted_unchecked':
      return {
        state,
        label: '已提交订正 · 待 AI 复查',
        shortLabel: '待 AI 复查',
        description: '已上传订正记录，可发起 AI 复查核验思路',
        badgeClass:
          'border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] text-[var(--verdict-info)]',
        tone: 'info',
      };
    case 'needs_revision':
      return {
        state,
        label: 'AI 复查仍需完善',
        shortLabel: '仍需完善',
        description: 'AI 复查发现步骤或结论仍有偏差，请修改后再次提交',
        badgeClass:
          'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
        tone: 'wrong',
      };
    case 'ai_passed':
      return {
        state,
        label: 'AI 复查通过',
        shortLabel: 'AI 复查通过',
        description: 'AI 复查结论通过，如确认独立掌握可标为已掌握',
        disclaimer: AI_PASS_DISCLAIMER,
        badgeClass:
          'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]',
        tone: 'correct',
      };
    case 'self_mastered':
      return {
        state,
        label: '自评已掌握',
        shortLabel: '自评已掌握',
        description: '已自评为掌握，可随时回来复盘抽检',
        badgeClass:
          'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]',
        tone: 'brand',
      };
  }
}

/**
 * 判定题目是否仍属于「待复习 / 需完善」：
 * - self_mastered 绝不计入；
 * - needs_revision 即使 corrected === true 也必须计入（杜绝传错图即归零）；
 * - unattempted 必须计入；
 * - 未掌握且命中 3 天复习提醒（getReviewReminder）的题目也计入。
 */
export function isPendingReviewMistake(
  mistake: MistakeStateInput,
  now: number | Date = Date.now(),
): boolean {
  const state = deriveMistakeLearningState(mistake);
  if (state === 'self_mastered') return false;
  if (state === 'needs_revision' || state === 'unattempted') return true;
  const nowMs = now instanceof Date ? now.getTime() : now;
  return getReviewReminder(mistake, nowMs) !== null;
}

/**
 * 编排首屏「今天建议复习 N 道」队列：
 * - 优先级 1：needs_revision（AI 复查仍需完善）
 * - 优先级 2：unattempted（从未尝试订正）
 * - 优先级 3：已到期未掌握（!mastered 且命中 getReviewReminder >= 3 天）
 * - self_mastered 严格排除，不进入今日推荐队列。
 */
export function buildTodayReviewQueue<T extends MistakeStateInput>(
  mistakes: readonly T[],
  now: number | Date = Date.now(),
): TodayReviewQueueItem<T>[] {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const items: Array<TodayReviewQueueItem<T> & { originalIndex: number }> = [];

  mistakes.forEach((mistake, originalIndex) => {
    const state = deriveMistakeLearningState(mistake);
    if (state === 'self_mastered') return;

    const reminder = getReviewReminder(mistake, nowMs);
    const overdueDays = reminder?.days ?? 0;

    if (state === 'needs_revision') {
      items.push({
        mistake,
        state,
        priority: 1,
        reason: 'needs_revision',
        reasonLabel: 'AI 复查仍需完善',
        overdueDays,
        originalIndex,
      });
      return;
    }

    if (state === 'unattempted') {
      items.push({
        mistake,
        state,
        priority: 2,
        reason: 'unattempted',
        reasonLabel: '未尝试订正',
        overdueDays,
        originalIndex,
      });
      return;
    }

    if (reminder) {
      items.push({
        mistake,
        state,
        priority: 3,
        reason: 'due_review',
        reasonLabel: reminder.label,
        overdueDays,
        originalIndex,
      });
    }
  });

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.overdueDays !== b.overdueDays) return b.overdueDays - a.overdueDays;
    const aCreated = parseIsoMs(a.mistake.createdAt);
    const bCreated = parseIsoMs(b.mistake.createdAt);
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.originalIndex - b.originalIndex;
  });

  return items.map(({ originalIndex: _idx, ...rest }) => rest);
}

/**
 * 统计五态分布与真实待复习量（pendingReviewCount 与今日复习队列精准一致）。
 */
export function summarizeMistakeStates(
  mistakes: readonly MistakeStateInput[],
  now: number | Date = Date.now(),
): MistakeStateSummary {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const summary: MistakeStateSummary = {
    total: mistakes.length,
    pendingReviewCount: 0,
    unattemptedCount: 0,
    submittedUncheckedCount: 0,
    needsRevisionCount: 0,
    aiPassedCount: 0,
    selfMasteredCount: 0,
    dueReviewCount: 0,
  };

  for (const mistake of mistakes) {
    const state = deriveMistakeLearningState(mistake);
    switch (state) {
      case 'unattempted':
        summary.unattemptedCount += 1;
        summary.pendingReviewCount += 1;
        break;
      case 'submitted_unchecked':
        summary.submittedUncheckedCount += 1;
        if (getReviewReminder(mistake, nowMs)) {
          summary.dueReviewCount += 1;
          summary.pendingReviewCount += 1;
        }
        break;
      case 'needs_revision':
        summary.needsRevisionCount += 1;
        summary.pendingReviewCount += 1;
        break;
      case 'ai_passed':
        summary.aiPassedCount += 1;
        if (getReviewReminder(mistake, nowMs)) {
          summary.dueReviewCount += 1;
          summary.pendingReviewCount += 1;
        }
        break;
      case 'self_mastered':
        summary.selfMasteredCount += 1;
        break;
    }
  }

  return summary;
}

export interface AssignmentQueueQuery {
  assignmentId: string | null;
  queueIds: string[];
}

/**
 * 解析成绩单跳转契约：?assignmentId=<id>&queue=<qrId1,qrId2,...>
 */
export function parseAssignmentQueueParams(
  searchParams: URLSearchParams,
): AssignmentQueueQuery {
  const rawAssignmentId = searchParams.get('assignmentId')?.trim() || null;
  const rawQueue = searchParams.get('queue')?.trim() || '';
  if (!rawQueue) {
    return { assignmentId: rawAssignmentId, queueIds: [] };
  }
  const seen = new Set<string>();
  const queueIds: string[] = [];
  for (const part of rawQueue.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    queueIds.push(trimmed);
  }
  return { assignmentId: rawAssignmentId, queueIds };
}

/**
 * 按 URL queue 顺序匹配本次作业错题队列（同时兼容 questionResultId 与 mistake.id）。
 */
export function buildAssignmentCorrectionQueue<
  T extends Pick<StudentMistakeView, 'id' | 'source'>,
>(mistakes: readonly T[], queueIds: readonly string[]): T[] {
  if (queueIds.length === 0 || mistakes.length === 0) return [];
  const matched: T[] = [];
  const addedMistakeIds = new Set<string>();

  for (const qid of queueIds) {
    const hit =
      mistakes.find((m) => m.source?.questionResultId === qid) ??
      mistakes.find((m) => m.id === qid);
    if (hit && !addedMistakeIds.has(hit.id)) {
      addedMistakeIds.add(hit.id);
      matched.push(hit);
    }
  }
  return matched;
}
