import { expect, it } from 'vitest';
import { createAssignmentInput, questionPart, studentAssignmentQuestionSnapshot } from './index.js';

it('accepts legacy and opt-in assignment creation, rejecting non-boolean flags', () => {
  const input = { classId: 'cls', title: '练习' };
  expect(createAssignmentInput.parse(input).includePaperQuestions).toBeUndefined();
  expect(createAssignmentInput.parse({ ...input, includePaperQuestions: true }).includePaperQuestions).toBe(true);
  expect(createAssignmentInput.safeParse({ ...input, includePaperQuestions: 'true' }).success).toBe(false);
});

it('preserves optional paper part choices and figure kind for student preview', () => {
  const part = { id: 'a', partNo: '(1)', maxScore: 5, stemLatex: '选出斜边' };
  expect(questionPart.parse(part)).toMatchObject(part);
  const illustrated = { ...part, optionsJson: ['A. AB', 'B. AC'], figureKind: 'geometry', figureImageKey: 'parts/stem' };
  expect(questionPart.parse(illustrated)).toMatchObject(illustrated);
});

it('accepts student figures and rejects private data at every level', () => {
  const option = { key: 'A', label: 'A', text: 'x', figureSvg: null, figureImageUrl: null };
  const body = {
    no: '1', stemLatex: 'x=?', optionsJson: [], structuredOptions: [option],
    optionLayout: 'auto', figureKind: 'none', figureSvg: null, figureImageUrl: null,
  };
  const part = { ...body, id: 'p1', figureImageUrl: '/api/student/assignments/a/snapshot-figures/0?partId=p1' };
  const question = { ...body, index: 0, orderIndex: 2, parts: [part] };
  expect(studentAssignmentQuestionSnapshot.parse(question)).toEqual(question);
  for (const extra of [
    { figureKey: 'private' },
    { parts: [{ ...part, answerLatex: 'private' }] },
    { structuredOptions: [{ ...option, figureImageKey: 'private' }] },
  ]) {
    expect(studentAssignmentQuestionSnapshot.safeParse({ ...question, ...extra }).success).toBe(false);
  }
});
