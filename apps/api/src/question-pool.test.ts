import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

function makePng(width: number, height: number, fillByte = 180): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height, fillByte);
  for (let y = 0; y < height; y++) raw[y * rowLen] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_A = makePng(64, 48, 120);
const PNG_B = makePng(64, 48, 220);

const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];

afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
});

async function setupEnv() {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const py = new PyToolsClient('http://unused');

  const workflow = new Workflow({
    db,
    py,
    storage: {
      get: async (k) => {
        const v = storage.get(k);
        if (!v) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        return v;
      },
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    events: new LocalEvents(),
    resolveModel: async () => undefined,
  });

  const pwHash = await hashPassword('Password123456!');
  const teacher1 = await db.put('users', {
    id: randomUUID(),
    username: 'pool_teacher1',
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const teacher2 = await db.put('users', {
    id: randomUUID(),
    username: 'pool_teacher2',
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const admin = await db.put('users', {
    id: randomUUID(),
    username: 'pool_admin',
    role: 'admin',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student1 = await db.put('users', {
    id: randomUUID(),
    username: 'pool_student1',
    role: 'student',
    prefs: { locale: 'zh-CN' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student2 = await db.put('users', {
    id: randomUUID(),
    username: 'pool_student2',
    role: 'student',
    prefs: { locale: 'zh-CN' },
    passwordHash: pwHash,
    createdAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'),
    secureCookie: false,
    origin: ORIGIN,
    disableCatalogBackgroundSync: true,
  });
  appsToClose.push(app);

  async function loginAs(username: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { username, password: 'Password123456!' },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === 'hongbi_session');
    expect(cookie?.value).toBeTruthy();
    return `hongbi_session=${cookie!.value}`;
  }

  function reqAs(cookie: string) {
    return (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
      app.inject({
        method,
        url: '/api' + url,
        headers: {
          cookie,
          ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        },
        ...(payload !== undefined ? { payload } : {}),
      });
  }

  const t1Cookie = await loginAs(teacher1.username);
  const t2Cookie = await loginAs(teacher2.username);
  const adminCookie = await loginAs(admin.username);
  const s1Cookie = await loginAs(student1.username);
  const s2Cookie = await loginAs(student2.username);

  return {
    db,
    workflow,
    storage,
    app,
    at,
    teacher1,
    teacher2,
    admin,
    student1,
    student2,
    t1: reqAs(t1Cookie),
    t2: reqAs(t2Cookie),
    adm: reqAs(adminCookie),
    s1: reqAs(s1Cookie),
    s2: reqAs(s2Cookie),
    t1Cookie,
    s1Cookie,
    s2Cookie,
  };
}

async function setupRepeatedQuestion() {
  const env = await setupEnv();
  const question = (
    await env.t1('POST', '/questions', { poolStatus: 'verified', stemLatex: '同题复用' })
  ).json().question;
  const assembled = await env.t1('POST', '/papers/assemble', {
    title: '同题复用试卷',
    items: ['1', '2'].map((no) => ({ questionId: question.id, no })),
  });
  expect(assembled.statusCode).toBe(201);
  const {
    paper,
    questions: [first, second],
  } = assembled.json();
  return { ...env, question, paper, first, second };
}

describe('Item #67 PR1: Question Pool & Zero-Copy Assembly API', () => {
  it.each(['paperItemId', 'paperQuestionId'] as const)(
    'protects results linked only by %s while allowing removal of another slot of the same question',
    async (link) => {
      const { db, t1, at, teacher1, question, paper, first, second } = await setupRepeatedQuestion();
      // An unbound batch forces whole-paper deletion to check the actual result link.
      const batch = await db.put('batches', {
        id: randomUUID(),
        ownerId: teacher1.id,
        title: '历史批次',
        createdAt: at,
      });
      const sub = await db.put('submissions', {
        id: randomUUID(),
        batchId: batch.id,
        label: '历史答卷',
        sourceFiles: [{ key: 'a.png', mime: 'image/png', name: 'a.png', bytes: 10 }],
        status: 'done',
        createdAt: at,
        updatedAt: at,
      });
      if (link === 'paperQuestionId') await db.remove('paperItems', first.id);
      const result = await db.put('questionResults', {
        id: randomUUID(),
        submissionId: sub.id,
        questionId: question.id,
        [link]: first.id,
        orderIndex: 0,
        questionNo: '1',
        verdict: 'wrong',
        score: 0,
        maxScore: 5,
        status: 'ok',
        updatedAt: at,
      });
      expect((await t1('DELETE', `/paper-questions/${second.id}`)).statusCode).toBe(204);
      expect((await t1('DELETE', `/paper-questions/${first.id}`)).statusCode).toBe(409);
      expect((await t1('DELETE', `/papers/${paper.id}`)).statusCode).toBe(409);
      expect(await db.get('questionResults', result.id)).toEqual(result);
      expect(await db.get('paperQuestions', first.id)).toBeDefined();
      expect(await db.get('questions', question.id)).toMatchObject({ usageCount: 1 });
    },
  );

  it('keeps the grading standard for submitted work after the assignment closes', async () => {
    const { db, t1, at, teacher1, student1, paper, first } = await setupRepeatedQuestion();
    const cls = await db.put('classes', {
      id: randomUUID(),
      ownerId: teacher1.id,
      name: '班级',
      code: '123456',
      createdAt: at,
    });
    const batch = await db.put('batches', {
      id: randomUUID(),
      ownerId: teacher1.id,
      title: '待批',
      classId: cls.id,
      paperId: paper.id,
      createdAt: at,
    });
    const assignment = await db.put('assignments', {
      id: randomUUID(),
      ownerId: teacher1.id,
      classId: cls.id,
      batchId: batch.id,
      title: '已关闭作业',
      status: 'closed',
      createdAt: at,
      updatedAt: at,
    });
    const submitted = await db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: assignment.id,
      studentId: student1.id,
      files: [{ key: 'a.png', mime: 'image/png', name: 'a.png', bytes: 10 }],
      state: 'submitted',
      submittedAt: at,
      updatedAt: at,
    });
    const original = await db.list('paperQuestions', { paperId: paper.id });
    expect((await t1('DELETE', `/paper-questions/${first.id}`)).statusCode).toBe(409);
    expect((await t1('DELETE', `/papers/${paper.id}`)).statusCode).toBe(409);
    expect(await db.get('assignmentSubmissions', submitted.id)).toEqual(submitted);
    const grade = await t1('POST', `/assignments/${assignment.id}/grade`, {});
    expect(grade.json().queuedIds).toEqual([student1.id]);
    expect(await db.list('paperQuestions', { paperId: paper.id })).toEqual(original);
    expect(await db.get('batches', batch.id)).toMatchObject({ paperId: paper.id });
  });

  it('counts each remaining position once across current slots and legacy mirrors', async () => {
    const { db, t1, paper, first, question } = await setupRepeatedQuestion();
    const other = (
      await t1('POST', '/papers/assemble', {
        title: '保留卷',
        items: [{ questionId: question.id, no: '1' }],
      })
    ).json();
    await db.remove('paperItems', first.id);
    expect((await t1('DELETE', `/papers/${paper.id}`)).statusCode).toBe(204);
    expect(await db.get('questions', question.id)).toMatchObject({ usageCount: 1 });
    await db.remove('paperItems', other.questions[0].id);
    expect((await t1('DELETE', `/questions/${question.id}`)).statusCode).toBe(409);
    expect((await t1('DELETE', `/papers/${other.paper.id}`)).statusCode).toBe(204);
    expect(await db.get('questions', question.id)).toMatchObject({ usageCount: 0 });
  });

  it('checks deletion versions and keeps omitted-version callers compatible', async () => {
    const env = await setupEnv();
    const question = (
      await env.t1('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '删除版本题',
      })
    ).json().question;
    const originalQuestionVersion = question.updatedAt;
    expect((await env.t1('PATCH', `/questions/${question.id}`, { stemLatex: '改写后的题' })).statusCode).toBe(200);
    const staleQuestionDelete = await env.t1(
      'DELETE',
      `/questions/${question.id}?expectedUpdatedAt=${encodeURIComponent(originalQuestionVersion)}`,
    );
    expect(staleQuestionDelete.statusCode).toBe(412);
    expect(await env.db.get('questions', question.id)).toBeTruthy();
    expect((await env.t1('DELETE', `/questions/${question.id}`)).statusCode).toBe(204);

    const linked = (
      await env.t1('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '卷内删除版本题',
      })
    ).json().question;
    const assembled = (
      await env.t1('POST', '/papers/assemble', {
        title: '删除版本试卷',
        items: [{ questionId: linked.id, no: '1' }],
      })
    ).json();
    const paper = assembled.paper;
    const originalPaperVersion = paper.updatedAt;
    expect((await env.t1('PATCH', `/papers/${paper.id}`, { title: '确认后改名' })).statusCode).toBe(200);
    const stalePaperDelete = await env.t1(
      'DELETE',
      `/papers/${paper.id}?expectedUpdatedAt=${encodeURIComponent(originalPaperVersion)}`,
    );
    expect(stalePaperDelete.statusCode).toBe(412);
    expect(await env.db.get('papers', paper.id)).toBeTruthy();
    expect((await env.t1('DELETE', `/papers/${paper.id}`)).statusCode).toBe(204);

    const single = (
      await env.t1('POST', '/papers/assemble', {
        title: '卷内题版本',
        items: [{ questionId: linked.id, no: '1' }],
      })
    ).json();
    const slot = single.questions[0];
    expect((await env.t1('PATCH', `/paper-questions/${slot.id}`, { stemLatex: '卷内新题干' })).statusCode).toBe(200);
    const staleSlotDelete = await env.t1(
      'DELETE',
      `/paper-questions/${slot.id}?expectedUpdatedAt=${encodeURIComponent(slot.updatedAt)}`,
    );
    expect(staleSlotDelete.statusCode).toBe(412);
    expect(await env.db.get('paperQuestions', slot.id)).toBeTruthy();
    expect((await env.t1('DELETE', `/paper-questions/${slot.id}`)).statusCode).toBe(204);
  });

  it('paginates tied keyword hits past 500 and deduplicates the hybrid prefix across page sizes', async () => {
    const { db, workflow, t1, teacher1, at } = await setupEnv();
    const text = 'pagetoken';
    const ids = Array.from({ length: 507 }, (_, i) => `page-${String(i + 1).padStart(3, '0')}`);
    const vector = await workflow.embedWithSpace(teacher1.id, text);
    for (const id of [...ids, 'semantic-only']) {
      const content = id === 'semantic-only' ? 'other' : text;
      await db.put('questions', {
        id, ownerId: teacher1.id, stemLatex: content, normalizedText: content, createdAt: at, updatedAt: at,
        ...(['page-001', 'page-501', 'semantic-only'].includes(id)
          ? { embedding: vector.embedding, embeddingSpace: vector.space }
          : {}),
      });
    }
    async function browse(mode: string, size: number, total: number) {
      const seen: string[] = [];
      for (let offset = 0; offset < total + size; offset += size) {
        const page = await t1('GET', `/questions?q=${text}&mode=${mode}&limit=${size}&offset=${offset}`);
        expect(page.statusCode).toBe(200);
        expect(page.json().total).toBe(total);
        expect(page.json().items).toHaveLength(Math.max(0, Math.min(size, total - offset)));
        for (const item of page.json().items) {
          expect(item.matchMeta.score).toBeGreaterThan(0);
          expect(item).not.toHaveProperty('embedding');
          seen.push(item.id);
        }
      }
      return seen;
    }
    expect(await browse('keyword', 50, ids.length)).toEqual(ids);
    const hybrid = await browse('hybrid', 50, ids.length + 1);
    expect([...hybrid].sort()).toEqual([...ids, 'semantic-only']);
    expect(hybrid.indexOf('page-501')).toBeLessThan(200);
    expect(await browse('hybrid', 119, hybrid.length)).toEqual(hybrid);

    await db.put('users', { ...teacher1, prefs: { ...teacher1.prefs, embeddingMode: 'off' } });
    const embed = vi.spyOn(workflow, 'embedWithTarget');
    const rerank = vi.spyOn(workflow, 'rerank');
    expect(await browse('hybrid', 100, ids.length)).toEqual(ids);
    expect(await browse('rerank', 100, ids.length)).toEqual(ids);
    expect(embed).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
  });

  it('uses one bounded rerank per page even when keyword hits need supplementing', async () => {
    const { db, workflow, t1, teacher1, at } = await setupEnv();
    for (let i = 0; i < 30; i++) {
      await db.put('questions', {
        id: `rank-${i}`, ownerId: teacher1.id, stemLatex: 'other', createdAt: at, updatedAt: at,
      });
    }
    const target = vi.spyOn(workflow, 'resolveEmbeddingTarget');
    const rerank = vi.spyOn(workflow, 'rerank').mockImplementation(async (_, __, rows) => rows.map((r) => r.id));
    const page = await t1('GET', '/questions?q=unmatched&mode=rerank&limit=5&offset=20');
    expect(page.json()).toMatchObject({ total: 25, searchWindow: { mode: 'rerank', candidateLimit: 25 } });
    expect(page.json().items).toHaveLength(5);
    expect(target).toHaveBeenCalledTimes(1);
    expect(rerank).toHaveBeenCalledTimes(1);
    expect(rerank.mock.calls[0][2]).toHaveLength(25);
  });

  it('supports standalone pool CRUD, tenant isolation, hybrid search, verify, and figure ETag caching', async () => {
    const env = await setupEnv();

    // 1. Create composite question without any paper (auto-aligns defaultMaxScore from parts)
    const createRes = await env.t1('POST', '/questions', {
      subject: '数学',
      kind: 'written',
      stemLatex: '已知二次函数 $y = x^2 - 4x + 3$',
      parts: [
        { id: 'p-1', partNo: '(1)', maxScore: 4, stemLatex: '求抛物线顶点坐标', answerLatex: '$(2,-1)$' },
        { id: 'p-2', partNo: '(2)', maxScore: 6, stemLatex: '求与 $x$ 轴的交点', answerLatex: '$(1,0),(3,0)$' },
      ],
      knowledgePoints: ['二次函数', '顶点坐标'],
      inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json();
    expect(createdBody.reused).toBe(false);
    expect(createdBody.question.defaultMaxScore).toBe(10);
    expect(createdBody.question.parts).toHaveLength(2);
    expect(createdBody.question.figureImageKey).toMatch(/^questions\/.+\/figures\/.+\.png$/);
    expect(createdBody.question.hasEmbedding).toBe(true);
    expect(createdBody.question.embedding).toBeUndefined();
    const q1Id = createdBody.question.id as string;

    // Explicit mismatched defaultMaxScore with parts is rejected with 400
    const mismatchRes = await env.t1('POST', '/questions', {
      stemLatex: '已知函数 $f(x)=x^2$',
      defaultMaxScore: 8,
      parts: [
        { id: 'p-1', partNo: '(1)', maxScore: 4, stemLatex: '第一问' },
        { id: 'p-2', partNo: '(2)', maxScore: 6, stemLatex: '第二问' },
      ],
    });
    expect(mismatchRes.statusCode).toBe(400);

    // 2. Create candidate and incomplete questions
    const candRes = await env.t1('POST', '/questions', {
      poolStatus: 'candidate',
      subject: '物理',
      kind: 'written',
      stemLatex: '质量为 $2\\text{kg}$ 的物体在光滑水平面上受力加速',
    });
    expect(candRes.statusCode).toBe(201);
    const candId = candRes.json().question.id as string;

    const incRes = await env.t1('POST', '/questions', {
      poolStatus: 'incomplete',
      subject: '数学',
      stemLatex: '待关联原题',
    });
    expect(incRes.statusCode).toBe(201);
    const incId = incRes.json().question.id as string;

    // 3. List excludes incomplete by default, isolates across teachers, supports admin ownerId filter
    const listDefault = await env.t1('GET', '/questions');
    expect(listDefault.statusCode).toBe(200);
    expect(listDefault.json().total).toBe(2);
    expect(listDefault.json().items.map((x: { id: string }) => x.id).sort()).toEqual([candId, q1Id].sort());

    const listIncomplete = await env.t1('GET', '/questions?poolStatus=incomplete');
    expect(listIncomplete.json().items.map((x: { id: string }) => x.id)).toEqual([incId]);

    const listT2 = await env.t2('GET', '/questions');
    expect(listT2.json().total).toBe(0);
    expect((await env.t2('GET', `/questions/${q1Id}`)).statusCode).toBe(403);

    const listAdmForT1 = await env.adm('GET', `/questions?ownerId=${env.teacher1.id}`);
    expect(listAdmForT1.statusCode).toBe(200);
    expect(listAdmForT1.json().total).toBe(2);

    // 4. Hybrid search on /api/questions?q=...
    const searchRes = await env.t1('GET', '/questions?q=' + encodeURIComponent('抛物线 顶点坐标'));
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().items[0].id).toBe(q1Id);
    expect(searchRes.json().items[0].matchMeta.score).toBeGreaterThan(0);

    // 5. Verify candidate -> verified; incomplete cannot be verified directly
    expect((await env.t1('POST', `/questions/${incId}/verify`)).statusCode).toBe(409);
    const verifyRes = await env.t1('POST', `/questions/${candId}/verify`);
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().poolStatus).toBe('verified');

    // 6. Figure read with ETag & 304 support
    const figRes1 = await env.t1('GET', `/questions/${q1Id}/figure`);
    expect(figRes1.statusCode).toBe(200);
    expect(figRes1.headers['content-type']).toBe('image/png');
    expect(figRes1.headers['cache-control']).toBe('private, max-age=300');
    const etag = figRes1.headers['etag'] as string;
    expect(etag).toBeTruthy();
    expect(figRes1.rawPayload.equals(PNG_A)).toBe(true);

    const figRes304 = await env.app.inject({
      method: 'GET',
      url: `/api/questions/${q1Id}/figure`,
      headers: { cookie: env.t1Cookie, 'if-none-match': etag },
    });
    expect(figRes304.statusCode).toBe(304);

    // Other teacher denied
    expect((await env.t2('GET', `/questions/${q1Id}/figure`)).statusCode).toBe(403);
  });

  it('deduplicates exact fingerprint matches while keeping variants distinct, and normalizes figure-choice shell options', async () => {
    const env = await setupEnv();

    // 1. Figure-choice shell options normalized to in_stem_figure with optionsJson=[]
    const figChoiceRes = await env.t1('POST', '/questions', {
      kind: 'choice',
      subject: '数学',
      stemLatex: '下列图形中，不是轴对称图形的是（ ）（图中给出 A、B、C、D 四个图形）',
      optionsJson: ['A.', 'B.', 'C.', 'D.'],
      inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
    });
    expect(figChoiceRes.statusCode).toBe(201);
    const figChoice = figChoiceRes.json().question;
    expect(figChoice.stemLatex).toBe('下列图形中，不是轴对称图形的是（ ）');
    expect(figChoice.optionLayout).toBe('in_stem_figure');
    expect(figChoice.optionsJson).toEqual([]);
    expect(figChoice.structuredOptions).toEqual([
      { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
      { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: null },
    ]);

    // 2. Exact fingerprint dedup (whitespace & LaTeX command equivalence)
    const baseRes = await env.t1('POST', '/questions', {
      kind: 'choice',
      stemLatex: '已知 $2x + 1 \\leqslant 5$，求 $x$ 的范围。',
      optionsJson: ['A. $x \\leq 2$', 'B. $x \\geq 2$'],
      deduplicate: true,
    });
    expect(baseRes.statusCode).toBe(201);
    const baseId = baseRes.json().question.id as string;

    const dupRes = await env.t1('POST', '/questions', {
      kind: 'choice',
      stemLatex: '已知 2x+1 ≤ 5, 求 x 的范围.',
      structuredOptions: [
        { key: 'A', contentLatex: 'x \\le 2', figureSvg: null, figureImageKey: null },
        { key: 'B', contentLatex: 'x \\ge 2', figureSvg: null, figureImageKey: null },
      ],
      deduplicate: true,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json().reused).toBe(true);
    expect(dupRes.json().question.id).toBe(baseId);

    // 3. Variant changing a single digit, sign, or negation word MUST NOT merge
    const varDigit = await env.t1('POST', '/questions', {
      kind: 'choice',
      stemLatex: '已知 $3x + 1 \\leqslant 5$，求 $x$ 的范围。',
      optionsJson: ['A. $x \\leq 2$', 'B. $x \\geq 2$'],
      deduplicate: true,
    });
    expect(varDigit.statusCode).toBe(201);
    expect(varDigit.json().reused).toBe(false);
    expect(varDigit.json().question.id).not.toBe(baseId);

    const varNeg = await env.t1('POST', '/questions', {
      kind: 'choice',
      stemLatex: '下列图形中，是轴对称图形的是（ ）',
      optionsJson: ['A', 'B', 'C', 'D'],
      optionLayout: 'in_stem_figure',
      deduplicate: true,
    });
    expect(varNeg.statusCode).toBe(201);
    expect(varNeg.json().reused).toBe(false);
    expect(varNeg.json().question.id).not.toBe(figChoice.id);
  });

  it('serializes first variant saves by owner and fingerprint without locking the teacher row', async ({ onTestFinished }) => {
    const { db, t1, teacher1 } = await setupEnv();
    const parent = (await t1('POST', '/questions', { stemLatex: '母题' })).json().question;
    const variant = { stemLatex: '变式求解', variantOfId: parent.id, deduplicate: true };
    const lock = vi.spyOn(MemoryRepositories.prototype, 'lock');
    const dedup = vi.spyOn(MemoryRepositories.prototype, 'lockQuestionFingerprint');
    onTestFinished(() => {
      lock.mockRestore();
      dedup.mockRestore();
    });
    const answers = ['甲', '乙', '甲', '乙'];
    const saves = await Promise.all(answers.map((answerLatex) =>
      t1('POST', '/questions', { ...variant, answerLatex }),
    ));
    expect(saves.map((r) => r.statusCode).sort()).toEqual([200, 200, 201, 201]);
    const rows = await db.list('questions', { variantOfId: parent.id });
    expect(rows).toHaveLength(2);
    expect(dedup).toHaveBeenCalledWith(teacher1.id, rows[0].contentFingerprint);
    expect(lock).not.toHaveBeenCalledWith('users', teacher1.id);
    for (const [i, response] of saves.entries()) {
      const saved = rows.find((q) => q.answerLatex === answers[i]);
      expect(response.json().question.id).toBe(saved?.id);
    }
  });

  it('keeps solutions distinct, verifies the selected version and preserves existing paper references', async () => {
    const { t1, t2, db } = await setupEnv();
    const stemLatex = '合成题，求解';
    const save = async (answerLatex: string, analysisLatex = '') =>
      (await t1('POST', '/questions', { stemLatex, answerLatex, analysisLatex, deduplicate: true })).json();
    const original = await save('甲');
    const paper = (await t1('POST', '/papers/assemble', {
      title: '引用校验', items: [{ questionId: original.question.id, no: '1' }],
    })).json().paper;
    const path = `/papers/${paper.id}/questions`;
    const edited = await save('乙');
    const explained = await save('乙', '独立解析');
    const blank = await save('');
    expect(new Set([original, edited, explained, blank].map(r => r.question.id)).size).toBe(4);
    for (const result of [blank, explained, original, edited]) {
      const q = result.question;
      expect(await save(q.answerLatex, q.analysisLatex)).toMatchObject({ reused: true, question: { id: q.id } });
    }
    const ref = { questionId: edited.question.id, questionVersion: edited.questionVersion, maxScore: 8, no: '2' };
    expect((await t2('POST', path, ref)).statusCode).toBe(403);
    const other = (await t2('POST', '/questions', { stemLatex })).json();
    expect((await t1('POST', path, { ...ref, questionId: other.question.id })).statusCode).toBe(403);
    expect((await t1('POST', path, { ...ref, questionVersion: undefined })).statusCode).toBe(400);
    expect((await t1('POST', path, { ...ref, questionVersion: original.questionVersion })).statusCode).toBe(412);
    expect((await t1('POST', path, { ...ref, no: '1' })).statusCode).toBe(409);
    expect((await t1('POST', path, ref)).json()).toMatchObject({ questionId: ref.questionId, answerLatex: '乙', maxScore: 8 });
    expect((await t1('POST', path, { ...ref, no: '3' })).statusCode).toBe(201);
    const legacy = await t1('POST', path, { no: '4', stemLatex, answerLatex: '乙', analysisLatex: '独立解析' });
    expect(legacy.json().questionId).toBe(explained.question.id);
    expect((await t1('GET', `/papers/${paper.id}`)).json().questions[0]).toMatchObject({
      questionId: original.question.id, answerLatex: '甲', no: '1',
    });
    expect(await db.get('questions', ref.questionId)).toMatchObject({ usageCount: 2, defaultMaxScore: 5 });
    const pending = (await t1('POST', '/questions', { stemLatex, poolStatus: 'candidate' })).json();
    expect((await t1('POST', path, {
      ...ref, no: '5', questionId: pending.question.id, questionVersion: pending.questionVersion,
    })).statusCode).toBe(412);
  });

  it('compares subquestion solutions independently of part IDs and scales the selected version', async () => {
    const { t1 } = await setupEnv();
    const save = async (analysisLatex: string) => (await t1('POST', '/questions', {
      stemLatex: '复合题', deduplicate: true,
      parts: [{ id: randomUUID(), partNo: '1', stemLatex: '求值', maxScore: 3, answerLatex: '1', analysisLatex }],
    })).json();
    const old = await save('旧');
    const next = await save('新');
    expect(next.question.id).not.toBe(old.question.id);
    expect((await save(' 新 ')).question.id).toBe(next.question.id);
    const paper = (await t1('POST', '/papers/assemble', {
      title: '复合题', items: [{ questionId: old.question.id, no: '1' }],
    })).json().paper;
    const added = await t1('POST', `/papers/${paper.id}/questions`, {
      questionId: next.question.id, questionVersion: next.questionVersion, no: '2', maxScore: 9,
    });
    expect(added.json().parts).toMatchObject([{ maxScore: 9, analysisLatex: '新' }]);
  });

  it('assembles papers zero-copy with composite score scaling, protects pool questions & figures on paper delete', async () => {
    const env = await setupEnv();

    const qCompRes = await env.t1('POST', '/questions', {
      subject: '数学',
      kind: 'written',
      stemLatex: '已知等差数列 $\\{a_n\\}$ 满足 $a_1=1, d=2$',
      parts: [
        { id: 'pt-1', partNo: '(1)', maxScore: 4, stemLatex: '求通项公式 $a_n$', answerLatex: '$2n-1$' },
        { id: 'pt-2', partNo: '(2)', maxScore: 6, stemLatex: '求前 $n$ 项和 $S_n$', answerLatex: '$n^2$' },
      ],
      inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
    });
    const qComp = qCompRes.json().question;
    const figKey = qComp.figureImageKey as string;
    const storageSizeBeforeAssemble = env.storage.size;

    // Zero-copy assemble Paper A with overridden maxScore = 15 (auto-scales parts 4:6 -> 6:9)
    const asmA = await env.t1('POST', '/papers/assemble', {
      title: '期中组卷 A',
      subject: '数学',
      items: [{ questionId: qComp.id, no: '20', maxScore: 15 }],
    });
    expect(asmA.statusCode).toBe(201);
    const paperA = asmA.json().paper;
    const questionsA = asmA.json().questions;
    expect(env.storage.size).toBe(storageSizeBeforeAssemble); // Zero file copy!
    expect(paperA.status).toBe('done');
    expect(paperA.sourceKind).toBe('library');
    expect(paperA.pageCount).toBe(0);
    expect(paperA.sourceFiles).toEqual([]);
    expect(paperA.progressText).toBe('已从题池组卷');
    expect(paperA.fullLatex).toContain('求通项公式');
    expect(paperA.fullLatex).toContain('求前 $n$ 项和');
    expect(questionsA[0].no).toBe('20');
    expect(questionsA[0].maxScore).toBe(15);
    expect(questionsA[0].parts.map((p: { maxScore: number }) => p.maxScore)).toEqual([6, 9]);

    // Assemble Paper B referencing the exact same question
    const asmB = await env.t1('POST', '/papers/assemble', {
      title: '期中组卷 B',
      subject: '数学',
      items: [{ questionId: qComp.id, no: '18', maxScore: 10 }],
    });
    expect(asmB.statusCode).toBe(201);
    const paperB = asmB.json().paper;

    // Detail endpoint lists both referencing papers, usageCount === 2
    const detail = await env.t1('GET', `/questions/${qComp.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().usageCount).toBe(2);
    expect(detail.json().papers).toHaveLength(2);

    // Deleting referenced pool question is rejected with 409
    expect((await env.t1('DELETE', `/questions/${qComp.id}`)).statusCode).toBe(409);

    // Deleting Paper A decrements usageCount -> 1, keeps pool question AND figure alive
    expect((await env.t1('DELETE', `/papers/${paperA.id}`)).statusCode).toBe(204);
    expect((await env.db.get('questions', qComp.id))?.usageCount).toBe(1);
    expect(env.storage.has(figKey)).toBe(true);

    // Deleting Paper B decrements usageCount -> 0, STILL keeps pool question AND figure alive!
    expect((await env.t1('DELETE', `/papers/${paperB.id}`)).statusCode).toBe(204);
    expect((await env.db.get('questions', qComp.id))?.usageCount).toBe(0);
    expect(env.storage.has(figKey)).toBe(true);

    // Now deleting the unreferenced pool question succeeds AND cleans up the retired figure
    expect((await env.t1('DELETE', `/questions/${qComp.id}`)).statusCode).toBe(204);
    expect(await env.db.get('questions', qComp.id)).toBeUndefined();
    expect(env.storage.has(figKey)).toBe(false);
  });

  it('protects legacy results and resolves a previously rebound slot through the graded question', async () => {
    const env = await setupEnv();
    const ownerId = env.teacher1.id;
    const createdAt = env.at;
    const updatedAt = env.at;
    const original = (await env.t1('POST', '/questions', {
      stemLatex: '原题 2+3',
      answerLatex: '5',
      inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
    })).json().question;
    const paper = (await env.t1('POST', '/papers/assemble', {
      title: '已批改',
      items: [{ questionId: original.id, no: '1' }],
    })).json();
    const slot = paper.questions[0];
    const batch = await env.db.put('batches', {
      id: randomUUID(), ownerId, paperId: paper.paper.id, title: '历史批次', createdAt,
    });
    const sub = await env.db.put('submissions', {
      id: randomUUID(), batchId: batch.id, label: 'S', status: 'done', createdAt, updatedAt,
      sourceFiles: [{ key: 's.png', mime: 'image/png', name: 's.png', bytes: 10 }],
    });
    const result = await env.db.put('questionResults', {
      id: randomUUID(), submissionId: sub.id, paperQuestionId: slot.id, questionId: original.id,
      questionNo: '1', orderIndex: 0, status: 'ok', verdict: 'wrong', score: 0, maxScore: 5, updatedAt,
    });
    const copy = { editMode: 'fork_variant', stemLatex: '变式 3+6', answerLatex: '9', inlineFigure: null };
    const path = `/questions/${original.id}`;
    expect((await env.t1('PATCH', path, { ...copy, rebindPaperItemId: slot.id })).statusCode).toBe(409);
    expect((await env.db.list('questions', { variantOfId: original.id }))).toHaveLength(0);
    const variant = (await env.t1('PATCH', path, copy)).json().question;
    expect(variant.usageCount).toBe(0);
    const mirror = (await env.db.get('paperQuestions', slot.id))!;
    await env.db.put('paperQuestions', {
      ...mirror, questionId: variant.id, stemLatex: variant.stemLatex, answerLatex: '9', figureImageKey: null,
    });
    const old = await env.db.put('mistakes', {
      id: randomUUID(), ownerId, title: '错题', questionResultId: result.id, paperQuestionId: slot.id,
      questionId: variant.id, stemLatex: variant.stemLatex, createdAt, updatedAt,
    });
    const detail = (await env.t1('GET', `/submissions/${sub.id}`)).json().results[0];
    expect(detail.paperQuestion).toMatchObject({
      questionId: original.id, answerLatex: '5', stemLatex: original.stemLatex,
      figureImageKey: original.figureImageKey, fromPool: true,
    });
    expect((await env.t1('PATCH', `/results/${result.id}`, { comment: '已复核' })).statusCode).toBe(200);
    expect(await env.db.get('mistakes', old.id)).toMatchObject({
      questionId: original.id, paperQuestionId: null, stemLatex: original.stemLatex,
      figureImageKey: original.figureImageKey,
    });
  });

  it('distinguishes errata SSOT sync from fork_variant copy-on-write isolation', async () => {
    const env = await setupEnv();

    const qRes = await env.t1('POST', '/questions', {
      subject: '数学',
      kind: 'written',
      defaultMaxScore: 8,
      stemLatex: '原题干：已知 $AB=3$',
      analysisLatex: '原解析',
      inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
    });
    const origQ = qRes.json().question;
    const oldFigKey = origQ.figureImageKey as string;

    const p1 = (
      await env.t1('POST', '/papers/assemble', {
        title: '试卷一',
        items: [{ questionId: origQ.id, no: '11', maxScore: 8 }],
      })
    ).json();
    const p2 = (
      await env.t1('POST', '/papers/assemble', {
        title: '试卷二',
        items: [{ questionId: origQ.id, no: '22', maxScore: 12 }],
      })
    ).json();
    const p1SlotId = p1.questions[0].id as string;
    const p2SlotId = p2.questions[0].id as string;

    // Create a linked mistake referencing origQ
    const mistakeRow = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      questionId: origQ.id,
      paperQuestionId: p1SlotId,
      title: '第 11 题错题',
      stemLatex: origQ.stemLatex,
      analysisLatex: origQ.analysisLatex,
      figureImageKey: oldFigKey,
      figureMode: 'auto',
      createdAt: env.at,
      updatedAt: env.at,
    });

    // 1. errata mode: updates pool question, syncs BOTH papers (preserving per-paper no/maxScore) & mistake, retires old figure
    const errataRes = await env.t1('PATCH', `/questions/${origQ.id}`, {
      editMode: 'errata',
      stemLatex: '勘误题干：已知 $AB=3, BC=4$',
      analysisLatex: '勘误解析：勾股定理得 $AC=5$',
      inlineFigure: { mime: 'image/png', data: PNG_B.toString('base64') },
      figureMode: 'image',
    });
    expect(errataRes.statusCode).toBe(200);
    expect(errataRes.json().forked).toBe(false);
    const newFigKey = errataRes.json().question.figureImageKey as string;
    expect(newFigKey).not.toBe(oldFigKey);
    expect(env.storage.has(oldFigKey)).toBe(false);
    expect(env.storage.has(newFigKey)).toBe(true);

    const p1QAfterErrata = await env.db.get('paperQuestions', p1SlotId);
    const p2QAfterErrata = await env.db.get('paperQuestions', p2SlotId);
    expect(p1QAfterErrata).toMatchObject({
      no: '11',
      maxScore: 8,
      stemLatex: '勘误题干：已知 $AB=3, BC=4$',
      figureImageKey: newFigKey,
    });
    expect(p2QAfterErrata).toMatchObject({
      no: '22',
      maxScore: 12,
      stemLatex: '勘误题干：已知 $AB=3, BC=4$',
      figureImageKey: newFigKey,
    });
    const mAfterErrata = await env.db.get('mistakes', mistakeRow.id);
    expect(mAfterErrata).toMatchObject({
      stemLatex: '勘误题干：已知 $AB=3, BC=4$',
      analysisLatex: '勘误解析：勾股定理得 $AC=5$',
      figureImageKey: newFigKey,
      figureMode: 'image',
    });

    // 2. fork_variant mode with rebindPaperItemId: forks variant ONLY for Paper 2 slot; Paper 1 & mistake stay untouched!
    const forkRes = await env.t1('PATCH', `/questions/${origQ.id}`, {
      editMode: 'fork_variant',
      rebindPaperItemId: p2SlotId,
      stemLatex: '变式题干：已知 $AB=6, BC=8$',
    });
    expect(forkRes.statusCode).toBe(200);
    expect(forkRes.json().forked).toBe(true);
    expect(forkRes.json().sourceQuestionId).toBe(origQ.id);
    const forkedQ = forkRes.json().question;
    expect(forkedQ.id).not.toBe(origQ.id);
    expect(forkedQ.variantOfId).toBe(origQ.id);
    expect(forkedQ.usageCount).toBe(1);
    expect(forkedQ.figureImageKey).toBe(newFigKey); // Safely shared

    // Original question decremented to usageCount === 1 and stem untouched
    const origAfterFork = await env.db.get('questions', origQ.id);
    expect(origAfterFork?.usageCount).toBe(1);
    expect(origAfterFork?.stemLatex).toBe('勘误题干：已知 $AB=3, BC=4$');

    // Paper 1 & mistake untouched
    expect((await env.db.get('paperItems', p1SlotId))?.questionId).toBe(origQ.id);
    expect((await env.db.get('paperQuestions', p1SlotId))?.stemLatex).toBe('勘误题干：已知 $AB=3, BC=4$');
    expect((await env.db.get('mistakes', mistakeRow.id))?.questionId).toBe(origQ.id);

    // Paper 2 rebound to forked variant
    expect((await env.db.get('paperItems', p2SlotId))?.questionId).toBe(forkedQ.id);
    expect((await env.db.get('paperQuestions', p2SlotId))?.questionId).toBe(forkedQ.id);
    expect((await env.db.get('paperQuestions', p2SlotId))?.stemLatex).toBe('变式题干：已知 $AB=6, BC=8$');
  });

  it('enforces student authorization on GET /api/questions/:id/figure (published/returned results or own mistake)', async () => {
    const env = await setupEnv();

    const q = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '几何证明题',
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
      })
    ).json().question;

    // Create unpublished batch + student1 submission + questionResult referencing q.id
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '随堂测验',
      published: false,
      createdAt: env.at,
    });
    const sub = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student1.id,
      label: '学生1',
      sourceFiles: [{ key: 's1.png', mime: 'image/png', name: 's1.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub.id,
      questionId: q.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });

    // Unpublished -> student1 & student2 both denied (403)
    expect((await env.s1('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);
    expect((await env.s2('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);

    // Publish batch -> student1 allowed (200), student2 still denied (403)
    await env.db.put('batches', { ...batch, published: true });
    const s1Fig = await env.s1('GET', `/questions/${q.id}/figure`);
    expect(s1Fig.statusCode).toBe(200);
    expect(s1Fig.rawPayload.equals(PNG_A)).toBe(true);
    expect((await env.s2('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);

    // Give student2 a personal mistake linked to q.id -> student2 allowed (200)
    await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student2.id,
      questionId: q.id,
      title: '个人错题',
      stemLatex: q.stemLatex,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const s2Fig = await env.s2('GET', `/questions/${q.id}/figure`);
    expect(s2Fig.statusCode).toBe(200);
    expect(s2Fig.rawPayload.equals(PNG_A)).toBe(true);
  });

  it('closes student figure auth bypasses on withdrawn/unreturned online assignments (Review 1A P0-1)', async () => {
    const env = await setupEnv();

    const q = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '在线作业压轴几何题',
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
      })
    ).json().question;

    const cls = await env.db.put('classes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      name: '高一(1)班',
      code: '123456',
      createdAt: env.at,
    });
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      classId: cls.id,
      title: '在线作业批次',
      published: true,
      showAnswers: false,
      createdAt: env.at,
    });
    const asgn = await env.db.put('assignments', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      classId: cls.id,
      batchId: batch.id,
      title: '周测在线作业',
      status: 'open',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub1 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student1.id,
      label: '学生1',
      sourceFiles: [{ key: 's1.png', mime: 'image/png', name: 's1.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const sub2 = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      studentId: env.student2.id,
      label: '学生2',
      sourceFiles: [{ key: 's2.png', mime: 'image/png', name: 's2.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qr1 = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub1.id,
      questionId: q.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: sub2.id,
      questionId: q.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    // Student1 returned, Student2 still graded (not returned!) while batch.published === true
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asgn.id,
      studentId: env.student1.id,
      submissionId: sub1.id,
      state: 'returned',
      returnedAt: env.at,
      submittedAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignmentSubmissions', {
      id: randomUUID(),
      assignmentId: asgn.id,
      studentId: env.student2.id,
      submissionId: sub2.id,
      state: 'graded',
      submittedAt: env.at,
      updatedAt: env.at,
    });
    // Student1 also has a cloned mistake linked to qr1
    await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student1.id,
      questionId: q.id,
      questionResultId: qr1.id,
      title: '作业错题',
      stemLatex: q.stemLatex,
      analysisLatex: '',
      createdAt: env.at,
      updatedAt: env.at,
    });

    // Partially returned online assignment: student1 (returned + published) -> 200; student2 (graded only) -> 403!
    expect((await env.s1('GET', `/questions/${q.id}/figure`)).statusCode).toBe(200);
    expect((await env.s2('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);

    // Teacher withdraws publish (published = false) while student1 state is still 'returned':
    // student1 MUST now be blocked (403) even via cloned mistake!
    await env.db.put('batches', { ...batch, published: false });
    expect((await env.s1('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);
    expect((await env.s2('GET', `/questions/${q.id}/figure`)).statusCode).toBe(403);
  });

  it('prevents errata from leaking analysisLatex into showAnswers=false student mistakes and blocks orphaned questionId flip (Review 1A P0-2)', async () => {
    const env = await setupEnv();

    const q = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '原题干 $x^2=9$',
        analysisLatex: '原解析：开方得 $\\pm 3$',
      })
    ).json().question;

    // Two batches: hiddenBatch (showAnswers=false) & openBatch (showAnswers=true)
    const hiddenBatch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '保密作业',
      published: true,
      showAnswers: false,
      createdAt: env.at,
    });
    const openBatch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '公开解析作业',
      published: true,
      showAnswers: true,
      createdAt: env.at,
    });
    const subHidden = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: hiddenBatch.id,
      studentId: env.student1.id,
      label: 's1',
      sourceFiles: [{ key: 'h.png', mime: 'image/png', name: 'h.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const subOpen = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: openBatch.id,
      studentId: env.student2.id,
      label: 's2',
      sourceFiles: [{ key: 'o.png', mime: 'image/png', name: 'o.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qrHidden = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: subHidden.id,
      questionId: q.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    const qrOpen = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: subOpen.id,
      questionId: q.id,
      orderIndex: 0,
      questionNo: '1',
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });

    const hiddenStudentMistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student1.id,
      questionId: q.id,
      questionResultId: qrHidden.id,
      title: '保密错题',
      stemLatex: q.stemLatex,
      analysisLatex: '',
      normalizedText: q.normalizedText,
      embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
      embeddingSpace: 'stale-space',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const openStudentMistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.student2.id,
      questionId: q.id,
      questionResultId: qrOpen.id,
      title: '公开错题',
      stemLatex: q.stemLatex,
      analysisLatex: q.analysisLatex,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const teacherMistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      questionId: q.id,
      title: '教师错题',
      stemLatex: q.stemLatex,
      analysisLatex: q.analysisLatex,
      normalizedText: q.normalizedText,
      embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
      embeddingSpace: 'stale-space',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const errataRes = await env.t1('PATCH', `/questions/${q.id}`, {
      editMode: 'errata',
      stemLatex: '勘误后题干 $x^2=16$',
      analysisLatex: '机密标准答案：$\\pm 4$',
    });
    expect(errataRes.statusCode).toBe(200);

    // 1. showAnswers=false student mistake MUST keep analysisLatex === '' and clear stale embedding
    const hiddenAfter = await env.db.get('mistakes', hiddenStudentMistake.id);
    expect(hiddenAfter?.stemLatex).toBe('勘误后题干 $x^2=16$');
    expect(hiddenAfter?.analysisLatex).toBe('');
    expect(hiddenAfter?.embedding).toBeNull();
    expect(hiddenAfter?.embeddingSpace).toBe('');

    // 2. showAnswers=true student mistake & teacher mistake receive updated analysisLatex
    expect((await env.db.get('mistakes', openStudentMistake.id))?.analysisLatex).toBe('机密标准答案：$\\pm 4$');
    const teacherAfter = await env.db.get('mistakes', teacherMistake.id);
    expect(teacherAfter?.analysisLatex).toBe('机密标准答案：$\\pm 4$');
    expect(teacherAfter?.embeddingSpace).toBe('local-sha256-1536');

    // 3. Even if hiddenBatch is deleted (unlinking questionResultId -> null while questionId stays set),
    // student.ts MUST treat questionId-linked orphan mistake as showAnswers=false and NEVER leak analysisLatex!
    await env.db.put('mistakes', {
      ...hiddenAfter!,
      questionResultId: null,
      paperQuestionId: null,
      analysisLatex: '意外残留解析',
    });
    const stuMistakesRes = await env.s1('GET', '/student/mistakes');
    expect(stuMistakesRes.statusCode).toBe(200);
    const stuRow = stuMistakesRes.json().find((x: { id: string }) => x.id === hiddenStudentMistake.id);
    expect(stuRow.analysisLatex).toBe('');
  });

  it('blocks cross-owner assemble/variantOfId, rejects forged sub-figure keys, and enforces figure-aware dedup (1A P0-3, P2-1, P2-4 & 1B P0-5)', async () => {
    const env = await setupEnv();

    // Forged parts/structuredOptions figureImageKey rejected with 400
    expect(
      (
        await env.t1('POST', '/questions', {
          kind: 'choice',
          stemLatex: '伪造选项图 key',
          structuredOptions: [
            { key: 'A', contentLatex: '1', figureSvg: null, figureImageKey: 'questions/victim/figures/secret.png' },
          ],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await env.t1('POST', '/questions', {
          kind: 'written',
          stemLatex: '伪造小问图 key',
          parts: [
            {
              id: 'pt-1',
              partNo: '(1)',
              maxScore: 5,
              stemLatex: '小问',
              figureImageKey: 'questions/victim/figures/secret.png',
            },
          ],
        })
      ).statusCode,
    ).toBe(400);

    // Create geometry question with PNG_A
    const qFigA = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '如图，求阴影部分面积。',
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
        deduplicate: true,
      })
    ).json();
    expect(qFigA.reused).toBe(false);

    // Same stem + DIFFERENT image PNG_B MUST NOT merge!
    const qFigB = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '如图，求阴影部分面积。',
        inlineFigure: { mime: 'image/png', data: PNG_B.toString('base64') },
        deduplicate: true,
      })
    ).json();
    expect(qFigB.reused).toBe(false);
    expect(qFigB.question.id).not.toBe(qFigA.question.id);

    // Same stem + IDENTICAL PNG_A DOES deduplicate!
    const qFigADup = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '如图，求阴影部分面积。',
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
        deduplicate: true,
      })
    ).json();
    expect(qFigADup.reused).toBe(true);
    expect(qFigADup.question.id).toBe(qFigA.question.id);

    // Same stem + NO figure MUST NOT reuse figure question!
    const qNoFig = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        stemLatex: '如图，求阴影部分面积。',
        deduplicate: true,
      })
    ).json();
    expect(qNoFig.reused).toBe(false);
    expect(qNoFig.question.figureImageKey).toBeNull();

    // Admin CANNOT assemble teacher1's question into admin's paper or create cross-owner variantOfId
    expect(
      (
        await env.adm('POST', '/papers/assemble', {
          title: '跨租户非法组卷',
          items: [{ questionId: qFigA.question.id }],
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await env.adm('POST', '/questions', {
          stemLatex: '跨租户变式',
          variantOfId: qFigA.question.id,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('enforces multi-paper SSOT sync without override pollution, composite invariants, option PATCH merging, and Markdown export (Review 1B P0-2, P0-6, P1-1, P1-2, P1-5)', async () => {
    const env = await setupEnv();

    // 1. Create composite pool question (4 + 6 = 10)
    const qComp = (
      await env.t1('POST', '/questions', {
        subject: '数学',
        kind: 'written',
        stemLatex: '已知函数 $f(x)=x^2$',
        parts: [
          {
            id: 'p1',
            partNo: '(1)',
            kind: 'choice',
            maxScore: 4,
            stemLatex: '求 $f(1)$ 的值为',
            structuredOptions: [
              { key: 'A', contentLatex: '1', figureSvg: null, figureImageKey: null },
              { key: 'B', contentLatex: '2', figureSvg: null, figureImageKey: null },
            ],
            answerLatex: 'A',
          },
          { id: 'p2', partNo: '(2)', maxScore: 6, stemLatex: '求最小值', answerLatex: '0' },
        ],
        rubric: [{ id: 'r1', step: '步骤一', points: 10, rule: '完整过程' }],
      })
    ).json().question;

    // 2. Assemble validation: reject mismatched maxScore + partScoresOverride & unknown partId
    expect(
      (
        await env.t1('POST', '/papers/assemble', {
          title: '分值冲突卷',
          items: [{ questionId: qComp.id, maxScore: 20, partScoresOverride: { p1: 3, p2: 5 } }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await env.t1('POST', '/papers/assemble', {
          title: '无效小问ID卷',
          items: [{ questionId: qComp.id, partScoresOverride: { nonexistent: 10 } }],
        })
      ).statusCode,
    ).toBe(400);

    // partScoresOverride: null + overridden maxScore=15 MUST auto-scale to [6, 9]
    const paperA = (
      await env.t1('POST', '/papers/assemble', {
        title: '试卷 A',
        items: [{ questionId: qComp.id, no: '1', maxScore: 15, partScoresOverride: null }],
      })
    ).json();
    expect(paperA.questions[0].maxScore).toBe(15);
    expect(paperA.questions[0].parts.map((p: { maxScore: number }) => p.maxScore)).toEqual([6, 9]);

    const paperB = (
      await env.t1('POST', '/papers/assemble', {
        title: '试卷 B',
        items: [{ questionId: qComp.id, no: '2', maxScore: 10 }],
      })
    ).json();
    const slotAId = paperA.questions[0].id as string;
    const slotBId = paperB.questions[0].id as string;

    // Give Paper A a rubricOverride too
    const itemA = (await env.db.get('paperItems', slotAId))!;
    await env.db.put('paperItems', {
      ...itemA,
      rubricOverride: [{ id: 'r-custom', step: 'A卷特制评分', points: 15, rule: '' }],
    });

    // 3. Export Markdown includes composite parts, and LaTeX avoids double parentheses ((1)) & uses \par for sub-options!
    const mdRes = await env.t1('GET', `/papers/${paperA.paper.id}/export?format=md`);
    expect(mdRes.statusCode).toBe(200);
    expect(mdRes.body).toContain('### (1) [6分]');
    expect(mdRes.body).toContain('求 $f(1)$ 的值为');
    expect(mdRes.body).toContain('A. 1');
    expect(mdRes.body).toContain('### (2) [9分]');
    const texRes = await env.t1('GET', `/papers/${paperA.paper.id}/export?format=tex`);
    expect(texRes.statusCode).toBe(200);
    expect(texRes.body).not.toContain('((1))');
    expect(texRes.body).toContain('(1) [6分]');
    expect(texRes.body).toContain('\\par A. 1');

    // 4. PATCH /api/paper-questions/:slotAId with stemLatex only MUST sync Paper B AND preserve qComp's base parts [4,6] & rubric!
    const patchSlotA = await env.t1('PATCH', `/paper-questions/${slotAId}`, {
      stemLatex: '经校题台勘误后的母题 $f(x)=x^2+1$',
    });
    expect(patchSlotA.statusCode).toBe(200);
    // Paper B synced!
    const pqBAfter = await env.db.get('paperQuestions', slotBId);
    expect(pqBAfter?.stemLatex).toBe('经校题台勘误后的母题 $f(x)=x^2+1$');
    expect(pqBAfter?.parts?.map((p) => p.maxScore)).toEqual([4, 6]);
    expect((await env.db.get('papers', paperB.paper.id))?.fullLatex).toContain('经校题台勘误后的母题');
    // Shared pool question NOT polluted by Paper A's [6,9] override or rubricOverride!
    const poolAfter = await env.db.get('questions', qComp.id);
    expect(poolAfter?.defaultMaxScore).toBe(10);
    expect(poolAfter?.parts.map((p) => p.maxScore)).toEqual([4, 6]);
    expect(poolAfter?.rubric[0]?.id).toBe('r1');
    // Subsequent pool PATCH works cleanly (NOT locked with 400!)
    const errataPartsRes = await env.t1('PATCH', `/questions/${qComp.id}`, {
      editMode: 'errata',
      parts: [
        { id: 'p1', partNo: '(1)', maxScore: 4, stemLatex: '一问' },
        { id: 'p2', partNo: '(2)', maxScore: 4, stemLatex: '二问' },
        { id: 'p3', partNo: '(3)', maxScore: 4, stemLatex: '三问' },
      ],
    });
    expect(errataPartsRes.statusCode).toBe(200);
    expect(errataPartsRes.json().question.defaultMaxScore).toBe(12);
    // Unoverridden Paper B synced to 12 [4,4,4]; overridden Paper A (15) re-scaled to [5,5,5]!
    const pqBAfterParts = await env.db.get('paperQuestions', slotBId);
    expect(pqBAfterParts?.maxScore).toBe(12);
    expect(pqBAfterParts?.parts?.map((p) => p.maxScore)).toEqual([4, 4, 4]);
    const pqAAfterParts = await env.db.get('paperQuestions', slotAId);
    expect(pqAAfterParts?.maxScore).toBe(15);
    expect(pqAAfterParts?.parts?.map((p) => p.maxScore)).toEqual([5, 5, 5]);

    // 5. fork_variant + rebindPaperItemId resets Paper A slot maxScore & clears stale overrides
    const forkRes = await env.t1('PATCH', `/questions/${qComp.id}`, {
      editMode: 'fork_variant',
      rebindPaperItemId: slotAId,
      defaultMaxScore: 8,
      parts: [
        { id: 'np1', partNo: '(1)', maxScore: 3, stemLatex: '新变式1' },
        { id: 'np2', partNo: '(2)', maxScore: 5, stemLatex: '新变式2' },
      ],
      rubric: [{ id: 'nr1', step: '变式评分', points: 8, rule: '' }],
    });
    expect(forkRes.statusCode).toBe(200);
    const slotAAfterFork = await env.db.get('paperItems', slotAId);
    expect(slotAAfterFork?.maxScore).toBe(8);
    expect(slotAAfterFork?.partScoresOverride).toBeNull();
    expect(slotAAfterFork?.rubricOverride).toBeNull();
    const pqAAfterFork = await env.db.get('paperQuestions', slotAId);
    expect(pqAAfterFork?.maxScore).toBe(8);
    expect(pqAAfterFork?.parts?.map((p) => p.maxScore)).toEqual([3, 5]);
    expect(pqAAfterFork?.rubric[0]?.id).toBe('nr1');

    // 6. POST /papers/:id/questions with parts auto-aligns omitted maxScore and rejects explicit mismatch
    const addCompRes = await env.t1('POST', `/papers/${paperB.paper.id}/questions`, {
      no: '3',
      kind: 'written',
      stemLatex: '新增复合题',
      parts: [
        { id: 'ap1', partNo: '(1)', maxScore: 4, stemLatex: '小问1' },
        { id: 'ap2', partNo: '(2)', maxScore: 6, stemLatex: '小问2' },
      ],
    });
    expect(addCompRes.statusCode).toBe(201);
    expect(addCompRes.json().maxScore).toBe(10);
    expect(
      (
        await env.t1('POST', `/papers/${paperB.paper.id}/questions`, {
          no: '4',
          kind: 'written',
          maxScore: 5,
          stemLatex: '冲突复合题',
          parts: [
            { id: 'bp1', partNo: '(1)', maxScore: 4, stemLatex: '小问1' },
            { id: 'bp2', partNo: '(2)', maxScore: 6, stemLatex: '小问2' },
          ],
        })
      ).statusCode,
    ).toBe(400);

    // 7. PATCH options on in_stem_figure auto-resets layout & legacy PATCH preserves per-option SVG
    const inStemQ = (
      await env.t1('POST', '/questions', {
        kind: 'choice',
        stemLatex: '看图选图形',
        optionsJson: ['A', 'B', 'C', 'D'],
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
      })
    ).json().question;
    expect(inStemQ.optionLayout).toBe('in_stem_figure');
    const filledRes = await env.t1('PATCH', `/questions/${inStemQ.id}`, {
      optionsJson: ['A. $x=1$', 'B. $x=2$'],
    });
    expect(filledRes.statusCode).toBe(200);
    expect(filledRes.json().question.optionLayout).toBe('auto');
    expect(filledRes.json().question.optionsJson).toEqual(['A. $x=1$', 'B. $x=2$']);

    const svgOptQ = (
      await env.t1('POST', '/questions', {
        kind: 'choice',
        stemLatex: '带单选项 SVG 的选择题',
        structuredOptions: [
          { key: 'A', contentLatex: '', figureSvg: '<svg viewBox="0 0 10 10"><circle r="4"/></svg>', figureImageKey: null },
          { key: 'B', contentLatex: '', figureSvg: '<svg viewBox="0 0 10 10"><rect width="4" height="4"/></svg>', figureImageKey: null },
        ],
      })
    ).json().question;
    const legacyPatchRes = await env.t1('PATCH', `/questions/${svgOptQ.id}`, {
      stemLatex: '改个错别字',
      optionsJson: ['A.', 'B.'],
    });
    expect(legacyPatchRes.statusCode).toBe(200);
    expect(legacyPatchRes.json().question.structuredOptions[0].figureSvg).toContain('<circle');
    expect(legacyPatchRes.json().question.structuredOptions[1].figureSvg).toContain('<rect');
    expect(legacyPatchRes.json().question.optionLayout).toBe('auto');

    // 8. DELETE /api/paper-questions/:qid keeps pool question & figure alive (never deletes pool question!)
    const figPoolQ = (
      await env.t1('POST', '/questions', {
        stemLatex: '独立带图题池母题',
        inlineFigure: { mime: 'image/png', data: PNG_A.toString('base64') },
      })
    ).json().question;
    const singleAsm = (
      await env.t1('POST', '/papers/assemble', {
        title: '单题组卷',
        items: [{ questionId: figPoolQ.id, no: '1' }],
      })
    ).json();
    expect((await env.t1('DELETE', `/paper-questions/${singleAsm.questions[0].id}`)).statusCode).toBe(204);
    expect((await env.db.get('questions', figPoolQ.id))?.usageCount).toBe(0);
    expect(env.storage.has(figPoolQ.figureImageKey)).toBe(true);

    // 9. GET /api/questions?poolStatus=all&q=... includes incomplete questions
    const incQ = (
      await env.t1('POST', '/questions', {
        poolStatus: 'incomplete',
        stemLatex: '特殊占位关键词xyz999',
      })
    ).json().question;
    const searchDefault = await env.t1('GET', '/questions?q=xyz999&mode=keyword');
    expect(searchDefault.json().items).toHaveLength(0);
    const searchAll = await env.t1('GET', '/questions?poolStatus=all&q=xyz999&mode=keyword');
    expect(searchAll.json().items.map((x: { id: string }) => x.id)).toContain(incQ.id);

    // 10. Search pagination past offset >= 100 works cleanly (Review 1A P1-5 & 1B P2-2)
    for (let i = 0; i < 105; i++) {
      await env.db.put('questions', {
        id: `pg-q-${String(i).padStart(3, '0')}`,
        ownerId: env.teacher1.id,
        poolStatus: 'verified',
        stemLatex: `分页搜索测试题 pagetoken888 编号 ${i}`,
        normalizedText: `分页搜索测试题 pagetoken888 编号 ${i}`,
        createdAt: env.at,
        updatedAt: env.at,
      });
    }
    const page3 = await env.t1('GET', '/questions?q=pagetoken888&mode=keyword&limit=10&offset=100');
    expect(page3.statusCode).toBe(200);
    expect(page3.json().items).toHaveLength(5);
    expect(page3.json().total).toBe(105);

    // 11. Merge composite questions preserves parts, keeps sum(parts)===maxScore, and clears stale overrides (1B P1-1 #6)
    const mergePaper = (
      await env.t1('POST', '/papers/assemble', {
        title: '合题复合题测试卷',
        items: [
          { questionId: qComp.id, no: '10', maxScore: 15, partScoresOverride: null },
          { questionId: figPoolQ.id, no: '11', maxScore: 5 },
        ],
      })
    ).json();
    const mergeIds = mergePaper.questions.map((x: { id: string }) => x.id);
    const mergeRes = await env.t1('POST', `/papers/${mergePaper.paper.id}/questions/merge`, {
      questionIds: mergeIds,
      no: '10',
      maxScore: 20,
    });
    expect(mergeRes.statusCode).toBe(200);
    const mergedPq = mergeRes.json();
    expect(mergedPq.maxScore).toBe(20);
    expect(mergedPq.parts.length).toBe(4);
    const mergedPartsSum =
      Math.round(mergedPq.parts.reduce((s: number, p: { maxScore: number }) => s + p.maxScore, 0) * 100) /
      100;
    expect(mergedPartsSum).toBe(20);
    const mergedItem = await env.db.get('paperItems', mergedPq.id);
    expect(mergedItem?.partScoresOverride).toBeNull();
    expect(mergedItem?.rubricOverride).toBeNull();
  });

  it('locks submissions and sorts assignments/submissions globally by codepoint order in guardPaperDeletion', async () => {
    const env = await setupEnv();
    const q = (
      await env.t1('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '删卷锁序验证题',
      })
    ).json().question;
    const assembled = (
      await env.t1('POST', '/papers/assemble', {
        title: '删卷锁序验证卷',
        items: [{ questionId: q.id, no: '1' }],
      })
    ).json();
    const cls = await env.db.put('classes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      name: '锁序班',
      code: '778899',
      createdAt: env.at,
    });
    const bHigh = await env.db.put('batches', {
      id: 'batch_z',
      ownerId: env.teacher1.id,
      classId: cls.id,
      paperId: assembled.paper.id,
      title: '高序批次',
      createdAt: env.at,
    });
    const bLow = await env.db.put('batches', {
      id: 'batch_A',
      ownerId: env.teacher1.id,
      classId: cls.id,
      paperId: assembled.paper.id,
      title: '低序批次',
      createdAt: env.at,
    });
    // Cross-batch assignments with mixed case / punctuation to ensure global codepoint ordering
    await env.db.put('assignments', {
      id: 'asgn_z',
      ownerId: env.teacher1.id,
      classId: cls.id,
      batchId: bLow.id,
      title: '作业Z',
      status: 'closed',
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('assignments', {
      id: 'asgn_A',
      ownerId: env.teacher1.id,
      classId: cls.id,
      batchId: bHigh.id,
      title: '作业A',
      status: 'closed',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const subFailedHigh = await env.db.put('submissions', {
      id: 'sub_z',
      batchId: bLow.id,
      label: '失败卷Z',
      sourceFiles: [{ key: 'f1.png', name: 'f1.png', mime: 'image/png', bytes: 10 }],
      status: 'failed',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const subFailedLow = await env.db.put('submissions', {
      id: 'sub_A',
      batchId: bHigh.id,
      label: '失败卷A',
      sourceFiles: [{ key: 'f2.png', name: 'f2.png', mime: 'image/png', bytes: 10 }],
      status: 'failed',
      totalScore: 0,
      maxScore: 5,
      createdAt: env.at,
      updatedAt: env.at,
    });

    const lockCalls: Array<{ table: string; id: string }> = [];
    const origTx = env.db.transaction.bind(env.db);
    vi.spyOn(env.db, 'transaction').mockImplementation(async (fn) =>
      origTx(async (tx) => {
        const origLock = tx.lock.bind(tx);
        tx.lock = (async (table: Parameters<typeof tx.lock>[0], id: string) => {
          lockCalls.push({ table, id });
          return origLock(table, id);
        }) as typeof tx.lock;
        return fn(tx);
      }),
    );

    // Deleting a paper with only failed submissions succeeds, while locking batches -> papers -> questions -> assignments -> submissions in global codepoint order.
    const delSlot = await env.t1('DELETE', `/paper-questions/${assembled.questions[0].id}`);
    expect(delSlot.statusCode).toBe(204);
    expect(lockCalls.filter((c) => c.table === 'batches').map((c) => c.id)).toEqual(['batch_A', 'batch_z']);
    expect(lockCalls.filter((c) => c.table === 'assignments').map((c) => c.id)).toEqual(['asgn_A', 'asgn_z']);
    expect(lockCalls.filter((c) => c.table === 'submissions').map((c) => c.id)).toEqual([
      subFailedLow.id,
      subFailedHigh.id,
    ]);
    const lastAssignmentIdx = lockCalls.map((c) => c.table).lastIndexOf('assignments');
    const firstSubmissionIdx = lockCalls.map((c) => c.table).indexOf('submissions');
    expect(lastAssignmentIdx).toBeLessThan(firstSubmissionIdx);

    // If a submission transitions to queued, DELETE /papers/:id is blocked with 409.
    await env.db.put('submissions', { ...subFailedLow, status: 'queued' });
    const blockedPaperDelete = await env.t1('DELETE', `/papers/${assembled.paper.id}`);
    expect(blockedPaperDelete.statusCode).toBe(409);
  });

  it('advances target paper, paperQuestion, and paperItem updatedAt monotonically on errata and fork_variant to enforce 412', async () => {
    const env = await setupEnv();
    const q = (
      await env.t1('POST', '/questions', {
        poolStatus: 'verified',
        stemLatex: '单调版本原题',
        answerLatex: '原答案',
      })
    ).json().question;
    const assembled = (
      await env.t1('POST', '/papers/assemble', {
        title: '单调版本测试卷',
        items: [{ questionId: q.id, no: '1', maxScore: 5 }],
      })
    ).json();
    const paperId = assembled.paper.id;
    const slotId = assembled.questions[0].id;

    // Simulate a paper/slot whose updatedAt is ahead of the pool question and wall clock (same-ms / rapid writes).
    const futurePaperStamp = new Date(Date.now() + 60_000).toISOString();
    const futureSlotStamp = new Date(Date.now() + 65_000).toISOString();
    const oldPoolStamp = '2026-01-01T00:00:00.000Z';
    const liveQ = await env.db.get('questions', q.id);
    const livePaper = await env.db.get('papers', paperId);
    const livePq = await env.db.get('paperQuestions', slotId);
    const livePi = await env.db.get('paperItems', slotId);
    await env.db.put('questions', { ...liveQ!, updatedAt: oldPoolStamp });
    await env.db.put('papers', { ...livePaper!, updatedAt: futurePaperStamp });
    await env.db.put('paperQuestions', { ...livePq!, updatedAt: futureSlotStamp });
    await env.db.put('paperItems', { ...livePi!, updatedAt: futureSlotStamp });

    // 1. errata must push paper & paperQuestion updatedAt strictly past future timestamps
    const errataRes = await env.t1('PATCH', `/questions/${q.id}`, {
      editMode: 'errata',
      stemLatex: '勘误后单调版本题',
    });
    expect(errataRes.statusCode).toBe(200);
    const afterErrataPaper = await env.db.get('papers', paperId);
    const afterErrataPq = await env.db.get('paperQuestions', slotId);
    expect(Date.parse(afterErrataPaper!.updatedAt)).toBeGreaterThan(Date.parse(futurePaperStamp));
    expect(Date.parse(afterErrataPq!.updatedAt)).toBeGreaterThan(Date.parse(futureSlotStamp));

    expect(
      (
        await env.t1(
          'DELETE',
          `/papers/${paperId}?expectedUpdatedAt=${encodeURIComponent(futurePaperStamp)}`,
        )
      ).statusCode,
    ).toBe(412);
    expect(
      (
        await env.t1(
          'DELETE',
          `/paper-questions/${slotId}?expectedUpdatedAt=${encodeURIComponent(futureSlotStamp)}`,
        )
      ).statusCode,
    ).toBe(412);

    // 2. fork_variant + rebindPaperItemId must also push paper, paperItem, and paperQuestion updatedAt strictly past current timestamps
    const futureForkPaperStamp = new Date(Date.now() + 120_000).toISOString();
    const futureForkSlotStamp = new Date(Date.now() + 125_000).toISOString();
    await env.db.put('questions', { ...(await env.db.get('questions', q.id))!, updatedAt: oldPoolStamp });
    await env.db.put('papers', { ...(await env.db.get('papers', paperId))!, updatedAt: futureForkPaperStamp });
    await env.db.put('paperQuestions', {
      ...(await env.db.get('paperQuestions', slotId))!,
      updatedAt: futureForkSlotStamp,
    });
    await env.db.put('paperItems', {
      ...(await env.db.get('paperItems', slotId))!,
      updatedAt: futureForkSlotStamp,
    });

    const forkRes = await env.t1('PATCH', `/questions/${q.id}`, {
      editMode: 'fork_variant',
      rebindPaperItemId: slotId,
      stemLatex: '变式单调版本题',
    });
    expect(forkRes.statusCode).toBe(200);
    const afterForkPaper = await env.db.get('papers', paperId);
    const afterForkPq = await env.db.get('paperQuestions', slotId);
    const afterForkPi = await env.db.get('paperItems', slotId);
    expect(Date.parse(afterForkPaper!.updatedAt)).toBeGreaterThan(Date.parse(futureForkPaperStamp));
    expect(Date.parse(afterForkPq!.updatedAt)).toBeGreaterThan(Date.parse(futureForkSlotStamp));
    expect(Date.parse(afterForkPi!.updatedAt)).toBeGreaterThan(Date.parse(futureForkSlotStamp));

    expect(
      (
        await env.t1(
          'DELETE',
          `/papers/${paperId}?expectedUpdatedAt=${encodeURIComponent(futureForkPaperStamp)}`,
        )
      ).statusCode,
    ).toBe(412);
    expect(
      (
        await env.t1(
          'DELETE',
          `/paper-questions/${slotId}?expectedUpdatedAt=${encodeURIComponent(futureForkSlotStamp)}`,
        )
      ).statusCode,
    ).toBe(412);
  });
});
