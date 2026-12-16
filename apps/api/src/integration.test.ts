import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { pgFromEnv, migrate, PgRepositories } from '@hongbi/db';
import { hashPassword, LocalFsStorageAdapter, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { BullDispatcher, bullWorker, LocalEvents, modelFor, RedisEvents, Workflow } from '@hongbi/worker';
import { buildApi } from './index.js';

// Opt-in isolated services; never use a live provider or read a real submission.
const enabled = !!(process.env.TEST_DATABASE_URL && process.env.TEST_REDIS_URL && process.env.TEST_PY_URL);
it.skipIf(!enabled)(
  'HTTP upload → BullMQ → real rendering → PG results → annotated PDF and vectors',
  async () => {
    const redis = new URL(process.env.TEST_REDIS_URL!);
    redis.pathname = '/1';
    await migrate(process.env.TEST_DATABASE_URL!);
    const db = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
    const dir = await mkdtemp(join(tmpdir(), 'hongbi-e2e-'));
    const owner = randomUUID(),
      provider = randomUUID(),
      pass = randomUUID(),
      at = new Date().toISOString();
    const box = new SecretBox(randomBytes(32).toString('hex'));
    const mock = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/embeddings'))
        return res.end(JSON.stringify({ data: [{ embedding: Array(1536).fill(1) }] }));
      const extracting = JSON.stringify(body.messages).includes('高保真逐题');
      const output = extracting
        ? {
            questions: [
              {
                no: '1',
                stemLatex: '计算 $1+1$',
                answerLatex: '2',
                maxScore: 3,
                figureSvg: '<svg viewBox="0 0 2 2"><script>bad</script><circle r="1"/></svg>',
              },
            ],
          }
        : {
            results: [
              {
                question_no: '１',
                page: 1,
                anchor_y: 500,
                verdict: 'wrong',
                score: 0,
                max_score: 3,
                needs_review: false,
                student_answer_latex: '3',
                comment: '计算错误',
                wrong_excerpt_latex: '1+1',
              },
            ],
          };
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const base = { id: 'cmpl-e2e', object: 'chat.completion.chunk', created: 1, model: 'm' };
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_submit',
                    type: 'function',
                    function: { name: 'submit_result', arguments: JSON.stringify(output) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const port = mock.address();
    if (!port || typeof port === 'string') throw new Error('No port');
    const events = new RedisEvents(redis.href),
      dispatcher = new BullDispatcher(redis.href);
    const wf = new Workflow({
      db,
      events,
      storage: new LocalFsStorageAdapter(dir),
      py: new PyToolsClient(process.env.TEST_PY_URL!),
      resolveModel: (a, id) => modelFor(db, box, a, id),
    });
    const worker = bullWorker(redis.href, wf);
    const app = await buildApi({ workflow: wf, dispatcher, box, origin: 'https://hongbi.test' });
    try {
      await db.put('users', {
        id: owner,
        username: owner,
        passwordHash: await hashPassword(pass),
        role: 'admin',
        prefs: { providerId: provider },
        createdAt: at,
      });
      await db.put('providers', {
        id: provider,
        ownerId: owner,
        name: 'fixture',
        api: 'openai-completions',
        model: 'fixture',
        embeddingModel: 'fixture',
        baseUrl: 'http://127.0.0.1:' + port.port,
        encryptedKey: box.seal(randomUUID(), provider),
        shared: false,
        inputCost: 0,
        outputCost: 0,
        createdAt: at,
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://hongbi.test' },
        payload: { username: owner, password: pass },
      });
      const headers = { origin: 'https://hongbi.test', cookie: 'hongbi_session=' + login.cookies[0].value };
      const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
        app.inject({ method, url: '/api' + path, payload, headers });
      const file = {
        mime: 'image/png',
        name: 'synthetic.png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=',
      };
      const b = (await call('POST', '/batches', { title: 'Synthetic' })).json();
      const s = (
        await call('POST', `/batches/${b.id}/submissions`, { label: 'Fixture', files: [file] })
      ).json();
      await vi.waitFor(async () => expect((await db.get('submissions', s.id))?.status).toBe('done'), {
        timeout: 8000,
      });
      expect((await call('GET', `/submissions/${s.id}/pages/1`)).rawPayload.subarray(0, 3)).toEqual(
        Buffer.from([255, 216, 255]),
      );
      const pdf = await call('GET', `/submissions/${s.id}/export.pdf`);
      expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
      const p = (await call('POST', '/papers', { title: 'Paper', sourceFiles: [file] })).json();
      await vi.waitFor(async () => expect((await db.get('papers', p.id))?.status).toBe('done'), {
        timeout: 8000,
      });
      expect((await call('POST', `/batches/${b.id}/link-paper`, { paperId: p.id })).json().matched).toBe(1);
      const [m] = await db.list('mistakes', { ownerId: owner });
      expect(m.stemLatex).toBe('计算 $1+1$');
      expect(m.figureSvg).not.toContain('bad');
      expect((await call('POST', `/papers/${p.id}/index`)).statusCode).toBe(202);
      await vi.waitFor(
        async () =>
          expect((await db.get('paperQuestions', m.paperQuestionId!))?.embedding).toHaveLength(1536),
        { timeout: 5000 },
      );
      expect((await call('POST', `/mistakes/${m.id}/index`)).json().candidates[0].id).toBe(m.paperQuestionId);
      expect((await call('PATCH', `/results/${m.questionResultId}`, { score: 3 })).statusCode).toBe(200);
      expect(await db.get('mistakes', m.id)).toBeUndefined();
      expect((await db.get('submissions', s.id))?.exportKey).toBeNull();
    } finally {
      await app.close();
      await worker.close();
      await dispatcher.close();
      events.close();
      mock.closeAllConnections();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      await db.remove('users', owner);
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);

it.skipIf(!process.env.TEST_DATABASE_URL)(
  'PG PR #3A: 0004 migration, NUL rejection, and concurrent DELETE template vs POST/PATCH batch leaves zero dangling references',
  async () => {
    await migrate(process.env.TEST_DATABASE_URL!);
    const db = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
    const dir = await mkdtemp(join(tmpdir(), 'hongbi-pg-'));
    const owner = randomUUID(),
      pass = randomUUID(),
      at = new Date().toISOString();
    const box = new SecretBox(randomBytes(32).toString('hex'));
    const wf = new Workflow({
      db,
      events: new LocalEvents(),
      storage: new LocalFsStorageAdapter(dir),
      py: new PyToolsClient('http://unused'),
      resolveModel: (a, id) => modelFor(db, box, a, id),
    });
    const app = await buildApi({
      workflow: wf,
      dispatcher: { enqueue: async () => {} },
      box,
      origin: 'https://hongbi.test',
    });
    try {
      await db.put('users', {
        id: owner,
        username: owner,
        passwordHash: await hashPassword(pass),
        role: 'teacher',
        prefs: {},
        createdAt: at,
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://hongbi.test' },
        payload: { username: owner, password: pass },
      });
      const headers = { origin: 'https://hongbi.test', cookie: 'hongbi_session=' + login.cookies[0].value };
      const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
        app.inject({ method, url: '/api' + path, payload, headers });

      // NUL 字符在 PG 环境下必须被 Schema 拦成 400 而非 PG 500
      expect(
        (await call('POST', '/prompt-templates', { scope: 'grade', name: 'bad\u0000name', body: 'ok' }))
          .statusCode,
      ).toBe(400);

      // 多轮并发竞态：DELETE 模板 vs POST /batches & PATCH /batches/:id，绝不死锁且绝无悬空引用
      for (let round = 0; round < 5; round++) {
        const tpl = (
          await call('POST', '/prompt-templates', {
            scope: 'grade',
            name: `并发模板-${round}`,
            body: '严审步骤',
          })
        ).json();
        const existingBatch = (
          await call('POST', '/batches', { title: `已有批次-${round}`, promptTemplateId: null })
        ).json();

        const [delRes, createRes, patchRes] = await Promise.all([
          call('DELETE', `/prompt-templates/${tpl.id}`),
          call('POST', '/batches', { title: `并发新建-${round}`, promptTemplateId: tpl.id }),
          call('PATCH', `/batches/${existingBatch.id}`, { promptTemplateId: tpl.id }),
        ]);

        expect(delRes.statusCode).toBe(204);
        expect([201, 400]).toContain(createRes.statusCode);
        expect([200, 400]).toContain(patchRes.statusCode);

        // 模板已删除，任何批次的 promptTemplateId 都绝不能悬空指向 tpl.id
        expect(await db.get('promptTemplates', tpl.id)).toBeUndefined();
        const allBatches = await db.list('batches', { ownerId: owner });
        expect(allBatches.some((b) => b.promptTemplateId === tpl.id)).toBe(false);
      }

      // 回归测试（Astra & Carbon P1）：删除绑定于试卷 P 的 extract_paper 模板（锁序 papers → users）
      // 与携带 paperId: P 的默认建批 / 显式模板建批并发，绝不触发 PostgreSQL 40P01 AB-BA 死锁
      const defaultGradeTpl = (
        await call('POST', '/prompt-templates', {
          scope: 'grade',
          name: '默认批改模板-死锁回归',
          body: '严审过程',
        })
      ).json();
      expect(
        (await call('PATCH', '/me/prefs', { defaultGradePromptId: defaultGradeTpl.id })).statusCode,
      ).toBe(200);

      for (let round = 0; round < 5; round++) {
        const extractTpl = (
          await call('POST', '/prompt-templates', {
            scope: 'extract_paper',
            name: `提取模板-死锁回归-${round}`,
            body: '逐字转录',
          })
        ).json();
        expect(
          (await call('PATCH', '/me/prefs', { defaultExtractPromptId: extractTpl.id })).statusCode,
        ).toBe(200);
        const paper = await db.put('papers', {
          id: randomUUID(),
          ownerId: owner,
          title: `关联试卷-${round}`,
          subject: '数学',
          promptTemplateId: extractTpl.id,
          sourceFiles: [{ key: `originals/paper/dl-${round}/0.png`, mime: 'image/png', name: 'p.png', bytes: 8 }],
          answerFiles: [],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });

        // 同时并发：1) 删除提取模板（锁 promptTemplates → papers(P) → users）
        // 2) 省略 promptTemplateId 带 paperId: P 建批（锁 defaultGradeTpl → papers(P) → users）
        // 3) 显式传 promptTemplateId 带 paperId: P 建批（锁 defaultGradeTpl → papers(P) → INSERT batches）
        const [delExtractRes, defaultBatchRes, explicitBatchRes] = await Promise.all([
          call('DELETE', `/prompt-templates/${extractTpl.id}`),
          call('POST', '/batches', { title: `默认带卷批次-${round}`, paperId: paper.id }),
          call('POST', '/batches', {
            title: `显式带卷批次-${round}`,
            paperId: paper.id,
            promptTemplateId: defaultGradeTpl.id,
          }),
        ]);

        expect(delExtractRes.statusCode).toBe(204);
        expect(defaultBatchRes.statusCode).toBe(201);
        expect(explicitBatchRes.statusCode).toBe(201);
        expect((await db.get('papers', paper.id))?.promptTemplateId).toBeNull();
        expect((await db.get('users', owner))?.prefs.defaultExtractPromptId).toBeUndefined();
      }

      // 显式双连接同步屏障验证：连接 1 持有 papers(P) FOR UPDATE 后再锁 users(owner)，
      // 期间触发带 paperId: P 的默认建批请求，确认它阻塞在 papers(P) 而非先锁 users 制造 40P01 死锁
      const db2 = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
      try {
        const barrierExtractTpl = (
          await call('POST', '/prompt-templates', {
            scope: 'extract_paper',
            name: '屏障提取模板',
            body: '逐字转录',
          })
        ).json();
        const barrierPaper = await db.put('papers', {
          id: randomUUID(),
          ownerId: owner,
          title: '屏障试卷',
          subject: '数学',
          promptTemplateId: barrierExtractTpl.id,
          sourceFiles: [{ key: 'originals/paper/barrier/0.png', mime: 'image/png', name: 'p.png', bytes: 8 }],
          answerFiles: [],
          status: 'done',
          createdAt: at,
          updatedAt: at,
        });
        let pendingBatchPromise: ReturnType<typeof call> | undefined;
        let batchSettledBeforeUnlock = false;
        await db2.transaction(async (tx) => {
          await tx.lock('papers', barrierPaper.id);
          // 在连接 1 持有 papers(P) 期间发起默认建批：若 POST /batches 先锁 users 再锁 papers，下一句 tx.lock('users') 会立刻触发 40P01
          pendingBatchPromise = call('POST', '/batches', {
            title: '屏障并发默认建批',
            paperId: barrierPaper.id,
          });
          void pendingBatchPromise.finally(() => {
            batchSettledBeforeUnlock = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 150));
          // 确认连接 2 确实阻塞在 papers(P) 行锁上而未提前完成
          expect(batchSettledBeforeUnlock).toBe(false);
          await tx.lock('users', owner);
        });
        const barrierBatchRes = await pendingBatchPromise!;
        expect(barrierBatchRes.statusCode).toBe(201);
      } finally {
        await db2.close();
      }

      // PR #3B PG16 端到端回归：验证 0005 迁移字段读写、stepScores 汇总与手改覆盖、detailed PDF 独立缓存与 stats 聚合
      const pr3bFile = {
        mime: 'image/png' as const,
        name: 'synthetic-3b.png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=',
      };
      vi.spyOn(wf.deps.py, 'annotate').mockResolvedValue(Buffer.from('%PDF-pg-detailed'));
      const pr3bPaper = await db.put('papers', {
        id: randomUUID(),
        ownerId: owner,
        title: 'PR3B-PG16-试卷',
        subject: '数学',
        sourceFiles: [{ key: 'originals/paper/3b/0.png', mime: 'image/png', name: 'p.png', bytes: 8 }],
        answerFiles: [],
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      const pr3bQRes = await call('POST', `/papers/${pr3bPaper.id}/questions`, {
        no: '20',
        kind: 'written',
        maxScore: 6,
        stemLatex: '解方程 $2x+1=5$',
        rubric: [
          { id: 'r-1', step: '移项', points: 2, rule: '' },
          { id: 'r-2', step: '求解', points: 4, rule: '' },
        ],
      });
      expect(pr3bQRes.statusCode).toBe(201);
      expect(pr3bQRes.json().rubric).toHaveLength(2);

      const pr3bBatch = (await call('POST', '/batches', { title: 'PR3B-PG16-批次', paperId: pr3bPaper.id })).json();
      const pr3bSub = (
        await call('POST', `/batches/${pr3bBatch.id}/submissions`, { label: 'PG学生', files: [pr3bFile] })
      ).json();
      await db.put('submissions', { ...(await db.get('submissions', pr3bSub.id))!, status: 'done', pageCount: 1 });
      const pr3bQr = await db.put('questionResults', {
        id: randomUUID(),
        submissionId: pr3bSub.id,
        paperQuestionId: pr3bQRes.json().id,
        orderIndex: 0,
        questionNo: '20',
        page: 1,
        pages: [1],
        verdict: 'partial',
        score: 2,
        maxScore: 6,
        status: 'ok',
        studentSteps: ['2x+1=5', '2x=6', 'x=3'],
        stepScores: [
          { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
          { stepId: 'r-2', step: '求解', score: 0, maxScore: 4, note: '移项变号错' },
        ],
        stepScoresOverridden: false,
        errorTag: 'calculation',
        comment: '移项变号错误',
        updatedAt: at,
      });
      const detailedPdfRes = await call('GET', `/submissions/${pr3bSub.id}/export.pdf?mode=detailed`);
      expect(detailedPdfRes.statusCode).toBe(200);
      expect(detailedPdfRes.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
      expect((await db.get('submissions', pr3bSub.id))?.exportDetailedKey).toContain('detailed-');
      expect((await db.get('submissions', pr3bSub.id))?.exportKey).toBeNull();

      // 人工总分覆盖前，统计精确聚合未覆盖的 stepStats 与 errorTagCounts
      const pgStatsBeforeOverride = await call('GET', `/batches/${pr3bBatch.id}/stats`);
      expect(pgStatsBeforeOverride.statusCode).toBe(200);
      expect(pgStatsBeforeOverride.json()[0]).toMatchObject({
        questionNo: '20',
        errorTagCounts: { calculation: 1 },
        stepStats: [
          { step: '移项', avgScore: 2, maxScore: 2, lossRate: 0, count: 1 },
          { step: '求解', avgScore: 0, maxScore: 4, lossRate: 1, count: 1 },
        ],
      });

      const pgManualPatch = await call('PATCH', `/results/${pr3bQr.id}`, { score: 4 });
      expect(pgManualPatch.statusCode).toBe(200);
      expect(pgManualPatch.json().stepScoresOverridden).toBe(true);
      expect((await db.get('submissions', pr3bSub.id))?.exportDetailedKey).toBeNull();

      // 人工手改总分后，已过期被覆盖的 stepScores 不再污染班级采分点统计
      const pgStatsAfterOverride = await call('GET', `/batches/${pr3bBatch.id}/stats`);
      expect(pgStatsAfterOverride.statusCode).toBe(200);
      expect(pgStatsAfterOverride.json()[0]).toMatchObject({
        questionNo: '20',
        averageScore: 4,
        errorTagCounts: { calculation: 1 },
        stepStats: [],
      });

      const undoToken = String(pgManualPatch.headers['x-undo-token'] ?? '');
      const deleteLinkedQuestion = await call('DELETE', `/paper-questions/${pr3bQRes.json().id}`);
      expect(deleteLinkedQuestion.statusCode).toBe(409);
      expect((await db.get('questionResults', pr3bQr.id))?.paperQuestionId).toBe(pr3bQRes.json().id);
      // 直接模拟历史数据的 ON DELETE SET NULL，未更新 updatedAt 时 Undo 仍须检出关联变化。
      await db.remove('paperQuestions', pr3bQRes.json().id);
      expect((await db.get('questionResults', pr3bQr.id))?.paperQuestionId).toBeNull();
      const staleUndo = await call('POST', `/results/${pr3bQr.id}/undo`, { token: undoToken });
      expect(staleUndo.statusCode).toBe(409);

      // 结果来自另一批次，整卷删除只能靠槽位关联识别历史。
      const poolQuestion = await call('POST', '/questions', { poolStatus: 'verified', stemLatex: '同题多槽' });
      expect(poolQuestion.statusCode).toBe(201);
      const questionId = poolQuestion.json().question.id;
      const assembled = await call('POST', '/papers/assemble', {
        title: '槽位历史',
        items: Array.from({ length: 40 }, (_, i) => ({ questionId, no: String(i + 1) })),
      });
      expect(assembled.statusCode).toBe(201);
      const { paper, questions } = assembled.json();
      const usedId = questions[0].id;
      const itemOnly = await db.put('questionResults', {
        ...pr3bQr,
        id: randomUUID(),
        questionId,
        paperItemId: usedId,
        paperQuestionId: null,
        orderIndex: 1,
        questionNo: '1',
      });
      const history = vi.spyOn(PgRepositories.prototype, 'paperPositionHistory');
      try {
        expect((await call('DELETE', `/papers/${paper.id}`)).statusCode).toBe(409);
        expect(history).toHaveBeenCalledTimes(1);
        expect(history.mock.calls[0][0].items).toHaveLength(40);
        expect(history.mock.calls[0][0].mirrors).toHaveLength(40);
      } finally {
        history.mockRestore();
      }
      expect((await call('DELETE', `/paper-questions/${questions[39].id}`)).statusCode).toBe(204);
      expect((await call('DELETE', `/paper-questions/${usedId}`)).statusCode).toBe(409);
      expect(await db.get('questionResults', itemOnly.id)).toEqual(itemOnly);

      // 移除历史后，混合有槽位和仅剩旧镜像的位置也必须全部扣清。
      await db.remove('questionResults', itemOnly.id);
      await db.remove('paperItems', usedId);
      expect((await call('DELETE', `/papers/${paper.id}`)).statusCode).toBe(204);
      expect(await db.get('questions', questionId)).toMatchObject({ usageCount: 0 });

      // PR #3C PG16 端到端回归：验证 0006 迁移字段（solve_before_grade / draft_standard）读写、乐观锁、Few-Shot 校准与 fromDraft 固化
      const pr3cBatchRes = await call('POST', '/batches', {
        title: 'PR3C-PG16-定锚批次',
        solveBeforeGrade: true,
      });
      expect(pr3cBatchRes.statusCode).toBe(201);
      expect(pr3cBatchRes.json().solveBeforeGrade).toBe(true);
      const pr3cBatchId = pr3cBatchRes.json().id as string;
      const pr3cDraftEdit = await call('PATCH', `/batches/${pr3cBatchId}/draft-standard`, {
        expectedUpdatedAt: null,
        questions: [
          {
            no: '18',
            kind: 'written',
            maxScore: 8,
            stemLatex: '求函数最小值',
            answerLatex: '$-2$',
            analysisLatex: '配方求最值',
            rubric: [
              { id: 'r-1', step: '配方', points: 3, rule: '' },
              { id: 'r-2', step: '求值', points: 5, rule: '' },
            ],
          },
        ],
      });
      expect(pr3cDraftEdit.statusCode).toBe(200);
      const draftUpdatedAt = pr3cDraftEdit.json().draftStandard.updatedAt as string;
      // 首次建草稿后再次传 expectedUpdatedAt: null 或过期版本号均返回 409
      expect(
        (
          await call('PATCH', `/batches/${pr3cBatchId}/draft-standard`, {
            expectedUpdatedAt: null,
            questions: [{ no: '18', maxScore: 8 }],
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (
          await call('PATCH', `/batches/${pr3cBatchId}/draft-standard`, {
            expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
            questions: [{ no: '18', maxScore: 8 }],
          })
        ).statusCode,
      ).toBe(409);
      expect((await db.get('batches', pr3cBatchId))?.draftStandard?.updatedAt).toBe(draftUpdatedAt);

      // PR #3C PG16 真实校准（含跨边界非 BMP 数学字符 𝕏 写入 jsonb）与 fromDraft 固化
      const pr3cSub1 = (
        await call('POST', `/batches/${pr3cBatchId}/submissions`, { label: 'PG校准生1', files: [pr3bFile] })
      ).json();
      const pr3cSub2 = (
        await call('POST', `/batches/${pr3cBatchId}/submissions`, { label: 'PG校准生2', files: [pr3bFile] })
      ).json();
      await db.put('submissions', { ...(await db.get('submissions', pr3cSub1.id))!, status: 'done', pageCount: 1 });
      await db.put('submissions', { ...(await db.get('submissions', pr3cSub2.id))!, status: 'done', pageCount: 1 });
      await wf.deps.storage.put(pageKey('submission', pr3cSub1.id, 1, 'preview'), Buffer.from('jpg-prev'));
      await wf.deps.storage.put(pageKey('submission', pr3cSub1.id, 1, 'full'), Buffer.from('jpg-full'));
      const pgCalQ1 = await db.put('questionResults', {
        id: randomUUID(),
        submissionId: pr3cSub1.id,
        orderIndex: 0,
        questionNo: '18',
        page: 1,
        pages: [1],
        verdict: 'partial',
        score: 6,
        maxScore: 8,
        status: 'ok',
        studentAnswerLatex: 'X'.repeat(3999) + '𝕏',
        studentSteps: ['S'.repeat(999) + 'ℝ'],
        comment: 'C'.repeat(1999) + '𝕏',
        teacherOverridden: true,
        updatedAt: at,
      });
      const pgCalQ2 = await db.put('questionResults', {
        id: randomUUID(),
        submissionId: pr3cSub2.id,
        orderIndex: 0,
        questionNo: '18',
        page: 1,
        pages: [1],
        verdict: 'partial',
        score: 3,
        maxScore: 8,
        status: 'ok',
        studentAnswerLatex: '-2',
        studentSteps: [],
        comment: 'AI初判',
        teacherOverridden: false,
        updatedAt: at,
      });
      const pgCalRes = await call('POST', `/batches/${pr3cBatchId}/calibrate-question`, {
        questionNo: '18',
        exampleResultIds: [pgCalQ1.id],
      });
      expect(pgCalRes.statusCode).toBe(202);
      expect((await db.get('questionResults', pgCalQ2.id))?.regradeOptions?.calibrationExamples).toHaveLength(1);

      const pgPromoteDraft = await call('POST', `/batches/${pr3cBatchId}/promote-paper`, {
        fromDraft: true,
        title: 'PG16-草稿固化标准卷',
        subject: '数学',
      });
      expect(pgPromoteDraft.statusCode).toBe(201);
      expect(pgPromoteDraft.json().questionCount).toBe(1);
      expect((await db.get('batches', pr3cBatchId))?.paperId).toBe(pgPromoteDraft.json().paper.id);

      // PR #3D PG16 端到端回归：0007 迁移字段（recheck_mode / question_results.recheck）、真实 modelFor 校验、resolve-recheck 与 Undo 持久化
      expect(
        (await call('PATCH', '/me/prefs', { recheckProviderId: 'missing-provider' })).statusCode,
      ).toBe(409);
      const pr3dBatchRes = await call('POST', '/batches', {
        title: 'PR3D-PG16-挑刺批次',
        recheckMode: 'smart',
      });
      expect(pr3dBatchRes.statusCode).toBe(201);
      expect(pr3dBatchRes.json().recheckMode).toBe('smart');
      const pr3dSub = (
        await call('POST', `/batches/${pr3dBatchRes.json().id}/submissions`, {
          label: 'PG挑刺生',
          files: [pr3bFile],
        })
      ).json();
      await db.put('submissions', {
        ...(await db.get('submissions', pr3dSub.id))!,
        status: 'done',
        pageCount: 1,
        needsReviewCount: 1,
      });
      const pr3dQr = await db.put('questionResults', {
        id: randomUUID(),
        submissionId: pr3dSub.id,
        orderIndex: 0,
        questionNo: '22',
        page: 1,
        pages: [1],
        verdict: 'correct',
        score: 10,
        maxScore: 10,
        status: 'needs_review',
        studentAnswerLatex: 'x=5',
        comment: '主审 10 分',
        recheck: {
          status: 'pending',
          model: 'claude-alt',
          agreed: false,
          verdict: 'partial',
          score: 7,
          maxScore: 10,
          stepScores: [],
          errorTag: 'case_miss',
          issues: ['漏讨论边界情况'],
          comment: '复核建议 7 分',
          checkedAt: at,
        },
        updatedAt: at,
      });
      const pgResolve = await call('POST', `/results/${pr3dQr.id}/resolve-recheck`, {
        choice: 'recheck',
        expectedUpdatedAt: pr3dQr.updatedAt,
      });
      expect(pgResolve.statusCode).toBe(200);
      expect(pgResolve.json()).toMatchObject({
        score: 7,
        verdict: 'partial',
        status: 'ok',
        recheck: { status: 'adopted_recheck' },
      });
      const pgUndo = await call('POST', `/results/${pr3dQr.id}/undo`, {
        token: String(pgResolve.headers['x-undo-token'] ?? ''),
      });
      expect(pgUndo.statusCode).toBe(200);
      expect(pgUndo.json()).toMatchObject({
        score: 10,
        status: 'needs_review',
        recheck: { status: 'pending' },
      });

      // 真实 PG16 jsonb 验证：通用 modelClient 源头清洗含 NUL 的 model 名，以及复核 aiMeta.toolCalls 清洗后均可安全落盘 PG16
      const { modelClient, recheckSingleQuestion } = await import('@hongbi/pi-grader');
      const nulServer = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const base = { id: 'cmpl-nul', object: 'chat.completion.chunk', created: 1, model: 'gpt\u0000pg' };
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_sub_nul',
                      type: 'function',
                      function: {
                        name: 'submit_result',
                        arguments: JSON.stringify({
                          agreed: true,
                          verdict: 'correct',
                          score: 10,
                          max_score: 10,
                          issues: [],
                          comment: 'ok',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
          })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      });
      await new Promise<void>((resolve) => nulServer.listen(0, '127.0.0.1', () => resolve()));
      const nulAddr = nulServer.address() as { port: number };
      let clientMeta: { model?: string } | null = null;
      try {
        const askClient = modelClient({
          provider: 'p-nul',
          model: 'gpt\u0000\uD835pg',
          api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${nulAddr.port}/v1`,
          key: 'sk-test',
          admin: true,
          inputCost: 1,
          outputCost: 2,
          embeddingModel: null,
        });
        const cleanedPgRc = await recheckSingleQuestion({
          ask: async (req) =>
            askClient({
              ...req,
              onMeta: (m) => {
                clientMeta = m;
                req.onMeta?.(m);
              },
            }),
          pages: [{ page: 1, data: 'aW1n' }],
          questionNo: '22',
          expectedMaxScore: 10,
          primary: {
            questionNo: '22',
            verdict: 'correct',
            score: 10,
            maxScore: 10,
            status: 'ok',
            studentAnswerLatex: 'x=5',
            comment: 'ok',
          },
        });
        expect((clientMeta as { model?: string } | null)?.model).not.toContain('\u0000');
        await db.put('questionResults', {
          ...(await db.get('questionResults', pr3dQr.id))!,
          aiMeta: cleanedPgRc.aiMeta,
          recheck: cleanedPgRc,
        });
        const persistedPg = await db.get('questionResults', pr3dQr.id);
        expect(persistedPg?.aiMeta?.model).toBe('gpt\uFFFDpg');
        expect(persistedPg?.recheck?.model).toBe('gpt\uFFFDpg');
      } finally {
        nulServer.closeAllConnections();
        await new Promise<void>((resolve) => nulServer.close(() => resolve()));
      }
    } finally {
      await app.close();
      await db.remove('users', owner);
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);

it.skipIf(!enabled)(
  'PG16 + BullMQ PR #3C: isolated solve_anchor queue avoids concurrency-3 deadlock when 3 grade jobs arrive ahead of solve_anchor',
  async () => {
    const redis = new URL(process.env.TEST_REDIS_URL!);
    redis.pathname = '/2';
    await migrate(process.env.TEST_DATABASE_URL!);
    const db = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
    const dir = await mkdtemp(join(tmpdir(), 'hongbi-queue-'));
    const owner = randomUUID(),
      at = new Date().toISOString();
    const storage = new LocalFsStorageAdapter(dir);
    const events = new RedisEvents(redis.toString());
    const dispatcher = new BullDispatcher(redis.toString());
    let solveCalls = 0;
    let gradeCalls = 0;
    const wf = new Workflow({
      db,
      events,
      storage,
      py: new PyToolsClient(process.env.TEST_PY_URL!),
      resolveModel: async () => ({
        provider: 'mock',
        model: 'mock',
        api: 'openai-completions',
        baseUrl: 'https://test.invalid',
        key: 'unused',
        admin: false,
        inputCost: 0,
        outputCost: 0,
        embeddingModel: null,
      }),
      client: () => async (req) => {
        if (req.system.includes('独立求解原则')) {
          solveCalls += 1;
          await new Promise((r) => setTimeout(r, 150));
          return {
            questions: [
              {
                no: '1',
                kind: 'written',
                maxScore: 6,
                stemLatex: '解方程 $x+2=5$',
                answerLatex: '$x=3$',
                analysisLatex: '移项得 $x=3$',
                rubric: [
                  { id: 'r-1', step: '移项', points: 2, rule: '' },
                  { id: 'r-2', step: '结果', points: 4, rule: '' },
                ],
              },
            ],
          };
        }
        gradeCalls += 1;
        expect(req.system).toContain('解方程 $x+2=5$');
        return {
          results: [
            {
              question_no: '1',
              page: 1,
              pages: [1],
              verdict: 'correct',
              score: 6,
              max_score: 6,
              student_answer_latex: '$x=3$',
              student_steps: ['x=3'],
              step_scores: [
                { stepId: 'r-1', step: '移项', score: 2, maxScore: 2, note: '' },
                { stepId: 'r-2', step: '结果', score: 4, maxScore: 4, note: '' },
              ],
              comment: '满分',
            },
          ],
        };
      },
    });
    const worker = bullWorker(redis.toString(), wf);
    try {
      await db.put('users', {
        id: owner,
        username: `u_${owner.slice(0, 8)}`,
        passwordHash: await hashPassword('SecretPass123456'),
        role: 'teacher',
        prefs: {},
        createdAt: at,
      });
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=',
        'base64',
      );
      const token = randomUUID();
      const batchId = randomUUID();
      const subIds = [randomUUID(), randomUUID(), randomUUID()];
      for (const sid of subIds) {
        await storage.put(`originals/submission/${sid}/0.png`, pngBytes);
      }
      await db.put('batches', {
        id: batchId,
        ownerId: owner,
        title: '双队列无死锁测试',
        solveBeforeGrade: true,
        draftStandard: {
          status: 'solving',
          sourceSubmissionId: subIds[0],
          solvingToken: token,
          solvingOwner: 'job',
          solvingStartedAt: at,
          generatedAt: null,
          updatedAt: at,
          error: null,
          questions: [],
        },
        createdAt: at,
      });
      for (let i = 0; i < subIds.length; i++) {
        await db.put('submissions', {
          id: subIds[i],
          batchId,
          label: `学生${i + 1}`,
          sourceFiles: [
            {
              key: `originals/submission/${subIds[i]}/0.png`,
              mime: 'image/png',
              name: 's.png',
              bytes: pngBytes.length,
            },
          ],
          status: 'queued',
          createdAt: at,
          updatedAt: at,
        });
      }
      // 先将全部 3 份 grade_submission 入队占满主队列 concurrency: 3，断言三卷在 PG 中均已进入等待态后再于队尾入队 solve_anchor
      for (const sid of subIds) {
        await dispatcher.enqueue({ type: 'grade_submission', id: sid });
      }
      await vi.waitFor(
        async () => {
          const subs = await db.list('submissions', { batchId });
          expect(subs).toHaveLength(3);
          expect(
            subs.every((s) => s.status === 'grading' && s.progressText.includes('正在等待同批首卷')),
          ).toBe(true);
        },
        { timeout: 10000 },
      );
      await dispatcher.enqueue({
        type: 'solve_anchor',
        id: batchId,
        submissionId: subIds[0],
        token,
      });

      await vi.waitFor(
        async () => {
          const subs = await db.list('submissions', { batchId });
          expect(subs.every((s) => s.status === 'done')).toBe(true);
        },
        { timeout: 15000 },
      );
      expect(solveCalls).toBe(1);
      expect(gradeCalls).toBe(3);
      expect((await db.get('batches', batchId))?.draftStandard?.status).toBe('ready');

      // 验证内联求解抛出含 NUL 字节错误时，PG16 上 draftStandard 与 submission 均安全落库为 failed（不卡在 grading）
      const nulBatchId = randomUUID();
      const nulSubId = randomUUID();
      await storage.put(`originals/submission/${nulSubId}/0.png`, pngBytes);
      await db.put('batches', {
        id: nulBatchId,
        ownerId: owner,
        title: 'NUL错误落库测试',
        solveBeforeGrade: true,
        createdAt: at,
      });
      await db.put('submissions', {
        id: nulSubId,
        batchId: nulBatchId,
        label: 'NUL学生',
        sourceFiles: [
          {
            key: `originals/submission/${nulSubId}/0.png`,
            mime: 'image/png',
            name: 'n.png',
            bytes: pngBytes.length,
          },
        ],
        status: 'queued',
        createdAt: at,
        updatedAt: at,
      });
      const wfNul = new Workflow({
        ...wf.deps,
        client: () => async () => {
          throw new Error('模型异常\u0000含非法空字节');
        },
      });
      await expect(wfNul.run({ type: 'grade_submission', id: nulSubId })).rejects.toThrow('模型异常含非法空字节');
      const failedNulBatch = await db.get('batches', nulBatchId);
      const failedNulSub = await db.get('submissions', nulSubId);
      expect(failedNulBatch?.draftStandard?.status).toBe('failed');
      expect(failedNulBatch?.draftStandard?.error).toBe('模型异常含非法空字节');
      expect(failedNulSub?.status).toBe('failed');
      expect(failedNulSub?.error).toBe('模型异常含非法空字节');
    } finally {
      await worker.close();
      await dispatcher.close();
      events.close();
      await db.remove('users', owner);
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);

it.skipIf(!process.env.TEST_DATABASE_URL)('PG16 serializes concurrent request IDs across API instances', async () => {
  const url = process.env.TEST_DATABASE_URL!;
  await migrate(url);
  const db = pgFromEnv({ DATABASE_URL: url });
  const ownerId = `idempotency-${randomUUID()}`,
    at = new Date().toISOString();
  const storage = new Map<string, Buffer>();
  const wf = new Workflow({
    db,
    py: new PyToolsClient('http://unused'),
    events: new LocalEvents(),
    storage: {
      get: async (k) => storage.get(k)!,
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    resolveModel: async () => undefined,
  });
  const opts = {
    workflow: wf,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('aa'.repeat(32)),
    origin: 'https://hongbi.test',
  };
  const app1 = await buildApi(opts),
    app2 = await buildApi(opts);
  const pass = randomUUID();
  try {
    await db.put('users', {
      id: ownerId,
      username: ownerId,
      role: 'teacher',
      prefs: {},
      passwordHash: await hashPassword(pass),
      createdAt: at,
    });
    const login = await app1.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: opts.origin },
      payload: { username: ownerId, password: pass },
    });
    const headers = { origin: opts.origin, cookie: 'hongbi_session=' + login.cookies[0].value };
    const create = (app: typeof app1, path: string, payload: object) =>
      app.inject({ method: 'POST', url: '/api' + path, headers, payload });
    const batchBody = { title: '并发建批', requestId: randomUUID() };
    const batches = await Promise.all([create(app1, '/batches', batchBody), create(app2, '/batches', batchBody)]);
    expect(batches.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    const batchId = batches[0].json().id;
    expect(batches[1].json().id).toBe(batchId);
    const input = {
      requestId: randomUUID(),
      label: '并发上传',
      files: [{ name: 'test.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-test').toString('base64') }],
    };
    const responses = await Promise.all([
      create(app1, `/batches/${batchId}/submissions`, input),
      create(app2, `/batches/${batchId}/submissions`, input),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(responses[0].json().id).toBe(responses[1].json().id);
    expect(await db.list('submissions', { batchId })).toHaveLength(1);
    expect(storage.size).toBe(1);
  } finally {
    await app1.close();
    await app2.close();
    await db.remove('users', ownerId);
    await db.close();
  }
});
