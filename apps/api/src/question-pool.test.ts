import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('Item #67 PR1: Question Pool & Zero-Copy Assembly API', () => {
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
});
