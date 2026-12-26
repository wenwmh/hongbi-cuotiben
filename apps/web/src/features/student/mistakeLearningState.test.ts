import { describe, expect, it } from 'vitest';
import type { StudentMistakeView } from '@hongbi/schema';
import {
  AI_PASS_DISCLAIMER,
  buildAssignmentCorrectionQueue,
  buildTodayReviewQueue,
  deriveMistakeLearningState,
  getLatestCorrection,
  getMistakeLearningStateMeta,
  isPendingReviewMistake,
  parseAssignmentQueueParams,
  requiresMasteryConfirmation,
  summarizeMistakeStates,
} from './mistakeLearningState';

const NOW = Date.parse('2026-04-20T12:00:00.000Z');
const ONE_DAY_AGO = '2026-04-19T12:00:00.000Z';
const FOUR_DAYS_AGO = '2026-04-16T12:00:00.000Z';
const SIX_DAYS_AGO = '2026-04-14T12:00:00.000Z';

function makeMistake(
  id: string,
  overrides: Partial<StudentMistakeView> = {},
): StudentMistakeView {
  return {
    id,
    title: `错题 ${id}`,
    questionId: null,
    stemLatex: `$x^2 = 1$`,
    studentWrongLatex: '$x = 1$',
    analysisLatex: '遗漏负根',
    figureSvg: null,
    figureMode: 'auto',
    hasFigureImage: false,
    favorite: false,
    mastered: false,
    corrected: false,
    correctionCount: 0,
    corrections: [],
    source: {
      classId: 'cls-1',
      assignmentId: 'asgn-1',
      assignmentTitle: '周测',
      className: '高一（1）班',
      questionNo: id,
      questionResultId: `qr-${id}`,
      page: 1,
      showAnswers: true,
    },
    createdAt: ONE_DAY_AGO,
    updatedAt: ONE_DAY_AGO,
    ...overrides,
  };
}

