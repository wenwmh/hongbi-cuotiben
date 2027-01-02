import { describe, expect, it } from 'vitest';
import {
  calibrateQuestionInput,
  canonicalQuestionSlotNo,
  submission,
  submissionPatch,
} from './index.js';

describe('Wave-2 audit schema & canonicalQuestionSlotNo parity', () => {
  // @regression HB-REG-CARBON-WAVE2-20270101
  it('accepts versioned dismissAnomalies in submissionPatch and gradingAnomaliesVersion on submission', () => {
    expect(submissionPatch.parse({ dismissAnomalies: true, expectedAnomaliesVersion: 'ver-1' })).toEqual({
      dismissAnomalies: true,
      expectedAnomaliesVersion: 'ver-1',
    });
    expect(submissionPatch.parse({ studentId: 'stu-1' })).toEqual({ studentId: 'stu-1' });
    expect(submissionPatch.parse({ label: '张三' })).toEqual({ label: '张三' });
    expect(() => submissionPatch.parse({})).toThrow();
    expect(() => submissionPatch.parse({ dismissAnomalies: true })).toThrow();
    expect(() => submissionPatch.parse({ dismissAnomalies: true, expectedAnomaliesVersion: '   ' })).toThrow();
    expect(() => submissionPatch.parse({ label: '张三', expectedAnomaliesVersion: 'ver-1' })).toThrow();

    const parsedSub = submission.parse({
      id: 'sub-1',
      batchId: 'batch-1',
      label: '张三',
      sourceFiles: [{ key: 'uploads/p1.jpg', name: 'p1.jpg', mime: 'image/jpeg', bytes: 128 }],
      pageCount: 1,
      status: 'done',
      progressText: '',
      error: null,
      totalScore: 5,
      maxScore: 5,
      needsReviewCount: 1,
      gradingAnomalies: [
        { kind: 'unknown_question_no', questionNo: '99', detail: '越界题号 99' },
      ],
      gradingAnomaliesVersion: 'ver-1',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(parsedSub.gradingAnomalies).toHaveLength(1);
    expect(parsedSub.gradingAnomalies?.[0]?.questionNo).toBe('99');
    expect(parsedSub.gradingAnomaliesVersion).toBe('ver-1');
  });

  // @regression HB-REG-CARBON-WAVE2-20270101
  it('accepts optional paperQuestionId in calibrateQuestionInput for multi-module disambiguation', () => {
    const parsed = calibrateQuestionInput.parse({
      questionNo: '1.',
      paperQuestionId: 'slot-mod-2',
      instructions: '按步骤给分',
    });
    expect(parsed.paperQuestionId).toBe('slot-mod-2');
  });

  // @regression HB-REG-CARBON-WAVE2-20270101
  it('aligns canonicalQuestionSlotNo byte-for-byte with Go qno.CanonicalSlotNo', () => {
    const equalPairs: Array<[string, string, string]> = [
      ['1A', '1a', '1a'],
      ['第18题.', '18.', '18'],
      ['1、2', '1.2', '1.2'],
      ['1(2)①', '第1（2）（①）题.', '1(2)(1)'],
      [' 2 - 3 ', '2-3.', '2-3'],
    ];
    for (const [lhs, rhs, expected] of equalPairs) {
      expect(canonicalQuestionSlotNo(lhs)).toBe(expected);
      expect(canonicalQuestionSlotNo(rhs)).toBe(expected);
    }
    expect(canonicalQuestionSlotNo('1、2')).not.toBe(canonicalQuestionSlotNo('12'));
  });
});
