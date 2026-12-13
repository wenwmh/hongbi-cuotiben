import { expect, it } from 'vitest';
import { BUILTIN_PROMPT_TEMPLATES } from '../../../../../packages/pi-grader/src/prompts';
import { createRuleDraft, editRuleDraft, ruleBody } from './ruleText';

const zoom = '调用 crop_and_zoom 放大核实';
const review = '标注 needs_review 供教师人工一眼确认';

it.each(BUILTIN_PROMPT_TEMPLATES)('$name 的副本改名或追加要求时保留完整原文', ({ body }) => {
  const draft = createRuleDraft(body);
  expect(draft.text).not.toMatch(
    /crop_and_zoom|needs_review|stemLatex|optionLayout|answerSource|figureKind|diagramSpec|illustration/,
  );
  expect(ruleBody(draft)).toBe(body);
  const extra = '\n先看学生作答。标记为待教师复核。';
  const text = draft.text + extra;
  expect(ruleBody(editRuleDraft(draft, text, text.length))).toBe(body + extra);
});

it('相邻同文按输入位置保留原指令，删除后手写相同文字也按原样保存', () => {
  const draft = createRuleDraft(`${zoom}放大核实${zoom}`);
  const twice = '放大核实放大核实';
  expect(ruleBody(editRuleDraft(draft, twice, 4))).toBe(zoom + zoom);
  const deleted = editRuleDraft(draft, twice, 0);
  expect(ruleBody(deleted)).toBe('放大核实' + zoom);
  const retyped = editRuleDraft(deleted, draft.text, 4);
  expect(ruleBody(retyped)).toBe(twice + zoom);
  const undone = editRuleDraft(deleted, draft.text, 4, { inputType: 'historyUndo', data: null });
  expect(ruleBody(undone)).toBe(`${zoom}放大核实${zoom}`);
});

it('旧副本插入同文、局部改写和选中替换时只解除受影响片段的映射', () => {
  const draft = createRuleDraft(`${review}\r\n${zoom}，${review}。`);
  const insert = '标记为待教师复核';
  const added = editRuleDraft(draft, insert + draft.text, insert.length);
  expect(ruleBody(added)).toBe(`${insert}${review}\r\n${zoom}，${review}。`);
  const revised = added.text.replace('放大核实', '放大后核实');
  const changed = editRuleDraft(added, revised, revised.indexOf('后') + 1);
  expect(ruleBody(changed)).toBe(`${insert}${review}\r\n放大后核实，${review}。`);
  const replacement = '请标记为待教师复核';
  const text = revised.slice(0, insert.length) + replacement + revised.slice(insert.length * 2);
  const replaced = editRuleDraft(changed, text, insert.length + replacement.length, {
    inputType: 'insertText',
    data: replacement,
  });
  expect(ruleBody(replaced)).toBe(`${insert}${replacement}\r\n放大后核实，${review}。`);
});
