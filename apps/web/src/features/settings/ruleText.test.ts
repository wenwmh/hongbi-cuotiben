import { expect, it } from 'vitest';
import { createRuleDraft, editRuleDraft, ruleBody } from './ruleText';

const BUILTIN_PROMPT_TEMPLATES = [
  {
    name: '中高考严格过程版',
    body: [
      '请严格按照中高考正式阅卷口径批改每一道题，既看最终结论，更严审关键推导过程：',
      '4. 存疑绝不臆测且禁止对涂改作有罪推定：须先调用 crop_and_zoom 放大核实，仍略有残留时优先保留合理得分并标注 needs_review 供教师人工一眼确认，严禁一刀切扣光或直接判 0 分。',
    ].join('\n'),
  },
  {
    name: '常规作业版',
    body: '请按日常作业与随堂练习口径批改，聚焦核心思路与关键错因。',
  },
  {
    name: '高保真试卷提取版',
    body: [
      '1. 含 (1)(2)(3) 小问的大题应原生输出为单一复合母题（stemLatex 仅填公共条件，各小问依次放入 parts 数组）。',
      '3. 若附带参考答案或解析页，精准匹配并标 answerSource 为 official；若原卷未提供参考答案，填入 answerLatex、analysisLatex 与解答题 rubric，并标 answerSource 为 ai_generated。',
      '4. 按图形类别分流程序化矢量绘图与高清原图保底：准确标注 figureKind（none / geometry / function_plot / chart / circuit / illustration），优先输出精确声明式 diagramSpec 交由矢量引擎编译为干净无手写污染的 SVG+TikZ，同时标出紧贴原图区域的 figure_bbox 与 figure_page 作为高清原图保底；实物/艺术插图（illustration）直接保留高清原图裁切。',
    ].join('\n'),
  },
];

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
