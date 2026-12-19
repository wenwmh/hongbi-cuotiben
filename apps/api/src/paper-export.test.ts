import { randomUUID } from 'node:crypto';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { PgRepositories } from '@hongbi/db';
import { hashPassword, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { PaperQuestion, QuestionPart } from '@hongbi/schema';
import { buildApi } from './index.js';
import { renderPaperFullLatex, renderPaperMarkdown } from './questions.js';

function readZipEntries(buf: Buffer): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    out[name] = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    offset = dataStart + compSize;
  }
  return out;
}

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

// 合法 1x1 无损 WebP（可被 sharp 真实解码转码为 PNG）
const WEBP_1X1 = Buffer.from(
  'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'base64',
);

const PNG_A = makePng(64, 64, 80);
const PNG_B = makePng(64, 64, 130);
const PNG_C = makePng(64, 64, 180);
const PNG_STEM = makePng(240, 80, 210);

const ORIGIN = 'https://hongbi.test';
const appsToClose: Array<Awaited<ReturnType<typeof buildApi>>> = [];
const pgDbsToClose: PgRepositories[] = [];

afterEach(async () => {
  while (appsToClose.length) {
    await appsToClose.pop()!.close();
  }
  while (pgDbsToClose.length) {
    await pgDbsToClose.pop()!.close();
  }
});