describe('mistakeLearningState 纯函数全分支单测', () => {
  it('deriveMistakeLearningState 精确区分五态且不把传错图当已完成', () => {
    // 1. unattempted
    expect(deriveMistakeLearningState(makeMistake('u1'))).toBe('unattempted');

    // 2. submitted_unchecked（已交订正但无 aiReview）
    const submittedUnchecked = makeMistake('s1', {
      corrected: true,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: ONE_DAY_AGO,
          answer: '$x=\\pm 1$',
          hasImage: false,
          imageMime: null,
          aiReview: null,
        },
      ],
    });
    expect(deriveMistakeLearningState(submittedUnchecked)).toBe('submitted_unchecked');

    // 边界：corrected=true 但历史数据 corrections 为空
    expect(
      deriveMistakeLearningState(makeMistake('s-empty', { corrected: true, corrections: [] })),
    ).toBe('submitted_unchecked');

    // 3. needs_revision（即使 corrected=true，只要最新 aiReview.verdict 非 correct 就必须归为 needs_revision）
    for (const verdict of ['wrong', 'partial', 'incorrect', 'needs_revision']) {
      const m = makeMistake(`nr-${verdict}`, {
        corrected: true,
        correctionCount: 1,
        corrections: [
          {
            index: 0,
            createdAt: ONE_DAY_AGO,
            answer: '明显错误答案',
            hasImage: true,
            imageMime: 'image/jpeg',
            aiReview: {
              verdict: verdict as 'wrong',
              summary: '仍有偏差',
              missingPoints: ['缺少分类讨论'],
              suggestMastered: false,
              model: 'mock',
              checkedAt: ONE_DAY_AGO,
            },
          },
        ],
      });
      expect(deriveMistakeLearningState(m)).toBe('needs_revision');
      expect(isPendingReviewMistake(m, NOW)).toBe(true);
    }

    // 4. ai_passed（最新 verdict === 'correct' 且未 mastered）
    const aiPassed = makeMistake('ap1', {
      corrected: true,
      correctionCount: 2,
      corrections: [
        {
          index: 0,
          createdAt: SIX_DAYS_AGO,
          answer: '第一次错解',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'wrong',
            summary: '不对',
            missingPoints: [],
            suggestMastered: false,
            model: 'mock',
            checkedAt: SIX_DAYS_AGO,
          },
        },
        {
          index: 1,
          createdAt: ONE_DAY_AGO,
          answer: '$x=\\pm 1$',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '正确',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: ONE_DAY_AGO,
          },
        },
      ],
    });
    expect(deriveMistakeLearningState(aiPassed)).toBe('ai_passed');
    expect(getMistakeLearningStateMeta('ai_passed').disclaimer).toBe(AI_PASS_DISCLAIMER);

    // 乱序 corrections 仍按最新 createdAt 判断（后一次答错会退回 needs_revision）
    const regressed = makeMistake('reg1', {
      corrected: true,
      correctionCount: 2,
      corrections: [
        {
          index: 1,
          createdAt: ONE_DAY_AGO,
          answer: '再次写错',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'wrong',
            summary: '符号错',
            missingPoints: [],
            suggestMastered: false,
            model: 'mock',
            checkedAt: ONE_DAY_AGO,
          },
        },
        {
          index: 0,
          createdAt: SIX_DAYS_AGO,
          answer: '旧的正确',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '正确',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: SIX_DAYS_AGO,
          },
        },
      ],
    });
    expect(getLatestCorrection(regressed.corrections)?.index).toBe(1);
    expect(deriveMistakeLearningState(regressed)).toBe('needs_revision');

    // 5. self_mastered（mastered === true 优先级最高）
    const mastered = makeMistake('m1', { mastered: true });
    expect(deriveMistakeLearningState(mastered)).toBe('self_mastered');
    expect(isPendingReviewMistake(mastered, NOW)).toBe(false);
  });

  it('requiresMasteryConfirmation 仅放行 ai_passed / self_mastered，其余三态均需二次确认', () => {
    expect(requiresMasteryConfirmation('unattempted')).toBe(true);
    expect(requiresMasteryConfirmation('submitted_unchecked')).toBe(true);
    expect(requiresMasteryConfirmation('needs_revision')).toBe(true);
    expect(requiresMasteryConfirmation('ai_passed')).toBe(false);
    expect(requiresMasteryConfirmation('self_mastered')).toBe(false);
  });

  it('buildTodayReviewQueue：2 未订正 + 2 到期未掌握 + 2 已掌握 → 精准推荐前 4 道并按优先级排序', () => {
    const unattemptedA = makeMistake('un-a', { createdAt: FOUR_DAYS_AGO });
    const unattemptedB = makeMistake('un-b', { createdAt: ONE_DAY_AGO });

    const dueUnmasteredA = makeMistake('due-a', {
      corrected: true,
      mastered: false,
      createdAt: SIX_DAYS_AGO,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: SIX_DAYS_AGO,
          answer: '已订正 6 天未练',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: '正确',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: SIX_DAYS_AGO,
          },
        },
      ],
    });
    const dueUnmasteredB = makeMistake('due-b', {
      corrected: true,
      mastered: false,
      createdAt: FOUR_DAYS_AGO,
      correctionCount: 1,
      corrections: [
        {
          index: 0,
          createdAt: FOUR_DAYS_AGO,
          answer: '已交待查 4 天',
          hasImage: false,
          imageMime: null,
          aiReview: null,
        },
      ],
    });

    const masteredA = makeMistake('mas-a', {
      mastered: true,
      corrected: true,
      createdAt: SIX_DAYS_AGO,
    });
    const masteredB = makeMistake('mas-b', {
      mastered: true,
      corrected: false,
      createdAt: SIX_DAYS_AGO,
    });

    const queue = buildTodayReviewQueue(
      [masteredA, dueUnmasteredB, unattemptedB, masteredB, dueUnmasteredA, unattemptedA],
      new Date(NOW),
    );

    expect(queue).toHaveLength(4);
    expect(queue.map((q) => q.mistake.id)).toEqual(['un-a', 'un-b', 'due-a', 'due-b']);
    expect(queue.map((q) => q.priority)).toEqual([2, 2, 3, 3]);
    expect(queue.some((q) => q.mistake.mastered)).toBe(false);
  });

  it('buildTodayReviewQueue 严格执行三档优先级：needs_revision(1) > unattempted(2) > due_review(3)', () => {
    const needsRevision = makeMistake('nr-1', {
      corrected: true,
      correctionCount: 1,
      createdAt: ONE_DAY_AGO,
      corrections: [
        {
          index: 0,
          createdAt: ONE_DAY_AGO,
          answer: '错解',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'wrong',
            summary: '有误',
            missingPoints: [],
            suggestMastered: false,
            model: 'mock',
            checkedAt: ONE_DAY_AGO,
          },
        },
      ],
    });
    const unattempted = makeMistake('un-1', { createdAt: SIX_DAYS_AGO });
    const due = makeMistake('due-1', {
      corrected: true,
      createdAt: SIX_DAYS_AGO,
      corrections: [
        {
          index: 0,
          createdAt: SIX_DAYS_AGO,
          answer: 'ok',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: 'ok',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: SIX_DAYS_AGO,
          },
        },
      ],
    });
    const freshAiPassed = makeMistake('fresh-ok', {
      corrected: true,
      createdAt: ONE_DAY_AGO,
      corrections: [
        {
          index: 0,
          createdAt: ONE_DAY_AGO,
          answer: 'ok',
          hasImage: false,
          imageMime: null,
          aiReview: {
            verdict: 'correct',
            summary: 'ok',
            missingPoints: [],
            suggestMastered: true,
            model: 'mock',
            checkedAt: ONE_DAY_AGO,
          },
        },
      ],
    });

    const list = [freshAiPassed, due, unattempted, needsRevision];
    const queue = buildTodayReviewQueue(list, NOW);
    expect(queue.map((item) => item.mistake.id)).toEqual(['nr-1', 'un-1', 'due-1']);
    expect(queue.map((item) => item.priority)).toEqual([1, 2, 3]);

    const summary = summarizeMistakeStates(list, NOW);
    expect(summary.total).toBe(4);
    expect(summary.needsRevisionCount).toBe(1);
    expect(summary.unattemptedCount).toBe(1);
    expect(summary.dueReviewCount).toBe(1);
    expect(summary.aiPassedCount).toBe(2);
    expect(summary.pendingReviewCount).toBe(queue.length);
  });

  it('parseAssignmentQueueParams 与 buildAssignmentCorrectionQueue 精准解析并按 queue 顺序匹配', () => {
    const sp = new URLSearchParams('assignmentId=asgn-42&queue=qr-3, qr-1,qr-3,,qr-missing,m-2');
    const parsed = parseAssignmentQueueParams(sp);
    expect(parsed).toEqual({
      assignmentId: 'asgn-42',
      queueIds: ['qr-3', 'qr-1', 'qr-missing', 'm-2'],
    });

    const m1 = makeMistake('1', { source: { ...makeMistake('1').source!, questionResultId: 'qr-1' } });
    const m2 = makeMistake('m-2', { source: { ...makeMistake('m-2').source!, questionResultId: 'qr-other' } });
    const m3 = makeMistake('3', { source: { ...makeMistake('3').source!, questionResultId: 'qr-3' } });

    const merged = { ...m3, historyResultIds: ['old', 'old'] };
    const ordered = buildAssignmentCorrectionQueue([m1, m2, merged], ['old', ...parsed.queueIds]);
    expect(ordered.map((m) => m.id)).toEqual(['3', '1', 'm-2']);

    expect(parseAssignmentQueueParams(new URLSearchParams(''))).toEqual({
      assignmentId: null,
      queueIds: [],
    });
  });
});
