import { expect, it } from 'vitest';
import {
  adminClassSummary,
  adminEngineSummary,
  adminOverview,
  aiCallUsage,
  aiMeta,
  batch,
  DEFAULT_BRAND_CONFIG,
  batchPatch,
  batchSummary,
  calibrateQuestionInput,
  calibrationExample,
  classifyGradingError,
  createBatch,
  createPaper,
  draftStandard,
  draftStandardPatch,
  entities,
  errorTag,
  extractHttpStatusCode,
  mistakeHistoryQuery,
  studentMistakeView,
  normalizeQuestionNo,
  paperPatch,
  paperQuestion,
  prefs,
  prefsPatch,
  progressEvent,
  promotePaperInput,
  promptPreviewInput,
  promptScope,
  promptTemplate,
  promptTemplateCloneInput,
  promptTemplateInput,
  promptTemplatePatch,
  promptTemplateView,
  questionInput,
  questionResult,
  regradeInput,
  registerStudentInput,
  sortPagesInput,
  questionRecheck,
  recheckMode,
  resolveRecheckInput,
  regradeOptions,
  resultPatch,
  rubricItem,
  sanitizeDiagnosticText,
  solveAnchorInput,
  stepChainInput,
  stepChainOutput,
  stepScoreItem,
  submission,
  submissionStatus,
  resultStatus,
  paperStatus,
  toolInputs,
  provider,
  providerPatch,
} from './index.js';
it('exposes the v3 entity, status and tool vocabulary', () => {
  expect(Object.keys(entities)).toHaveLength(19);
  expect(entities).toHaveProperty('promptTemplates');
  expect(entities).toHaveProperty('questions');
  expect(entities).toHaveProperty('paperItems');
  expect(entities).toHaveProperty('assignments');
  expect(entities).toHaveProperty('assignmentSubmissions');
  expect(entities).toHaveProperty('documentPages');
  expect(entities).toHaveProperty('spatialRegions');
  expect(submissionStatus.options).toEqual(['queued', 'grading', 'done', 'failed']);
  expect(resultStatus.options).toHaveLength(3);
  expect(paperStatus.options).toHaveLength(4);
  expect(promptScope.options).toEqual(['grade', 'extract_paper']);
  expect(Object.keys(toolInputs)).toEqual([
    'crop_and_zoom',
    'verify_math',
    'verify_step_chain',
    'run_python_math',
  ]);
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

it('validates PR #3B rubric, stepScores, errorTag, exportDetailedKey, and stepChain schemas', () => {
  const now = '2026-04-01T00:00:00.000Z';
  expect(errorTag.options).toEqual([
    'calculation',
    'concept',
    'reading',
    'case_miss',
    'strategy',
    'blank',
    'other',
  ]);
  expect(rubricItem.parse({ id: 'r-1', step: '列方程', points: 3 })).toEqual({
    id: 'r-1',
    step: '列方程',
    points: 3,
    rule: '',
  });
  expect(rubricItem.safeParse({ id: 'r-1', step: '含\u0000字', points: 3 }).success).toBe(false);
  expect(stepScoreItem.parse({ stepId: 'r-1', step: '列方程', score: 2, maxScore: 3 })).toEqual({
    stepId: 'r-1',
    step: '列方程',
    score: 2,
    maxScore: 3,
    note: '',
  });
  expect(stepScoreItem.safeParse({ step: '列方程', score: 4, maxScore: 3 }).success).toBe(false);

  expect(questionInput.parse({ no: '19', stemLatex: '解方程' }).rubric).toEqual([]);
  expect(
    paperQuestion.parse({
      id: 'pq-1',
      paperId: 'p-1',
      ownerId: 'u-1',
      orderIndex: 0,
      no: '19',
      stemLatex: '解方程',
      createdAt: now,
      updatedAt: now,
    }).rubric,
  ).toEqual([]);

  const sub = submission.parse({
    id: 's-1',
    batchId: 'b-1',
    label: '张三',
    sourceFiles: [{ key: 'k', mime: 'image/png', name: 'a.png', bytes: 10 }],
    createdAt: now,
    updatedAt: now,
  });
  expect(sub.exportDetailedKey).toBeNull();

  const qr = questionResult.parse({
    id: 'qr-1',
    submissionId: 's-1',
    orderIndex: 0,
    questionNo: '19',
    verdict: 'partial',
    score: 3,
    maxScore: 6,
    status: 'ok',
    updatedAt: now,
  });
  expect(qr).toMatchObject({
    pages: [],
    studentSteps: [],
    stepScores: [],
    stepScoresOverridden: false,
    errorTag: null,
  });

  expect(
    resultPatch.parse({
      stepScores: [{ step: '步骤1', score: 2, maxScore: 3 }],
      errorTag: 'calculation',
      pages: [1, 2],
      studentSteps: ['x=1'],
    }),
  ).toMatchObject({ errorTag: 'calculation', pages: [1, 2] });
  expect(resultPatch.safeParse({ stepScores: [{ step: '步骤1', score: 5, maxScore: 3 }] }).success).toBe(
    false,
  );

  expect(stepChainInput.safeParse({ steps: ['x=1'] }).success).toBe(false);
  expect(stepChainInput.parse({ steps: ['2x+1=5', '2x=4', 'x=2'], domain: 'real' })).toEqual({
    steps: ['2x+1=5', '2x=4', 'x=2'],
    domain: 'real',
  });
  expect(
    stepChainOutput.parse({
      all_equivalent: false,
      first_error_index: 2,
      transitions: [
        { from_index: 0, to_index: 1, equivalent: true },
        { from_index: 1, to_index: 2, equivalent: false, counterexample: { x: 2 } },
      ],
    }),
  ).toMatchObject({ all_equivalent: false, first_error_index: 2 });

  // 唯一 ID、纯空白步骤与 studentSteps 24,000 字符总预算校验
  expect(
    questionInput.safeParse({
      no: '21',
      stemLatex: '证明',
      rubric: [
        { id: 'r-1', step: '步骤一', points: 2 },
        { id: 'r-1', step: '步骤二', points: 3 },
      ],
    }).success,
  ).toBe(false);
  expect(
    resultPatch.safeParse({
      stepScores: [
        { stepId: 'r-1', step: '步骤一', score: 1, maxScore: 2 },
        { stepId: 'r-1', step: '步骤二', score: 2, maxScore: 3 },
      ],
    }).success,
  ).toBe(false);
  expect(
    resultPatch.safeParse({
      stepScores: [{ step: '   ', score: 0, maxScore: 2 }],
    }).success,
  ).toBe(false);
  expect(
    resultPatch.safeParse({
      studentSteps: Array.from({ length: 7 }, () => 'a'.repeat(3500)),
    }).success,
  ).toBe(false);
});

it('validates PR #3C Solve-Before-Grade draftStandard, calibrationExamples, promotePaperInput, and batch_draft event', () => {
  const now = '2026-04-03T00:00:00.000Z';
  expect(prefs.parse({}).defaultSolveBeforeGrade).toBe(false);
  expect(prefsPatch.parse({ defaultSolveBeforeGrade: true })).toEqual({
    defaultSolveBeforeGrade: true,
  });
  expect(createBatch.parse({ title: 'T' }).solveBeforeGrade).toBeUndefined();
  expect(createBatch.parse({ title: 'T', solveBeforeGrade: true }).solveBeforeGrade).toBe(true);
  expect(batchPatch.parse({ solveBeforeGrade: true })).toEqual({ solveBeforeGrade: true });

  const ds = draftStandard.parse({
    status: 'ready',
    sourceSubmissionId: 's-1',
    generatedAt: now,
    updatedAt: now,
    questions: [
      {
        no: '19(1)',
        kind: 'written',
        maxScore: 6,
        stemLatex: '求导',
        answerLatex: '$2x$',
        analysisLatex: '按求导法则',
        rubric: [{ id: 'r-1', step: '求导正确', points: 6, rule: '' }],
      },
    ],
  });
  expect(ds.questions).toHaveLength(1);
  expect(ds.solvingOwner).toBeNull();
  // draftStandard.error 拒绝 NUL 字符；solvingOwner 接受 inline/job
  expect(
    draftStandard.safeParse({
      status: 'failed',
      updatedAt: now,
      error: 'bad\u0000error',
    }).success,
  ).toBe(false);
  expect(
    draftStandard.parse({
      status: 'solving',
      solvingOwner: 'inline',
      solvingToken: 'tok-1',
      solvingStartedAt: now,
      updatedAt: now,
    }).solvingOwner,
  ).toBe('inline');
  // draftStandardPatch 支持 expectedUpdatedAt: null（首次建草稿断言当前库内为空）
  expect(
    draftStandardPatch.parse({
      expectedUpdatedAt: null,
      questions: [{ no: '1', maxScore: 5 }],
    }).expectedUpdatedAt,
  ).toBeNull();
  // 重复规范化题号拒绝
  expect(
    draftStandardPatch.safeParse({
      questions: [
        { no: '19(1)', maxScore: 3 },
        { no: '１９（１）', maxScore: 3 },
      ],
    }).success,
  ).toBe(false);
  expect(draftStandardPatch.safeParse({ questions: [] }).success).toBe(false);
  expect(solveAnchorInput.parse({})).toEqual({});
  expect(solveAnchorInput.parse({ submissionId: 'sub-1' })).toEqual({ submissionId: 'sub-1' });

  const parsedBatch = batch.parse({
    id: 'b-3c',
    ownerId: 'u-1',
    title: '定锚批次',
    solveBeforeGrade: true,
    draftStandard: ds,
    createdAt: now,
  });
  expect(parsedBatch.solveBeforeGrade).toBe(true);
  expect(parsedBatch.draftStandard?.status).toBe('ready');

  const ex = calibrationExample.parse({
    sourceResultId: 'qr-1',
    studentLabel: '张三',
    score: 4,
    maxScore: 6,
    verdict: 'partial',
    studentAnswerLatex: '$x=2$',
    studentSteps: ['2x=4', 'x=2'],
    stepScores: [{ stepId: 'r-1', step: '列式', score: 4, maxScore: 6, note: '' }],
    errorTag: 'case_miss',
    comment: '漏讨论',
  });
  expect(regradeOptions.parse({ requestId: 'req-1', calibrationExamples: [ex] }).calibrationExamples).toHaveLength(1);
  expect(
    regradeOptions.safeParse({ requestId: 'req-1', calibrationExamples: [ex, ex, ex, ex] }).success,
  ).toBe(false);

  expect(calibrateQuestionInput.parse({ questionNo: '19' }).includeAlreadyOverridden).toBe(false);
  expect(
    calibrateQuestionInput.safeParse({ questionNo: '19', exampleResultIds: ['r-1', 'r-1'] }).success,
  ).toBe(false);
  expect(
    calibrateQuestionInput.safeParse({ questionNo: '19', exampleResultIds: ['a', 'b', 'c', 'd'] }).success,
  ).toBe(false);

  // promotePaperInput 支持 fromDraft: true 或 submissionId，但二者不可同时省略
  expect(promotePaperInput.safeParse({ fromDraft: true }).success).toBe(true);
  expect(promotePaperInput.safeParse({ submissionId: 's-1' }).success).toBe(true);
  expect(promotePaperInput.safeParse({ title: '仅标题' }).success).toBe(false);

  expect(
    progressEvent.parse({
      type: 'batch_draft',
      batchId: 'b-3c',
      status: 'solving',
      progressText: '正在定锚',
    }),
  ).toEqual({
    type: 'batch_draft',
    batchId: 'b-3c',
    status: 'solving',
    progressText: '正在定锚',
  });
  expect(
    progressEvent.parse({
      type: 'batch_draft',
      batchId: 'b-3c',
      status: 'cleared',
      progressText: '已清空',
    }),
  ).toEqual({
    type: 'batch_draft',
    batchId: 'b-3c',
    status: 'cleared',
    progressText: '已清空',
  });
});

it('validates PR #3D adversarial recheck schemas, prefs recheckProviderId/defaultRecheckMode, batch recheckMode, and resolveRecheckInput', () => {
  const now = '2026-04-04T00:00:00.000Z';
  expect(prefs.parse({}).defaultRecheckMode).toBe('smart');
  expect(prefsPatch.parse({ recheckProviderId: 'prov-alt', defaultRecheckMode: 'smart' })).toEqual({
    recheckProviderId: 'prov-alt',
    defaultRecheckMode: 'smart',
  });
  expect(prefsPatch.parse({ recheckProviderId: null })).toEqual({ recheckProviderId: null });
  expect(recheckMode.parse('smart')).toBe('smart');
  expect(createBatch.parse({ title: 'T', recheckMode: 'smart' }).recheckMode).toBe('smart');
  expect(batchPatch.parse({ recheckMode: 'off' })).toEqual({ recheckMode: 'off' });

  const rc = questionRecheck.parse({
    status: 'pending',
    model: 'claude-sonnet-4-6',
    agreed: false,
    verdict: 'partial',
    score: 4,
    maxScore: 6,
    stepScores: [
      { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
      { stepId: 'r-2', step: '求解', score: 2, maxScore: 4, note: '漏讨论负根' },
    ],
    errorTag: 'case_miss',
    issues: ['主审漏看漏解 x=-2'],
    comment: '建议改为 4 分',
    checkedAt: now,
  });
  expect(rc.resolvedAt).toBeNull();
  // NUL 拒绝
  expect(
    questionRecheck.safeParse({
      status: 'pending',
      model: 'm',
      agreed: false,
      verdict: 'wrong',
      score: 0,
      maxScore: 6,
      issues: ['bad\u0000issue'],
      checkedAt: now,
    }).success,
  ).toBe(false);
  expect(resolveRecheckInput.parse({ choice: 'recheck', expectedUpdatedAt: now })).toEqual({
    choice: 'recheck',
    expectedUpdatedAt: now,
  });
  expect(resolveRecheckInput.safeParse({ choice: 'invalid' }).success).toBe(false);
});

it('classifies grading errors consistently and redacts credentials across all formats (Issue #3)', () => {
  // 1. Issue #3 典型 TLS 握手前断开必须明确归为「连接模型接口失败」，不与超时混淆
  const tlsDiag = classifyGradingError(
    'Client network socket disconnected before secure TLS connection was established',
    { submissionLabel: '张三-数学期中' },
  );
  expect(tlsDiag.category).toBe('network_connect');
  expect(tlsDiag.label).toBe('连接模型接口失败');
  expect(tlsDiag.statusCode).toBeUndefined();
  expect(tlsDiag.detail).toBe(
    'Client network socket disconnected before secure TLS connection was established',
  );
  expect(tlsDiag.copyText).toContain('答卷：张三-数学期中');
  expect(tlsDiag.copyText).toContain('错误分类：连接模型接口失败');
  expect(tlsDiag.copyText).toContain('Client network socket disconnected before secure TLS connection was established');

  // 2. 同类建连前错误（DNS / ECONNREFUSED）与端口 443 绝不误识别为 HTTP 状态码
  const refused = classifyGradingError('connect ECONNREFUSED 127.0.0.1:443 (port 443)');
  expect(refused.category).toBe('network_connect');
  expect(refused.statusCode).toBeUndefined();
  expect(extractHttpStatusCode('connect ECONNREFUSED ::1 port 443')).toBeUndefined();
  expect(classifyGradingError('getaddrinfo ENOTFOUND gateway.example.test').category).toBe('network_connect');
  expect(classifyGradingError('getaddrinfo EAI_AGAIN gateway.example.test').category).toBe('network_connect');

  // 3. 超时、鉴权、限流/额度、普通服务或解析异常均精确区分
  expect(classifyGradingError('The operation was aborted due to timeout').category).toBe('timeout');
  expect(classifyGradingError('connect ETIMEDOUT 1.2.3.4:443').category).toBe('timeout');
  expect(classifyGradingError('上游模型接口响应超时（HTTP 504）')).toMatchObject({
    category: 'timeout',
    statusCode: 504,
  });

  expect(classifyGradingError('鉴权失败，请检查模型 API Key 与权限（HTTP 401）')).toMatchObject({
    category: 'auth',
    statusCode: 401,
  });
  expect(classifyGradingError('HTTP 403 Forbidden: invalid_api_key')).toMatchObject({
    category: 'auth',
    statusCode: 403,
  });

  expect(classifyGradingError('上游接口触发限流（HTTP 429），请稍后重试')).toMatchObject({
    category: 'rate_limit',
    statusCode: 429,
  });
  expect(classifyGradingError('Error: insufficient_quota for billing account').category).toBe('rate_limit');

  expect(classifyGradingError('模型未通过 submit_result 提交结果，且文本中未包含合法 JSON').category).toBe(
    'upstream_or_parse',
  );
  expect(classifyGradingError('上游模型服务异常（HTTP 500）')).toMatchObject({
    category: 'upstream_or_parse',
    statusCode: 500,
  });

  // 4. 严格凭据脱敏：API Key / Bearer / Authorization / URL query / URL userinfo / JSON secret / 显式密钥
  const dirty =
    'GET https://alice:topsecret@gw.test/v1/chat?api_key=leakQuery123&model=gpt-5 failed: ' +
    'Authorization: Bearer sk-proj-abc123456789 {"api_key":"jsonSecret999","token":"tok888"} ' +
    'key=AIzaSyDummyKey1234567890 x-api-key: rawHeaderSecret';
  const clean = sanitizeDiagnosticText(dirty, 'customSecretKey99');
  expect(clean).not.toContain('topsecret');
  expect(clean).not.toContain('leakQuery123');
  expect(clean).not.toContain('sk-proj-abc123456789');
  expect(clean).not.toContain('jsonSecret999');
  expect(clean).not.toContain('tok888');
  expect(clean).not.toContain('AIzaSyDummyKey1234567890');
  expect(clean).not.toContain('rawHeaderSecret');
  // 保留非敏感查询参数与排查上下文，不出现重复的 [REDACTED] [REDACTED]
  expect(clean).toContain('&model=gpt-5');
  expect(clean).toContain('Authorization: Bearer [REDACTED]');
  expect(clean).not.toContain('[REDACTED] [REDACTED]');
  expect(clean).toContain('[REDACTED]');

  const withExplicitKey = sanitizeDiagnosticText(
    'TLS failed with key customSecretKey99 and half customSec',
    'customSecretKey99',
  );
  expect(withExplicitKey).not.toContain('customSecretKey99');
  expect(withExplicitKey).not.toContain('customSec');
});

it('validates admin overview, class summary, and engine summary schemas without leaking secrets', () => {
  const now = '2026-04-10T08:00:00.000Z';
  const overview = adminOverview.parse({
    users: { total: 5, admins: 1, teachers: 2, students: 2, active: 4, disabled: 1 },
    engines: {
      total: 3,
      shared: 2,
      private: 1,
      byKind: { 'openai-completions': 2, 'anthropic-messages': 1 },
    },
    teaching: { classes: 2, papers: 3, batches: 4, assignments: 2, submissions: 10, mistakes: 6 },
    usage: { totalTokens: 12345, estimatedCostUsd: 0.42 },
    brand: DEFAULT_BRAND_CONFIG,
  });
  expect(overview.users.total).toBe(5);
  expect(overview.engines.byKind['openai-completions']).toBe(2);
  expect(
    adminOverview.safeParse({
      ...overview,
      usage: { totalTokens: -1, estimatedCostUsd: 0 },
    }).success,
  ).toBe(false);

  const cls = adminClassSummary.parse({
    id: 'cls-1',
    name: '高一（1）班',
    code: '123456',
    ownerId: 't-1',
    ownerUsername: null,
    studentCount: 30,
    assignmentCount: 4,
    submittedCount: 100,
    returnedCount: 80,
    createdAt: now,
  });
  expect(cls.ownerUsername).toBeNull();
  expect(adminClassSummary.safeParse({ ...cls, code: 'abc' }).success).toBe(false);

  const engine = adminEngineSummary.parse({
    id: 'prov-1',
    ownerId: 'u-1',
    ownerUsername: 'admin',
    name: '主阅卷引擎',
    api: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    model: 'gpt-5',
    thinking: 'low',
    embeddingModel: null,
    shared: true,
    inputCost: 1,
    outputCost: 2,
    encryptedKey: 'cipher-should-be-stripped',
    createdAt: now,
  });
  expect(engine.hasApiKey).toBe(true);
  expect(engine.ownerUsername).toBe('admin');
  expect('encryptedKey' in engine).toBe(false);
});

it('validates registerStudentInput with optional classCode (omitted, undefined, empty string, or 6-digit code)', () => {
  expect(
    registerStudentInput.parse({
      username: 'stu_free_01',
      password: 'ValidPassword1234',
    }),
  ).toEqual({
    username: 'stu_free_01',
    password: 'ValidPassword1234',
  });

  expect(
    registerStudentInput.parse({
      username: 'stu_free_02',
      password: 'ValidPassword1234',
      classCode: undefined,
    }).classCode,
  ).toBeUndefined();

  expect(
    registerStudentInput.parse({
      username: 'stu_free_03',
      password: 'ValidPassword1234',
      classCode: '',
    }).classCode,
  ).toBeUndefined();

  expect(
    registerStudentInput.parse({
      username: 'stu_free_04',
      password: 'ValidPassword1234',
      classCode: '   ',
    }).classCode,
  ).toBeUndefined();

  expect(
    registerStudentInput.parse({
      username: 'stu_with_code',
      password: 'ValidPassword1234',
      classCode: ' 123456 ',
    }),
  ).toEqual({
    username: 'stu_with_code',
    password: 'ValidPassword1234',
    classCode: '123456',
  });

  expect(
    registerStudentInput.safeParse({
      username: 'stu_bad_short',
      password: 'ValidPassword1234',
      classCode: '123',
    }).success,
  ).toBe(false);

  expect(
    registerStudentInput.safeParse({
      username: 'stu_bad_alpha',
      password: 'ValidPassword1234',
      classCode: '12ab56',
    }).success,
  ).toBe(false);

  // aiMeta & aiCallUsage 支持可选 cachedInputTokens 字段且向后兼容省略
  expect(
    aiMeta.parse({
      callId: 'c-1',
      model: 'gpt-6.2',
      durationMs: 1200,
      inputTokens: 10000,
      cachedInputTokens: 8000,
      outputTokens: 300,
      costUsd: 0.025,
      extraCalls: [
        { callId: 'c-2', durationMs: 500, inputTokens: 5000, cachedInputTokens: 4000, outputTokens: 120 },
      ],
    }),
  ).toMatchObject({
    cachedInputTokens: 8000,
    extraCalls: [expect.objectContaining({ cachedInputTokens: 4000 })],
  });
  expect(
    aiCallUsage.parse({ callId: 'c-legacy', durationMs: 100, inputTokens: 200, outputTokens: 50 })
      .cachedInputTokens,
  ).toBeUndefined();

  // sortPagesInput aligns base64 max (4_000_000) with 3MB raw binary limit
  const b643_5M = 'A'.repeat(3_500_000);
  expect(
    sortPagesInput.safeParse({
      pages: [
        { index: 0, name: 'p1.jpg', mime: 'image/jpeg', data: b643_5M },
        { index: 1, name: 'p2.jpg', mime: 'image/jpeg', data: 'AAAA' },
      ],
    }).success,
  ).toBe(true);
  expect(
    sortPagesInput.safeParse({
      pages: [
        { index: 0, name: 'p1.jpg', mime: 'image/jpeg', data: 'A'.repeat(4_000_004) },
        { index: 1, name: 'p2.jpg', mime: 'image/jpeg', data: 'AAAA' },
      ],
    }).success,
  ).toBe(false);
});

it('accepts Go backend provider probe statuses including vision_failed and null', () => {
  const baseProvider = {
    id: 'eng-1',
    ownerId: 'u-admin',
    name: 'DeepSeek Text',
    api: 'openai-completions' as const,
    baseUrl: 'https://api.example.com/v1',
    model: 'deepseek-chat',
    thinking: 'off' as const,
    embeddingModel: null,
    shared: true,
    inputCost: 0.5,
    outputCost: 1.0,
    hasApiKey: true,
    createdAt: '2026-04-01T00:00:00.000Z',
  };

  for (const status of ['ok', 'vision_failed', 'failed', 'untested', null] as const) {
    expect(
      provider.safeParse({
        ...baseProvider,
        lastTestStatus: status,
        visionVerified: status === 'ok',
        lastTestedAt: status ? '2026-04-01T01:00:00.000Z' : null,
        visionTestedAt: status === 'ok' || status === 'vision_failed' ? '2026-04-01T01:00:00.000Z' : null,
        probeStale: false,
      }).success,
    ).toBe(true);

    expect(
      adminEngineSummary.safeParse({
        ...baseProvider,
        ownerUsername: 'admin_root',
        lastTestStatus: status,
        visionVerified: status === 'ok',
        lastTestedAt: status ? '2026-04-01T01:00:00.000Z' : null,
        visionTestedAt: status === 'ok' || status === 'vision_failed' ? '2026-04-01T01:00:00.000Z' : null,
        probeStale: false,
      }).success,
    ).toBe(true);
  }
});

it('accepts exam as an independent mistake history source', () => {
  for (const source of ['all', 'homework', 'exit_ticket', 'exam']) {
    expect(mistakeHistoryQuery.parse({ source, mastery: 'unmastered' })).toEqual({ source, mastery: 'unmastered' });
  }
  expect(mistakeHistoryQuery.safeParse({ source: 'exam', window: 'final' }).success).toBe(false);
  expect(mistakeHistoryQuery.safeParse({ source: 'quiz' }).success).toBe(false);
});

// @regression HB-REG-REAL-E2E-20261229
it('accepts daily combined source (homework + exit_ticket) in mistakeHistoryQuery', () => {
  expect(mistakeHistoryQuery.parse({ source: 'daily', window: 'quarter' })).toEqual({
    source: 'daily',
    window: 'quarter',
  });
  expect(
    mistakeHistoryQuery.parse({
      source: 'daily',
      window: 'midterm',
      from: '2026-04-01',
      to: '2026-05-11',
    }),
  ).toEqual({
    source: 'daily',
    window: 'midterm',
    from: '2026-04-01',
    to: '2026-05-11',
  });
});

// @regression HB-REG-CARBON-WAVE3-20270101
it('supports includeUndated boolean and query-string transforms in mistakeHistoryQuery and optional poolStatus on paperQuestion', () => {
  expect(mistakeHistoryQuery.parse({ includeUndated: true })).toEqual({ includeUndated: true });
  expect(mistakeHistoryQuery.parse({ includeUndated: false })).toEqual({ includeUndated: false });
  expect(mistakeHistoryQuery.parse({ includeUndated: 'true' })).toEqual({ includeUndated: true });
  expect(mistakeHistoryQuery.parse({ includeUndated: 'false' })).toEqual({ includeUndated: false });
  expect(mistakeHistoryQuery.parse({
    window: 'quarter',
    from: '2026-01-01',
    to: '2026-04-01',
    includeUndated: 'true',
  })).toEqual({
    window: 'quarter',
    from: '2026-01-01',
    to: '2026-04-01',
    includeUndated: true,
  });
  expect(mistakeHistoryQuery.safeParse({ includeUndated: 'yes' }).success).toBe(false);

  const base = {
    id: 'pq-1', paperId: 'p-1', ownerId: 'u-1', orderIndex: 0, no: '1', stemLatex: '求证',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
  expect(paperQuestion.parse(base).poolStatus).toBeUndefined();
  expect(paperQuestion.parse({ ...base, poolStatus: 'candidate' }).poolStatus).toBe('candidate');
  expect(paperQuestion.parse({ ...base, poolStatus: 'verified' }).poolStatus).toBe('verified');
});

it('distinguishes frozen assignment stems from the current mistake and requires array corrections', () => {
  const view = studentMistakeView.pick({ stemSource: true, corrections: true, attempts: true });
  expect(view.parse({ corrections: [] })).toEqual({ corrections: [] });
  for (const stemSource of ['assignment_snapshot', 'current_mistake']) {
    const item = { stemSource, corrections: [], attempts: [] };
    expect(view.parse(item)).toEqual(item);
    expect(view.safeParse({ ...item, corrections: null }).success).toBe(false);
    expect(view.safeParse({ ...item, attempts: null }).success).toBe(false);
  }
});

it('keeps explicit fallback state and released solution details on student mistakes', () => {
  const view = studentMistakeView.pick({ bodyFallback: true, answerLatex: true, rubric: true });
  const solution = { bodyFallback: false, answerLatex: 'A', rubric: [{ id: 'r', step: '计算', points: 2 }] };
  expect(view.parse(solution)).toMatchObject(solution);
  expect(view.parse({ bodyFallback: true })).toEqual({ bodyFallback: true });
  expect(view.safeParse({ bodyFallback: 'false' }).success).toBe(false);
});

it('preserves frozen mistake media and nested choices without accepting external image URLs', () => {
  const view = studentMistakeView.pick({ figureImageUrl: true, parts: true, structuredOptions: true });
  const figureImageUrl = '/api/student/assignments/exam/snapshot-figures/1';
  const structuredOptions = [{ key: 'A', contentLatex: '旧选项', figureImageUrl: `${figureImageUrl}?optionKey=A` }];
  const parts = [{ id: 'p', partNo: '1', stemLatex: '旧小问', maxScore: 0, structuredOptions, figureImageUrl }];
  const input = { figureImageUrl, structuredOptions, parts };
  expect(view.parse(input)).toMatchObject(input);
  expect(view.safeParse({ ...input, figureImageUrl: 'https://example.org/figure' }).success).toBe(false);
  expect(view.safeParse({ ...input, parts: [...parts, ...parts] }).success).toBe(false);
});