async function setupEnv(usePg = false) {
  let db: MemoryRepositories | PgRepositories;
  if (usePg) {
    const url = process.env.TEST_DATABASE_URL!;
    await migrate(url);
    const pgDb = pgFromEnv({ DATABASE_URL: url });
    pgDbsToClose.push(pgDb);
    db = pgDb;
  } else {
    db = new MemoryRepositories();
  }

  const at = now();
  const storage = new Map<string, Buffer>();
  const py = new PyToolsClient('http://127.0.0.1:1');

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

  const suffix = randomUUID().slice(0, 8);
  const pwHash = await hashPassword('Password123456!');
  const teacher1 = await db.put('users', {
    id: randomUUID(),
    username: `exp_t1_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const teacher2 = await db.put('users', {
    id: randomUUID(),
    username: `exp_t2_${suffix}`,
    role: 'teacher',
    prefs: { locale: 'zh-CN', embeddingMode: 'local' },
    passwordHash: pwHash,
    createdAt: at,
  });
  const student1 = await db.put('users', {
    id: randomUUID(),
    username: `exp_s1_${suffix}`,
    role: 'student',
    prefs: { locale: 'zh-CN' },
    passwordHash: pwHash,
    createdAt: at,
  });

  const app = await buildApi({
    workflow,
    dispatcher: { enqueue: async () => {} },
    box: new SecretBox('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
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
    const raw = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie'][0]
      : String(res.headers['set-cookie'] ?? '');
    return raw.split(';')[0];
  }

  const t1Cookie = await loginAs(teacher1.username);
  const t2Cookie = await loginAs(teacher2.username);
  const s1Cookie = await loginAs(student1.username);

  return {
    db,
    storage,
    app,
    at,
    teacher1,
    teacher2,
    student1,
    t1Cookie,
    t2Cookie,
    s1Cookie,
  };
}

function makeBasePq(
  overrides: Partial<PaperQuestion> & { id: string; paperId: string; ownerId: string; orderIndex: number; no: string },
): PaperQuestion {
  const at = now();
  return {
    questionId: null,
    kind: 'written',
    maxScore: 5,
    stemLatex: `题干 ${overrides.no}`,
    optionsJson: [],
    structuredOptions: [],
    optionLayout: 'auto',
    parts: [],
    answerLatex: '',
    analysisLatex: '',
    answerSource: 'official',
    figureKind: 'none',
    diagramSpec: null,
    figureSvg: null,
    figureTikz: null,
    figureCaption: null,
    figureImageKey: null,
    figureMode: 'auto',
    knowledgePoints: [],
    rubric: [],
    normalizedText: '',
    embedding: null,
    embeddingSpace: '',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

describe('Issue #72 P0: 未重绘保留原图 ZIP 打包 + 卷末换页答案解析 + 缺图预检与权限守卫', () => {
  it('图形四选项未重绘（含 .webp 原图）+ 重绘不完整回退 + in_stem_figure 整块保留（tex_zip 与 md_zip）', async () => {
    const env = await setupEnv(false);
    const paperId = randomUUID();
    await env.db.put('papers', {
      id: paperId,
      ownerId: env.teacher1.id,
      title: '八年级对称图形专项卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [],
      pageCount: 2,
      status: 'done',
      fullLatex: '',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const keyA = `papers/${paperId}/optA.png`;
    const keyB = `papers/${paperId}/optB.png`;
    const keyC = `papers/${paperId}/optC.png`;
    const keyD = `papers/${paperId}/optD.webp`;
    const keyStem4 = `papers/${paperId}/in_stem.png`;
    env.storage.set(keyA, PNG_A);
    env.storage.set(keyB, PNG_B);
    env.storage.set(keyC, PNG_C);
    env.storage.set(keyD, WEBP_1X1);
    env.storage.set(keyStem4, PNG_STEM);

    // Q1: 仅含 4 张选项原图（含 .webp）且无任何 AI 重绘（故意乱序存放 D,B,A,C 验证导出按 A->D 归序）
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 0,
        no: '1',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '下列四个图标中，是轴对称图形的是（ ）',
        optionLayout: 'inline-4',
        structuredOptions: [
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: keyD },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: keyB },
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: keyA },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: keyC },
        ],
        answerLatex: 'B',
        analysisLatex: '图标 B 沿竖直中轴线对折完全重合。',
        figureKind: 'illustration',
      }),
    );

    // Q2: 4 选项重绘不完整（仅 A 有 SVG，B/C/D 未重绘）-> 全部回退使用原图，绝不丢图不错位
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 1,
        no: '2',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '下列图形中是中心对称图形的是（ ）',
        optionLayout: 'grid-2',
        structuredOptions: [
          {
            key: 'A',
            contentLatex: '',
            figureSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="10"/></svg>',
            figureImageKey: keyA,
          },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: keyB },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: keyC },
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: keyD },
        ],
        answerLatex: 'D',
        analysisLatex: '选项 D 绕中心旋转 180 度与自身重合。',
        figureKind: 'geometry',
      }),
    );

    // Q3: in_stem_figure（4 个选项共用一张图）-> 整块保留原图，不出现空壳 A/B/C/D
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 2,
        no: '3',
        kind: 'choice',
        maxScore: 3,
        stemLatex: '观察下图中的四个标志，其中既是轴对称又是中心对称的是（ ）',
        optionLayout: 'in_stem_figure',
        structuredOptions: [
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: null },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: null },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: null },
        ],
        figureImageKey: keyStem4,
        figureKind: 'illustration',
        answerLatex: 'A',
        analysisLatex: '图中 A 满足双重对称性。',
      }),
    );

    // 1. 预检：所有题目原图齐全，应 0 缺失且推荐打包 ZIP
    const preflightRes = await env.app.inject({
      method: 'GET',
      url: `/api/papers/${paperId}/export-preflight`,
      headers: { cookie: env.t1Cookie },
    });
    expect(preflightRes.statusCode).toBe(200);
    const preflight = preflightRes.json();
    expect(preflight.missingCount).toBe(0);
    expect(preflight.hasRasterFigures).toBe(true);
    expect(preflight.recommendedTexFormat).toBe('tex_zip');
    expect(preflight.recommendedMdFormat).toBe('md_zip');

    // 2. 导出 tex_zip：包含 paper.tex + figures/，WebP 自动转码 PNG，4 列 0.21\textwidth / 2x2 0.42\textwidth，答案移至卷末 \clearpage 后
    const texZipRes = await env.app.inject({
      method: 'GET',
      url: `/api/papers/${paperId}/export?format=tex_zip`,
      headers: { cookie: env.t1Cookie },
    });
    expect(texZipRes.statusCode).toBe(200);
    expect(texZipRes.headers['content-type']).toContain('application/zip');
    const texEntries = readZipEntries(texZipRes.rawPayload);
    expect(texEntries['paper.tex']).toBeDefined();

    const figureNames = Object.keys(texEntries).filter((k) => k.startsWith('figures/'));
    // 5 份去重栅格原图（keyA, keyB, keyC, keyD->transcoded png, keyStem4）
    expect(figureNames.length).toBe(5);
    expect(figureNames.every((f) => f.endsWith('.png') || f.endsWith('.jpg'))).toBe(true);
    expect(figureNames.some((f) => f.endsWith('.webp'))).toBe(false);
    // 验证转码后的所有图片均为合法 PNG/JPEG 魔数
    for (const f of figureNames) {
      const b = texEntries[f];
      const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
      const isJpg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
      expect(isPng || isJpg).toBe(true);
    }

    const paperTexContent = texEntries['paper.tex'].toString('utf8');
    expect(paperTexContent).toContain('\\usepackage{graphicx}');
    expect(paperTexContent).toContain('\\xeCJKDeclareCharClass{CJK}{"2460 -> "2473}');

    const [questionsPart, answersPart] = paperTexContent.split('\\clearpage');
    expect(answersPart).toBeDefined();
    expect(answersPart).toContain('\\section*{参考答案与解析}');
    // 试题区绝对不能出现答案或解析
    expect(questionsPart).not.toContain('参考答案');
    expect(questionsPart).not.toContain('解析：');
    expect(questionsPart).not.toContain('沿竖直中轴线对折');

    // 验证 Q1 四个选项按 A->B->C->D 顺序出现，minipage 占 0.22\textwidth 且内图按 0.95\linewidth 渲染（杜绝二次缩小）
    const q1Block = questionsPart.slice(
      questionsPart.indexOf('\\paragraph{1}'),
      questionsPart.indexOf('\\paragraph{2}'),
    );
    const idxA = q1Block.indexOf('\\textbf{A.}');
    const idxB = q1Block.indexOf('\\textbf{B.}');
    const idxC = q1Block.indexOf('\\textbf{C.}');
    const idxD = q1Block.indexOf('\\textbf{D.}');
    expect(idxA).toBeGreaterThan(-1);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);
    expect(idxD).toBeGreaterThan(idxC);
    expect(q1Block.match(/\\begin\{minipage\}\[t\]\{0\.22\\textwidth\}/g)).toHaveLength(4);
    const q1Imgs = [...q1Block.matchAll(/\\includegraphics\[width=0\.95\\linewidth,height=2\.8cm,keepaspectratio\]\{(figures\/[^}]+)\}/g)];
    expect(q1Imgs).toHaveLength(4);
    for (const m of q1Imgs) {
      expect(texEntries[m[1]]).toBeDefined();
    }

    // 验证 Q2 grid-2 使用 0.45\textwidth minipage + 内图 0.95\linewidth，且 4 选项均有原图
    const q2Block = questionsPart.slice(
      questionsPart.indexOf('\\paragraph{2}'),
      questionsPart.indexOf('\\paragraph{3}'),
    );
    expect(q2Block.match(/\\begin\{minipage\}\[t\]\{0\.45\\textwidth\}/g)).toHaveLength(4);
    const q2Imgs = [...q2Block.matchAll(/\\includegraphics\[width=0\.95\\linewidth,height=3\.8cm,keepaspectratio\]\{(figures\/[^}]+)\}/g)];
    expect(q2Imgs).toHaveLength(4);

    // 验证 Q3 in_stem_figure 保留整块原图且无空壳选项
    const q3Block = questionsPart.slice(questionsPart.indexOf('\\paragraph{3}'));
    expect(q3Block).toMatch(/\\includegraphics\[width=0\.85\\textwidth[^\]]*\]\{figures\/[^}]+\}/);
    expect(q3Block).not.toContain('\\textbf{A.}');

    // 3. 导出 md_zip：包含 paper.md + figures/ 相对路径引用
    const mdZipRes = await env.app.inject({
      method: 'GET',
      url: `/api/papers/${paperId}/export?format=md_zip`,
      headers: { cookie: env.t1Cookie },
    });
    expect(mdZipRes.statusCode).toBe(200);
    const mdEntries = readZipEntries(mdZipRes.rawPayload);
    expect(mdEntries['paper.md']).toBeDefined();
    const mdContent = mdEntries['paper.md'].toString('utf8');
    const [mdQPart, mdAPart] = mdContent.split('## 参考答案与解析');
    expect(mdAPart).toBeDefined();
    expect(mdQPart).not.toContain('参考答案');
    expect(mdQPart).not.toContain('解析：');
    const mdImgMatches = [...mdQPart.matchAll(/!\[[^\]]*\]\((figures\/[^)]+)\)/g)];
    // Q1(4) + Q2(4) + Q3(1) = 9 处引用
    expect(mdImgMatches).toHaveLength(9);
    for (const m of mdImgMatches) {
      expect(mdEntries[m[1]]).toBeDefined();
    }
  });

  it('25 题 / 39 组答案与细级小问编号回归测试：零重复小问、试题区零答案解析、换页卷末严格对齐', () => {
    const paperId = randomUUID();
    const ownerId = randomUUID();
    const questions: PaperQuestion[] = [];
    const expectedHeadings: string[] = [];

    // Q1 - Q18: 18 道普通题（18 组答案）
    for (let i = 1; i <= 18; i++) {
      questions.push(
        makeBasePq({
          id: `pq-${i}`,
          paperId,
          ownerId,
          orderIndex: i - 1,
          no: String(i),
          kind: i <= 10 ? 'choice' : i <= 15 ? 'fill' : 'written',
          stemLatex: `普通题 ${i} 题干内容 $x + ${i}$`,
          optionsJson: i <= 10 ? ['A. 1', 'B. 2', 'C. 3', 'D. 4'] : [],
          answerLatex: `ANS_Q${i}`,
          analysisLatex: `ANA_Q${i}`,
        }),
      );
      expectedHeadings.push(`第 ${i} 题`);
    }

    // Q19 - Q22: 4 道一级复合题，每题 (1)(2) 共 8 组答案；其中 Q19 模拟历史旧数据 stemLatex 已混入小问文本，验证自动去重
    for (let i = 19; i <= 22; i++) {
      const p1: QuestionPart = {
        id: `p-${i}-1`,
        partNo: '(1)',
        kind: 'written',
        maxScore: 4,
        stemLatex: `唯一小问${i}_1_求证平行`,
        structuredOptions: [],
        optionLayout: 'auto',
        answerLatex: `ANS_Q${i}_P1`,
        analysisLatex: `ANA_Q${i}_P1`,
        rubric: [],
        figureSvg: null,
        figureImageKey: null,
      };
      const p2: QuestionPart = {
        id: `p-${i}-2`,
        partNo: '(2)',
        kind: 'written',
        maxScore: 6,
        stemLatex: `唯一小问${i}_2_求面积值`,
        structuredOptions: [],
        optionLayout: 'auto',
        answerLatex: `ANS_Q${i}_P2`,
        analysisLatex: `ANA_Q${i}_P2`,
        rubric: [],
        figureSvg: null,
        figureImageKey: null,
      };
      const legacyDupStem =
        i === 19
          ? `已知复合题 19 公共条件。\n\n(1) [4分] 唯一小问19_1_求证平行\n\n(2) [6分] 唯一小问19_2_求面积值`
          : `已知复合题 ${i} 公共条件。`;
      questions.push(
        makeBasePq({
          id: `pq-${i}`,
          paperId,
          ownerId,
          orderIndex: i - 1,
          no: String(i),
          kind: 'written',
          maxScore: 10,
          stemLatex: legacyDupStem,
          parts: [p1, p2],
          // 模拟母题存在与小问重复的拼接答案，验证不重复输出
          answerLatex: `(1) ANS_Q${i}_P1；(2) ANS_Q${i}_P2`,
          analysisLatex: '',
        }),
      );
      expectedHeadings.push(`第 ${i} 题 (1)`, `第 ${i} 题 (2)`);
    }

    // Q23: 3 个一级小问 (1)(2)(3) -> 3 组答案
    questions.push(
      makeBasePq({
        id: 'pq-23',
        paperId,
        ownerId,
        orderIndex: 22,
        no: '23',
        kind: 'written',
        maxScore: 12,
        stemLatex: '已知抛物线 $y = ax^2 + bx + c$。',
        parts: ['(1)', '(2)', '(3)'].map((pno, idx) => ({
          id: `p-23-${idx + 1}`,
          partNo: pno,
          kind: 'written',
          maxScore: 4,
          stemLatex: `唯一小问23_${idx + 1}_解析式推导`,
          structuredOptions: [],
          optionLayout: 'auto',
          answerLatex: `ANS_Q23_P${idx + 1}`,
          analysisLatex: `ANA_Q23_P${idx + 1}`,
          rubric: [],
          figureSvg: null,
          figureImageKey: null,
        })),
      }),
    );
    expectedHeadings.push('第 23 题 (1)', '第 23 题 (2)', '第 23 题 (3)');

    // Q24 - Q25: 2 道压轴嵌套细级小问题，每题 5 组 (1)① (1)② (1)③ (2)① (2)② -> 共 10 组答案
    const fineNos = ['(1)①', '(1)②', '(1)③', '(2)①', '(2)②'];
    for (const qNum of [24, 25]) {
      questions.push(
        makeBasePq({
          id: `pq-${qNum}`,
          paperId,
          ownerId,
          orderIndex: qNum - 1,
          no: String(qNum),
          kind: 'written',
          maxScore: 14,
          stemLatex: `综合压轴题 ${qNum} 公共题干。`,
          parts: fineNos.map((pno, idx) => ({
            id: `p-${qNum}-${idx + 1}`,
            partNo: pno,
            kind: 'written',
            maxScore: idx < 3 ? 2 : 4,
            stemLatex: `唯一压轴小问${qNum}_${idx + 1}_探究`,
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: `ANS_Q${qNum}_${pno}`,
            analysisLatex: `ANA_Q${qNum}_${pno}`,
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          })),
        }),
      );
      for (const pno of fineNos) {
        expectedHeadings.push(`第 ${qNum} 题 ${pno}`);
      }
    }

    expect(questions).toHaveLength(25);
    expect(expectedHeadings).toHaveLength(39);

    // 验证 LaTeX 导出
    const tex = renderPaperFullLatex('25题压轴回归卷', questions);
    const texSplit = tex.split('\\clearpage');
    expect(texSplit).toHaveLength(2);
    const [texBody, texAns] = texSplit;

    // 试题区零答案、零解析字样
    expect(texBody).not.toContain('答案');
    expect(texBody).not.toContain('解析：');
    expect(texBody).not.toContain('ANS_Q');
    expect(texBody).not.toContain('ANA_Q');

    // 每个小问正文仅出现 1 次（含历史重复数据 Q19）
    expect(texBody.match(/唯一小问19_1_求证平行/g)).toHaveLength(1);
    expect(texBody.match(/唯一小问19_2_求面积值/g)).toHaveLength(1);
    expect(texBody.match(/唯一压轴小问25_1_探究/g)).toHaveLength(1);
    expect(texBody).toContain('(1)①');
    expect(texBody).not.toContain('((1)①)');

    // 卷末答案区严格包含 39 组，按原序一一对应
    expect(texAns).toContain('\\section*{参考答案与解析}');
    const texAnsHeadings = [...texAns.matchAll(/\\paragraph\{([^}]+)\}/g)].map((m) => m[1]);
    expect(texAnsHeadings).toEqual(expectedHeadings);
    expect(texAns).toContain('ANS_Q25_(1)①');
    expect(texAns).toContain('ANA_Q25_(2)②');

    // 验证 Markdown 导出
    const md = renderPaperMarkdown('25题压轴回归卷', questions);
    const mdSplit = md.split('## 参考答案与解析');
    expect(mdSplit).toHaveLength(2);
    const [mdBody, mdAns] = mdSplit;
    expect(mdBody).toContain('page-break-before: always');
    expect(mdBody).not.toContain('答案');
    expect(mdBody).not.toContain('解析：');
    expect(mdBody.match(/唯一小问19_1_求证平行/g)).toHaveLength(1);
    const mdAnsHeadings = [...mdAns.matchAll(/^### (.+)$/gm)].map((m) => m[1].trim());
    expect(mdAnsHeadings).toEqual(expectedHeadings);
  });

  it('缺图预检精准报题号 + 权限矩阵（学生/跨教师 403）+ showAnswers=false 零泄题 + 服务端错题练习卷导出', async () => {
    const env = await setupEnv(false);
    const paperId = randomUUID();
    await env.db.put('papers', {
      id: paperId,
      ownerId: env.teacher1.id,
      title: '预检与权限测试卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [],
      pageCount: 1,
      status: 'done',
      fullLatex: '',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const optImgKey = `papers/${paperId}/opt_ok.png`;
    env.storage.set(optImgKey, PNG_A);

    // Q1: 缺少题干原图（figureKind='geometry' 且无图）且包含母题与小问 rubric（验证 showAnswers=false 彻底剥离）
    const pq1 = await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 0,
        no: '1',
        kind: 'written',
        stemLatex: '如图，在三角形 $ABC$ 中求边长。',
        figureKind: 'geometry',
        answerLatex: 'SECRET_ANSWER_1',
        analysisLatex: 'SECRET_ANALYSIS_1',
        rubric: [{ id: 'r-parent', step: 'SECRET_RUBRIC_PARENT', points: 5, rule: 'SECRET_RUBRIC_RULE' }],
        parts: [
          {
            id: 'p-secret-1',
            partNo: '(1)',
            kind: 'written',
            maxScore: 5,
            stemLatex: '求证 $AB=AC$。',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: 'SECRET_PART_ANSWER',
            analysisLatex: 'SECRET_PART_ANALYSIS',
            rubric: [{ id: 'r-part', step: 'SECRET_RUBRIC_PART', points: 5, rule: '' }],
            figureSvg: null,
            figureImageKey: null,
          },
        ],
      }),
    );

    // Q2: 图形四选项缺少选项 C 配图
    const pq2 = await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 1,
        no: '2',
        kind: 'choice',
        stemLatex: '下列图标中正确的是（ ）',
        optionLayout: 'inline-4',
        structuredOptions: [
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: optImgKey },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: optImgKey },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: null },
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: optImgKey },
        ],
        figureKind: 'illustration',
        answerLatex: 'SECRET_ANSWER_2',
        analysisLatex: 'SECRET_ANALYSIS_2',
      }),
    );

    // 1. 缺图预检：准确检出第 1 题缺题干图、第 2 题缺选项 C 配图
    const pfRes = await env.app.inject({
      method: 'GET',
      url: `/api/papers/${paperId}/export-preflight`,
      headers: { cookie: env.t1Cookie },
    });
    expect(pfRes.statusCode).toBe(200);
    const pf = pfRes.json();
    expect(pf.missingCount).toBe(2);
    expect(pf.issues[0]).toMatchObject({
      paperQuestionId: pq1.id,
      no: '1',
      target: 'stem',
    });
    expect(pf.issues[1]).toMatchObject({
      paperQuestionId: pq2.id,
      no: '2',
      target: 'option',
      optionKey: 'C',
    });

    // 2. showAnswers=false 零答案零解析泄漏（覆盖 tex / md / json / tex_zip / md_zip）
    for (const fmt of ['tex', 'md', 'json', 'tex_zip', 'md_zip'] as const) {
      const res = await env.app.inject({
        method: 'GET',
        url: `/api/papers/${paperId}/export?format=${fmt}&showAnswers=false`,
        headers: { cookie: env.t1Cookie },
      });
      expect(res.statusCode).toBe(200);
      const textToInspect =
        fmt === 'tex_zip'
          ? readZipEntries(res.rawPayload)['paper.tex'].toString('utf8')
          : fmt === 'md_zip'
            ? readZipEntries(res.rawPayload)['paper.md'].toString('utf8')
            : res.body;
      expect(textToInspect).not.toContain('SECRET_ANSWER_1');
      expect(textToInspect).not.toContain('SECRET_ANALYSIS_1');
      expect(textToInspect).not.toContain('SECRET_ANSWER_2');
      expect(textToInspect).not.toContain('SECRET_PART_ANSWER');
      expect(textToInspect).not.toContain('SECRET_PART_ANALYSIS');
      expect(textToInspect).not.toContain('SECRET_RUBRIC_PARENT');
      expect(textToInspect).not.toContain('SECRET_RUBRIC_RULE');
      expect(textToInspect).not.toContain('SECRET_RUBRIC_PART');
      expect(textToInspect).not.toContain('参考答案与解析');
      if (fmt === 'json') {
        const parsed = res.json();
        expect(parsed.questions[0].rubric).toEqual([]);
        expect(parsed.questions[0].answerSource).toBe('none');
        expect(parsed.questions[0].parts[0].rubric).toEqual([]);
      }
    }

    // 3. 错题练习卷导出 POST /api/exports/worksheet（带完整选项、原图、卷末答案，且 includeAnswers=false 零泄题）
    const mistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '对称图标易错题',
      stemLatex: pq2.stemLatex,
      studentWrongLatex: '选了 A',
      analysisLatex: 'SECRET_MISTAKE_ANALYSIS',
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      topicIds: [],
      favorite: false,
      mastered: false,
      paperQuestionId: pq2.id,
      questionId: null,
      questionResultId: null,
      attemptCount: 1,
      historyResultIds: [],
      corrections: [],
      similarItems: [],
      normalizedText: '图标',
      embedding: null,
      embeddingSpace: '',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const wsWithAns = await env.app.inject({
      method: 'POST',
      url: '/api/exports/worksheet',
      headers: { cookie: env.t1Cookie, origin: ORIGIN },
      payload: {
        title: '高一错题练习卷',
        format: 'tex_zip',
        includeAnswers: true,
        mistakeIds: [mistake.id],
      },
    });
    expect(wsWithAns.statusCode).toBe(200);
    const wsEntries = readZipEntries(wsWithAns.rawPayload);
    const wsTex = wsEntries['worksheet.tex'].toString('utf8');
    expect(wsTex).toContain('\\usepackage{graphicx}');
    expect(wsTex).toContain('\\clearpage');
    expect(wsTex).toContain('\\section*{参考答案与解析}');
    expect(wsTex.split('\\clearpage')[0]).not.toContain('SECRET_MISTAKE_ANALYSIS');
    expect(wsTex.split('\\clearpage')[1]).toContain('SECRET_MISTAKE_ANALYSIS');
    expect(wsTex.split('\\clearpage')[1]).toContain('选了 A');

    const wsNoAns = await env.app.inject({
      method: 'POST',
      url: '/api/exports/worksheet',
      headers: { cookie: env.t1Cookie, origin: ORIGIN },
      payload: {
        title: '高一错题练习卷',
        format: 'md_zip',
        includeAnswers: false,
        mistakeIds: [mistake.id],
      },
    });
    expect(wsNoAns.statusCode).toBe(200);
    const wsNoAnsMd = readZipEntries(wsNoAns.rawPayload)['worksheet.md'].toString('utf8');
    expect(wsNoAnsMd).not.toContain('SECRET_MISTAKE_ANALYSIS');
    expect(wsNoAnsMd).not.toContain('SECRET_ANSWER_2');
    expect(wsNoAnsMd).not.toContain('选了 A');
    expect(wsNoAnsMd).not.toContain('参考答案与解析');

    // 4. 权限矩阵：学生 & 跨教师均返回 403
    for (const badCookie of [env.s1Cookie, env.t2Cookie]) {
      expect(
        (
          await env.app.inject({
            method: 'GET',
            url: `/api/papers/${paperId}/export?format=tex_zip`,
            headers: { cookie: badCookie },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await env.app.inject({
            method: 'GET',
            url: `/api/papers/${paperId}/export-preflight`,
            headers: { cookie: badCookie },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await env.app.inject({
            method: 'POST',
            url: '/api/exports/worksheet',
            headers: { cookie: badCookie, origin: ORIGIN },
            payload: {
              title: '越权尝试',
              format: 'tex_zip',
              includeAnswers: true,
              mistakeIds: [mistake.id],
            },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  const pgEnabled = Boolean(process.env.TEST_DATABASE_URL);
  it.skipIf(!pgEnabled)(
    'PG16 实库端到端：整卷 ZIP 打包、缺图预检、跨教师 403 与 questionResultIds 错题卷导出',
    async () => {
      const env = await setupEnv(true);
      const paperId = randomUUID();
      await env.db.put('papers', {
        id: paperId,
        ownerId: env.teacher1.id,
        title: 'PG16期中压轴卷',
        subject: '数学',
        sourceKind: 'library',
        sourceFiles: [],
        pageCount: 1,
        status: 'done',
        fullLatex: '',
        createdAt: env.at,
        updatedAt: env.at,
      });

      const webpKey = `papers/${paperId}/pg_opt_d.webp`;
      const pngKey = `papers/${paperId}/pg_opt_a.png`;
      env.storage.set(webpKey, WEBP_1X1);
      env.storage.set(pngKey, PNG_A);

      const pq = await env.db.put(
        'paperQuestions',
        makeBasePq({
          id: randomUUID(),
          paperId,
          ownerId: env.teacher1.id,
          orderIndex: 0,
          no: '1',
          kind: 'choice',
          stemLatex: '下列四个图案中是轴对称图形的是（ ）',
          optionLayout: 'inline-4',
          structuredOptions: [
            { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: pngKey },
            { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: pngKey },
            { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: pngKey },
            { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: webpKey },
          ],
          figureKind: 'illustration',
          answerLatex: 'D',
          analysisLatex: 'PG16解析验证',
        }),
      );

      // 构造批次、答卷与 questionResult，验证 questionResultIds 错题卷导出与防 IDOR
      const batch = await env.db.put('batches', {
        id: randomUUID(),
        ownerId: env.teacher1.id,
        title: 'PG16一模批次',
        paperId,
        createdAt: env.at,
      });
      const sub = await env.db.put('submissions', {
        id: randomUUID(),
        batchId: batch.id,
        label: '张同学',
        sourceFiles: [{ key: pngKey, mime: 'image/png', name: 'sub.png', bytes: PNG_A.length }],
        status: 'done',
        pageCount: 1,
        createdAt: env.at,
        updatedAt: env.at,
      });
      const qr = await env.db.put('questionResults', {
        id: randomUUID(),
        submissionId: sub.id,
        paperQuestionId: pq.id,
        questionNo: '1',
        orderIndex: 0,
        page: 1,
        status: 'ok',
        verdict: 'wrong',
        score: 0,
        maxScore: 3,
        studentAnswerLatex: 'A',
        studentSteps: [],
        comment: '漏判对称轴',
        stepScores: [],
        updatedAt: env.at,
      });

      const pfRes = await env.app.inject({
        method: 'GET',
        url: `/api/papers/${paperId}/export-preflight`,
        headers: { cookie: env.t1Cookie },
      });
      expect(pfRes.statusCode).toBe(200);
      expect(pfRes.json().missingCount).toBe(0);

      const zipRes = await env.app.inject({
        method: 'GET',
        url: `/api/papers/${paperId}/export?format=tex_zip`,
        headers: { cookie: env.t1Cookie },
      });
      expect(zipRes.statusCode).toBe(200);
      const entries = readZipEntries(zipRes.rawPayload);
      expect(entries['paper.tex'].toString('utf8')).toContain('\\clearpage');
      expect(Object.keys(entries).some((k) => k.endsWith('.webp'))).toBe(false);

      const wsRes = await env.app.inject({
        method: 'POST',
        url: '/api/exports/worksheet',
        headers: { cookie: env.t1Cookie, origin: ORIGIN },
        payload: {
          title: '张同学巩固卷',
          format: 'tex_zip',
          includeAnswers: true,
          questionResultIds: [qr.id],
        },
      });
      expect(wsRes.statusCode).toBe(200);
      const wsTex = readZipEntries(wsRes.rawPayload)['worksheet.tex'].toString('utf8');
      expect(wsTex).toContain('PG16解析验证');
      expect(wsTex).toContain('\\clearpage');

      // 跨教师越权导出 questionResultIds -> 403
      const idorRes = await env.app.inject({
        method: 'POST',
        url: '/api/exports/worksheet',
        headers: { cookie: env.t2Cookie, origin: ORIGIN },
        payload: {
          title: '越权巩固卷',
          format: 'tex_zip',
          includeAnswers: true,
          questionResultIds: [qr.id],
        },
      });
      expect(idorRes.statusCode).toBe(403);
    },
  );

  it('对抗审查全量回归：NFKC/短数字/中文标点去重、预检零误报与共存漏报、防跨生串味、槽位重绑隔离、损坏图降级与边界校验', async () => {
    const env = await setupEnv(false);

    // 1. 去重回归：中文标点无空格紧接（1）、(1)① NFKC、短数字答案 (1) 1；(2) 2、答：前缀
    const dedupPaperId = randomUUID();
    const dedupQs: PaperQuestion[] = [
      makeBasePq({
        id: 'pq-dedup-1',
        paperId: dedupPaperId,
        ownerId: env.teacher1.id,
        orderIndex: 0,
        no: '24',
        stemLatex: '已知抛物线 $y=ax^2+bx+c$ 过点 $A(1,0)$。（1）求解析式；（2）求顶点坐标。',
        parts: [
          {
            id: 'd1-1',
            partNo: '(1)',
            kind: 'written',
            maxScore: 4,
            stemLatex: '求解析式；',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: '1',
            analysisLatex: '代入得 1',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
          {
            id: 'd1-2',
            partNo: '(2)',
            kind: 'written',
            maxScore: 4,
            stemLatex: '求顶点坐标。',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: '2',
            analysisLatex: '配方得 2',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
        ],
        answerLatex: '答：(1) 1；(2) 2',
        analysisLatex: '',
      }),
      makeBasePq({
        id: 'pq-dedup-2',
        paperId: dedupPaperId,
        ownerId: env.teacher1.id,
        orderIndex: 1,
        no: '25',
        stemLatex: '综合探究题干。',
        parts: [
          {
            id: 'd2-1',
            partNo: '(1)①',
            kind: 'written',
            maxScore: 2,
            stemLatex: '第一细问',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: 'A',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
          {
            id: 'd2-2',
            partNo: '(1)②',
            kind: 'written',
            maxScore: 2,
            stemLatex: '第二细问',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: 'B',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
          {
            id: 'd2-3',
            partNo: '(1)③',
            kind: 'written',
            maxScore: 2,
            stemLatex: '第三细问',
            structuredOptions: [],
            optionLayout: 'auto',
            answerLatex: 'C',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
        ],
        answerLatex: '(1)① A；(1)② B；(1)③ C',
        analysisLatex: '',
      }),
    ];
    const dedupTex = renderPaperFullLatex('去重回归卷', dedupQs);
    const [dedupQPart, dedupAPart] = dedupTex.split('\\clearpage');
    expect(dedupQPart.match(/求解析式；/g)).toHaveLength(1);
    expect(dedupQPart.match(/求顶点坐标。/g)).toHaveLength(1);
    const dedupHeadings = [...dedupAPart.matchAll(/\\paragraph\{([^}]+)\}/g)].map((m) => m[1]);
    expect(dedupHeadings).toEqual([
      '第 24 题 (1)',
      '第 24 题 (2)',
      '第 25 题 (1)①',
      '第 25 题 (1)②',
      '第 25 题 (1)③',
    ]);

    // 2. 预检精准度 + 题干图排在选项前 + figureMode='image' 覆盖 SVG/TikZ + 损坏图降级 + 复合题小问配图打包
    const paperId = randomUUID();
    await env.db.put('papers', {
      id: paperId,
      ownerId: env.teacher1.id,
      title: '精准预检与边界卷',
      subject: '数学',
      sourceKind: 'library',
      sourceFiles: [],
      pageCount: 2,
      status: 'done',
      fullLatex: '',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const okPngKey = `papers/${paperId}/ok.png`;
    const partPngKey = `papers/${paperId}/part.png`;
    const brokenKey = `papers/${paperId}/broken.png`;
    env.storage.set(okPngKey, PNG_A);
    env.storage.set(partPngKey, PNG_B);
    env.storage.set(brokenKey, Buffer.from('not-an-image-bytes'));

    // 纯文字题（含统计图 / 下列图形 / 函数图象，0 误报）
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 0,
        no: '1',
        kind: 'choice',
        stemLatex: '要反映一周气温变化趋势应选用的统计图是（ ）',
        optionsJson: ['A. 条形统计图', 'B. 折线统计图', 'C. 扇形统计图', 'D. 直方图'],
        figureKind: 'none',
      }),
    );
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 1,
        no: '2',
        kind: 'choice',
        stemLatex: '下列图形中一定是轴对称图形的是（ ）',
        optionsJson: ['A. 三角形', 'B. 平行四边形', 'C. 矩形', 'D. 梯形'],
        figureKind: 'none',
      }),
    );
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 2,
        no: '3',
        kind: 'written',
        stemLatex: '已知二次函数的函数图象经过点 $(1,2)$，求解析式。',
        figureKind: 'none',
      }),
    );
    // 题干图 + 选项图并存：4 个选项有图但题干主图缺失 -> 必须报缺题干原图
    const coExistPq = await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 3,
        no: '4',
        kind: 'choice',
        stemLatex: '如图，该几何体的主视图是（ ）',
        optionLayout: 'inline-4',
        structuredOptions: [
          { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: okPngKey },
          { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: okPngKey },
          { key: 'C', contentLatex: '', figureSvg: null, figureImageKey: okPngKey },
          { key: 'D', contentLatex: '', figureSvg: null, figureImageKey: okPngKey },
        ],
        figureKind: 'geometry',
      }),
    );
    // 复合题：母题有原图 + 小问(1)自带原图与选项图 + 小问(2) 为 in_stem_figure 但无图 -> 小问(2) 必须报缺图
    const compPq = await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 4,
        no: '5',
        kind: 'written',
        stemLatex: '已知矩形 $ABCD$ 如图。',
        figureImageKey: okPngKey,
        figureSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>',
        figureTikz: '\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}',
        figureMode: 'image',
        figureKind: 'geometry',
        parts: [
          {
            id: 'cp-1',
            partNo: '(1)',
            kind: 'choice',
            maxScore: 3,
            stemLatex: '选出正确图形',
            structuredOptions: [
              { key: 'A', contentLatex: '', figureSvg: null, figureImageKey: partPngKey },
              { key: 'B', contentLatex: '', figureSvg: null, figureImageKey: partPngKey },
            ],
            optionLayout: 'grid-2',
            answerLatex: 'A',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: partPngKey,
          },
          {
            id: 'cp-2',
            partNo: '(2)',
            kind: 'choice',
            maxScore: 3,
            stemLatex: '选出对称图案',
            structuredOptions: [],
            optionLayout: 'in_stem_figure',
            answerLatex: 'B',
            analysisLatex: '',
            rubric: [],
            figureSvg: null,
            figureImageKey: null,
          },
        ],
      }),
    );
    // 带题干图与文字选项的选择题 + 损坏图测试（不 500）
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 5,
        no: '6',
        kind: 'choice',
        stemLatex: '如图，求角度值。',
        optionsJson: ['A. 30°', 'B. 45°', 'C. 60°', 'D. 90°'],
        figureImageKey: okPngKey,
        figureKind: 'geometry',
      }),
    );
    await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        orderIndex: 6,
        no: '7',
        kind: 'written',
        stemLatex: '损坏图优雅降级测试',
        figureImageKey: brokenKey,
        figureKind: 'none',
      }),
    );

    const pf = (
      await env.app.inject({
        method: 'GET',
        url: `/api/papers/${paperId}/export-preflight`,
        headers: { cookie: env.t1Cookie },
      })
    ).json();
    const issueNos = pf.issues.map((i: { no: string; target: string; partNo?: string }) => `${i.no}:${i.target}:${i.partNo ?? ''}`);
    // Q1/Q2/Q3 纯文字零误报；Q4 检出缺题干图；Q5(2) 检出缺小问图；Q7 检出损坏原图
    expect(issueNos).not.toContain('1:stem:');
    expect(issueNos).not.toContain('2:stem:');
    expect(issueNos).not.toContain('3:stem:');
    expect(issueNos).toContain('4:stem:');
    expect(issueNos).toContain('5:part:(2)');
    expect(pf.issues.some((i: { paperQuestionId: string }) => i.paperQuestionId === coExistPq.id)).toBe(true);
    expect(pf.issues.some((i: { paperQuestionId: string }) => i.paperQuestionId === compPq.id)).toBe(true);

    // 导出 tex_zip：损坏图不 500；Q5 figureMode='image' 优先使用原图而非 TikZ；Q5(1) 小问图与选项图打包进 figures/；Q6 题干图在选项上方
    const zipRes = await env.app.inject({
      method: 'GET',
      url: `/api/papers/${paperId}/export?format=tex_zip`,
      headers: { cookie: env.t1Cookie },
    });
    expect(zipRes.statusCode).toBe(200);
    const entries = readZipEntries(zipRes.rawPayload);
    const tex = entries['paper.tex'].toString('utf8');
    const q5Tex = tex.slice(tex.indexOf('\\paragraph{5}'), tex.indexOf('\\paragraph{6}'));
    expect(q5Tex).toContain('\\includegraphics');
    expect(q5Tex).not.toContain('\\begin{tikzpicture}');
    expect(q5Tex).toContain('(1)');
    const q6Tex = tex.slice(tex.indexOf('\\paragraph{6}'), tex.indexOf('\\paragraph{7}'));
    expect(q6Tex.indexOf('\\includegraphics')).toBeLessThan(q6Tex.indexOf('A. 30°'));

    // 3. 双学生防串味（questionResultIds）+ 槽位重绑防串题（mistakeIds）+ questionIds 权限/404/>200 边界
    const poolQOrig = await env.db.put('questions', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      poolStatus: 'verified',
      subject: '数学',
      kind: 'written',
      defaultMaxScore: 5,
      stemLatex: '原题干_ORIG',
      optionsJson: [],
      structuredOptions: [],
      optionLayout: 'auto',
      parts: [],
      answerLatex: '原答案_ORIG',
      analysisLatex: '原解析_ORIG',
      answerSource: 'official',
      figureKind: 'none',
      diagramSpec: null,
      figureSvg: null,
      figureTikz: null,
      figureCaption: null,
      figureImageKey: null,
      figureMode: 'auto',
      knowledgePoints: [],
      rubric: [],
      contentFingerprint: 'fp-orig',
      variantOfId: null,
      usageCount: 1,
      normalizedText: '原题干',
      embedding: null,
      embeddingSpace: '',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const poolQOther = await env.db.put('questions', {
      ...poolQOrig,
      id: randomUUID(),
      stemLatex: '被重绑的新题_REBOUND',
      answerLatex: '错误答案_REBOUND',
      contentFingerprint: 'fp-rebound',
    });
    const foreignPoolQ = await env.db.put('questions', {
      ...poolQOrig,
      id: randomUUID(),
      ownerId: env.teacher2.id,
      stemLatex: '教师2私有题',
      contentFingerprint: 'fp-foreign',
    });

    // 重绑槽位：slot.questionId 指向 poolQOther，而 mistake.questionId 指向 poolQOrig
    const reboundSlot = await env.db.put(
      'paperQuestions',
      makeBasePq({
        id: randomUUID(),
        paperId,
        ownerId: env.teacher1.id,
        questionId: poolQOther.id,
        orderIndex: 7,
        no: '8',
        stemLatex: '被重绑的新题_REBOUND',
        answerLatex: '错误答案_REBOUND',
      }),
    );
    const reboundMistake = await env.db.put('mistakes', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '重绑防串题错题',
      stemLatex: '原题干_ORIG',
      studentWrongLatex: 'STUDENT_A_WRONG',
      analysisLatex: '原解析_ORIG',
      figureSvg: null,
      figureImageKey: null,
      figureMode: 'auto',
      topicIds: [],
      favorite: false,
      mastered: false,
      paperQuestionId: reboundSlot.id,
      questionId: poolQOrig.id,
      questionResultId: null,
      attemptCount: 2,
      historyResultIds: [],
      corrections: [],
      similarItems: [],
      normalizedText: '原题干',
      embedding: null,
      embeddingSpace: '',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const reboundWs = await env.app.inject({
      method: 'POST',
      url: '/api/exports/worksheet',
      headers: { cookie: env.t1Cookie, origin: ORIGIN },
      payload: {
        title: '防串题卷',
        format: 'tex',
        includeAnswers: true,
        mistakeIds: [reboundMistake.id],
      },
    });
    expect(reboundWs.statusCode).toBe(200);
    expect(reboundWs.body).toContain('原题干_ORIG');
    expect(reboundWs.body).toContain('原答案_ORIG');
    expect(reboundWs.body).not.toContain('错误答案_REBOUND');

    // 双学生同题：学生 B 未作答，绝不能串味显示教师聚合错题中来自学生 A 的 STUDENT_A_WRONG
    const batch = await env.db.put('batches', {
      id: randomUUID(),
      ownerId: env.teacher1.id,
      title: '双生隔离批次',
      paperId,
      createdAt: env.at,
    });
    const subB = await env.db.put('submissions', {
      id: randomUUID(),
      batchId: batch.id,
      label: '学生B',
      sourceFiles: [{ key: okPngKey, mime: 'image/png', name: 'b.png', bytes: PNG_A.length }],
      status: 'done',
      pageCount: 1,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qrB = await env.db.put('questionResults', {
      id: randomUUID(),
      submissionId: subB.id,
      questionId: poolQOrig.id,
      questionNo: '8',
      orderIndex: 0,
      page: 1,
      status: 'ok',
      verdict: 'blank',
      score: 0,
      maxScore: 5,
      studentAnswerLatex: '',
      studentSteps: [],
      comment: '未作答',
      stepScores: [],
      updatedAt: env.at,
    });

    const subBWs = await env.app.inject({
      method: 'POST',
      url: '/api/exports/worksheet',
      headers: { cookie: env.t1Cookie, origin: ORIGIN },
      payload: {
        title: '学生B错题卷',
        format: 'tex',
        includeAnswers: true,
        questionResultIds: [qrB.id],
      },
    });
    expect(subBWs.statusCode).toBe(200);
    expect(subBWs.body).not.toContain('STUDENT_A_WRONG');

    // questionIds 跨教师 403、混合 [owned, foreign] 403、不存在 404、>200 题 400
    expect(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/exports/worksheet',
          headers: { cookie: env.t1Cookie, origin: ORIGIN },
          payload: { title: '越权', format: 'tex', includeAnswers: false, questionIds: [foreignPoolQ.id] },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/exports/worksheet',
          headers: { cookie: env.t1Cookie, origin: ORIGIN },
          payload: {
            title: '混合越权',
            format: 'tex',
            includeAnswers: false,
            questionIds: [poolQOrig.id, foreignPoolQ.id],
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/exports/worksheet',
          headers: { cookie: env.t1Cookie, origin: ORIGIN },
          payload: { title: '不存在', format: 'tex', includeAnswers: false, questionIds: [randomUUID()] },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/exports/worksheet',
          headers: { cookie: env.t1Cookie, origin: ORIGIN },
          payload: {
            title: '超限',
            format: 'tex',
            includeAnswers: false,
            questionIds: Array.from({ length: 201 }, () => poolQOrig.id),
          },
        })
      ).statusCode,
    ).toBe(400);
  });
});
