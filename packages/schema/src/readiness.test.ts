import { describe, expect, it } from 'vitest';
import {
  autoClaimStudentsInput,
  autoClaimStudentsResult,
  draftStandard,
  mergeStudentInput,
  mergeStudentResult,
  questionReadiness,
  resolveConsensusGroupInput,
  submission,
  submissionPatch,
} from './index.js';

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
describe('shift-left readiness and entity-lifecycle schemas', () => {
  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('supports detectedStudentName and inline createStudentName', () => {
    const parsedSub = submission.parse({
      id: 'sub-1',
      batchId: 'batch-1',
      studentId: null,
      label: 'S01',
      detectedStudentName: '丁晨曦',
      sourceFiles: [{ key: 'k', mime: 'image/jpeg', name: 'S01.jpg', bytes: 12 }],
      status: 'done',
      totalScore: 10,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: '2027-01-02T00:00:00Z',
      updatedAt: '2027-01-02T00:00:00Z',
    });
    expect(parsedSub.detectedStudentName).toBe('丁晨曦');
    expect(submissionPatch.parse({ createStudentName: '丁晨曦' })).toEqual({ createStudentName: '丁晨曦' });
    expect(() => submissionPatch.parse({})).toThrow();
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('supports draftStandard needs_confirmation, anchorBlockers, slotId, and teacherConfirmed', () => {
    const parsed = draftStandard.parse({
      status: 'needs_confirmation',
      updatedAt: '2027-01-02T00:00:00Z',
      anchorBlockers: [{ questionNo: '12', slotId: 'slot-12', code: 'conflict', reason: '答案存在分歧' }],
      questions: [
        {
          no: '12',
          slotId: 'slot-12',
          kind: 'written',
          maxScore: 8,
          stemLatex: '求证...',
          answerLatex: 'x=1',
          analysisLatex: '',
          answerSource: 'ai_generated',
          teacherConfirmed: false,
          rubric: [],
        },
      ],
    });
    expect(parsed.status).toBe('needs_confirmation');
    expect(parsed.anchorBlockers).toHaveLength(1);
    expect(parsed.questions[0].slotId).toBe('slot-12');
    expect(parsed.questions[0].teacherConfirmed).toBe(false);
  });

  // @invariant HB-INV-SHIFTLEFT-CONTRACTS
  it('validates readiness descriptor and Wave 2 action contracts', () => {
    const parsedReadiness = questionReadiness.parse({
      canVerify: false,
      canConfirmAnswer: false,
      canAssemble: false,
      blockers: [{ code: 'figure_unready', message: '数理配图缺少合规矢量图' }],
    });
    expect(parsedReadiness.canAssemble).toBe(false);
    expect(parsedReadiness.blockers?.[0]?.code).toBe('figure_unready');
    expect(autoClaimStudentsInput.parse({ createMissing: true })).toEqual({ createMissing: true });
    expect(autoClaimStudentsResult.parse({ matched: 2, created: 3, skipped: 1 }).created).toBe(3);
    expect(mergeStudentInput.parse({ targetStudentId: 'u-real' })).toEqual({ targetStudentId: 'u-real' });
    expect(mergeStudentResult.parse({ mergedSubmissions: 4, mergedMistakes: 7 }).mergedMistakes).toBe(7);
    expect(resolveConsensusGroupInput.parse({ resultIds: ['r1', 'r2'], verdict: 'correct', score: 3 }).resultIds).toHaveLength(2);
  });
});
