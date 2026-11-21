import { expect, it } from 'vitest';
import {
  batchPatch,
  batchSummary,
  createBatch,
  createPaper,
  entities,
  normalizeQuestionNo,
  paperPatch,
  prefs,
  prefsPatch,
  promptPreviewInput,
  promptScope,
  promptTemplate,
  promptTemplateCloneInput,
  promptTemplateInput,
  promptTemplatePatch,
  promptTemplateView,
  questionResult,
  regradeInput,
  regradeOptions,
  resultPatch,
  submissionStatus,
  resultStatus,
  paperStatus,
  toolInputs,
  providerPatch,
} from './index.js';
it('exposes the v3 entity, status and tool vocabulary', () => {
  expect(Object.keys(entities)).toHaveLength(13);
  expect(entities).toHaveProperty('promptTemplates');
  expect(submissionStatus.options).toEqual(['queued', 'grading', 'done', 'failed']);
  expect(resultStatus.options).toHaveLength(3);
  expect(paperStatus.options).toHaveLength(4);
  expect(promptScope.options).toEqual(['grade', 'extract_paper']);
  expect(Object.keys(toolInputs)).toEqual(['crop_and_zoom', 'verify_math', 'run_python_math']);
  expect(normalizeQuestionNo('１９ （１）')).toBe('19(1)');
  expect(
    batchSummary.shape.counts.parse({ total: 0, running: 0, done: 0, failed: 0, needsReview: 0 }).total,
  ).toBe(0);
});
it('supports one-field overrides without evidence or millipoint restrictions', () => {
  expect(resultPatch.parse({ score: 0.0001 })).toEqual({ score: 0.0001 });
  expect(resultPatch.safeParse({ status: 'regrading' }).success).toBe(false);
  expect(resultPatch.safeParse({}).success).toBe(false);
  expect(providerPatch.parse({ embeddingModel: null })).toEqual({ embeddingModel: null });
});
it('validates PR #3A prompt templates, batch/paper extensions, prefs, and regrade inputs', () => {
  const now = '2026-04-01T00:00:00.000Z';
  const tpl = promptTemplate.parse({
    id: 'tpl-1',
    ownerId: 'u-1',
    scope: 'grade',
    name: '高三压轴严判',
    body: '严格按步扣分',
    createdAt: now,
    updatedAt: now,
  });
  expect(tpl.description).toBe('');
  expect(
    promptTemplateView.parse({ ...tpl, ownerId: null, builtin: true }),
  ).toMatchObject({ builtin: true, ownerId: null });

  expect(promptTemplateInput.parse({ scope: 'extract_paper', name: '提取模板', body: '忠实提取' })).toEqual({
    scope: 'extract_paper',
    name: '提取模板',
    description: '',
    body: '忠实提取',
  });
  expect(promptTemplatePatch.safeParse({}).success).toBe(false);
  expect(promptTemplatePatch.safeParse({ scope: 'extract_paper', name: '改' }).success).toBe(false);
  expect(promptTemplatePatch.parse({ body: '新口径' })).toEqual({ body: '新口径' });
  expect(promptTemplateCloneInput.parse({})).toEqual({});
  expect(promptTemplateCloneInput.parse({ name: '副本名' })).toEqual({ name: '副本名' });
  expect(
    promptPreviewInput.parse({
      scope: 'grade',
      templateId: 'builtin-grade-strict',
      instructions: '注意分类讨论',
    }),
  ).toMatchObject({ scope: 'grade', templateId: 'builtin-grade-strict', instructions: '注意分类讨论' });

  expect(batchPatch.safeParse({}).success).toBe(false);
  expect(batchPatch.safeParse({ unknown: true }).success).toBe(false);
  expect(batchPatch.parse({ highRes: true, promptTemplateId: null })).toEqual({
    highRes: true,
    promptTemplateId: null,
  });
  expect(regradeInput.parse({})).toEqual({});
  expect(regradeInput.parse({ instructions: '重点看第二步', promptTemplateId: 'tpl-1' })).toEqual({
    instructions: '重点看第二步',
    promptTemplateId: 'tpl-1',
  });

  expect(prefs.parse({})).toMatchObject({ locale: 'zh-CN', defaultHighRes: false });
  expect(
    prefsPatch.parse({
      defaultGradePromptId: 'builtin-grade-strict',
      defaultExtractPromptId: null,
      defaultHighRes: true,
    }),
  ).toEqual({
    defaultGradePromptId: 'builtin-grade-strict',
    defaultExtractPromptId: null,
    defaultHighRes: true,
  });

  // createBatch / createPaper 保留 undefined 以区分未传与显式传值
  const batchOmitted = createBatch.parse({ title: '期中测验' });
  expect(batchOmitted.promptTemplateId).toBeUndefined();
  expect(batchOmitted.highRes).toBeUndefined();
  const batchExplicit = createBatch.parse({
    title: '期中测验',
    promptTemplateId: null,
    highRes: false,
  });
  expect(batchExplicit.promptTemplateId).toBeNull();
  expect(batchExplicit.highRes).toBe(false);

  const paperOmitted = createPaper.parse({
    title: '数学卷',
    sourceFiles: [{ name: 'a.png', mime: 'image/png', data: 'aW1n' }],
  });
  expect(paperOmitted.promptTemplateId).toBeUndefined();

  // paperPatch 严格校验：拒绝空对象与未知字段
  expect(paperPatch.safeParse({}).success).toBe(false);
  expect(paperPatch.safeParse({ extra: 1, title: '新卷名' }).success).toBe(false);
  expect(paperPatch.parse({ title: '新卷名', subject: '数学', promptTemplateId: null })).toEqual({
    title: '新卷名',
    subject: '数学',
    promptTemplateId: null,
  });

  // regradeOptions 与 questionResult.regradeOptions（兼容省略、null 与显式对象）
  expect(regradeOptions.parse({ instructions: '严审符号', promptTemplateId: null })).toEqual({
    instructions: '严审符号',
    promptTemplateId: null,
  });
  expect(regradeOptions.safeParse({ unknown: true }).success).toBe(false);
  const qrBase = {
    id: 'qr-1',
    submissionId: 'sub-1',
    orderIndex: 0,
    questionNo: '1',
    verdict: 'ok' === 'ok' ? ('wrong' as const) : ('wrong' as const),
    score: 0,
    maxScore: 5,
    status: 'regrading' as const,
    updatedAt: now,
  };
  expect(questionResult.parse(qrBase).regradeOptions).toBeUndefined();
  expect(questionResult.parse({ ...qrBase, regradeOptions: null }).regradeOptions).toBeNull();
  expect(
    questionResult.parse({
      ...qrBase,
      regradeOptions: { instructions: '重看第二步', promptTemplateId: null },
    }).regradeOptions,
  ).toEqual({ instructions: '重看第二步', promptTemplateId: null });

  // 拒绝 NUL 字符（\u0000）避免 PostgreSQL text 列抛 500
  expect(
    promptTemplateInput.safeParse({ scope: 'grade', name: '含\u0000名', body: '正常' }).success,
  ).toBe(false);
  expect(
    promptTemplateInput.safeParse({
      scope: 'grade',
      name: '正常',
      description: '说明\u0000坏',
      body: '正常',
    }).success,
  ).toBe(false);
  expect(
    promptTemplateInput.safeParse({ scope: 'grade', name: '正常', body: '正文\u0000坏' }).success,
  ).toBe(false);
  expect(regradeInput.safeParse({ instructions: '补充\u0000口径' }).success).toBe(false);
  expect(batchPatch.safeParse({ instructions: '批次\u0000说明' }).success).toBe(false);
  expect(paperPatch.safeParse({ title: '卷\u0000名' }).success).toBe(false);
  expect(paperPatch.safeParse({ subject: '数\u0000学' }).success).toBe(false);
});
