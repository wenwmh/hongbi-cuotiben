import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { pgFromEnv, migrate } from '@hongbi/db';
import { hashPassword, LocalFsStorageAdapter, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { BullDispatcher, bullWorker, modelFor, RedisEvents, Workflow } from '@hongbi/worker';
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
    const dir = await mkdtemp(join(tmpdir(), 'tiji-v3-e2e-'));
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
    const app = await buildApi({ workflow: wf, dispatcher, box, origin: 'https://tiji.test' });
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
        url: '/api/v2/auth/login',
        headers: { origin: 'https://tiji.test' },
        payload: { username: owner, password: pass },
      });
      const headers = { origin: 'https://tiji.test', cookie: 'hongbi_session=' + login.cookies[0].value };
      const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
        app.inject({ method, url: '/api/v2' + path, payload, headers });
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
