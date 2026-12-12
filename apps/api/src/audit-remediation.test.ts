import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import {
  LOCAL_EMBEDDING_SPACE,
  PyToolsClient,
  SecretBox,
  hashPassword,
  localTextEmbedding1536,
  pageKey,
} from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import { contentDispositionAttachment, normalizePublicOrigin } from './context.js';

const ORIGIN = 'https://school.hongbi.test';
const KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const JPEG_MIN = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x11)]);

async function createEnv() {
  const db = new MemoryRepositories();
  const storageMap = new Map<string, Buffer>();
  const storage: Workflow['deps']['storage'] = {
    async put(key: string, data: Buffer) {
      storageMap.set(key, Buffer.from(data));
    },
    async get(key: string) {
      const hit = storageMap.get(key);
      if (!hit) throw new Error('ENOENT: ' + key);
      return hit;
    },
    async delete(key: string) {
      storageMap.delete(key);
    },
  };
  const events = new LocalEvents();
  const box = new SecretBox(KEY_HEX);
  const jobs: Job[] = [];
  let enqueueImpl: (job: Job) => Promise<void> = async (job) => {
    jobs.push(job);
  };
  const capturedAiSystems: string[] = [];
  const annotateCalls: Array<{ mode?: string }> = [];
  const at = now();

  const adminPassHash = await hashPassword('AdminPass12345');
  const teacherPassHash = await hashPassword('TeacherPass12345');

  await db.put('users', {
    id: 'admin-1',
    username: 'admin1',
    role: 'admin',
    passwordHash: adminPassHash,
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: at,
  });
  await db.put('users', {
    id: 'teacher-1',
    username: 'teacher1',
    role: 'teacher',
    passwordHash: teacherPassHash,
    prefs: { locale: 'zh-CN' },
    disabled: false,
    createdAt: at,
  });
  await db.put('providers', {
    id: 'shared-eng-1',
    ownerId: 'admin-1',
    name: '校级共享引擎',
    api: 'openai-completions',
    baseUrl: 'https://8.8.8.8/v1',
    model: 'gpt-4o',
    embeddingModel: null,
    inputCost: 0,
    outputCost: 0,
    shared: true,
    encryptedKey: box.seal('sk-shared', 'shared-eng-1'),
    createdAt: at,
  });

  const py = new PyToolsClient('http://unused');
  vi.spyOn(py, 'annotate').mockImplementation(async (_image, spec) => {
    const mode = JSON.stringify(spec).includes('detail') ? 'detailed' : 'compact';
    annotateCalls.push({ mode });
    return Buffer.from(`%PDF-1.4 MODE:${mode}`);
  });
  vi.spyOn(py, 'merge').mockResolvedValue(Buffer.from('%PDF-1.4\n%merged\n'));

  const wf = new Workflow({
    db,
    storage,
    events,
    py,
    resolveModel: async () => ({
      provider: 'shared-eng-1',
      api: 'openai-completions',
      baseUrl: 'https://8.8.8.8/v1',
      key: 'sk-test',
      model: 'gpt-4o',
      admin: true,
      inputCost: 0,
      outputCost: 0,
    }),
    client: () => async (req) => {
      capturedAiSystems.push(req.system);
      if (req.system.includes('页序识别助手')) {
        return {
          pages: [
            { index: 0, suggestedOrder: 1 },
            { index: 1, suggestedOrder: 2 },
          ],
          note: 'ok',
        };
      }
      return {
        verdict: 'partial',
        summary: '思路方向正确，请再检查移项符号。',
        missingPoints: ['核对移项变号'],
        suggestMastered: false,
      };
    },
  });

  const app = await buildApi({
    workflow: wf,
    dispatcher: {
      enqueue: async (job) => enqueueImpl(job),
    },
    box,
    origin: ORIGIN + '/',
    disableCatalogBackgroundSync: true,
    passwordVerifier: async (pass, hash) => {
      if (pass === 'AdminPass12345' && hash === adminPassHash) return true;
      if (pass === 'TeacherPass12345' && hash === teacherPassHash) return true;
      return pass === 'ClassroomPass123' && hash === 'FAST_HASH';
    },
  });

  const makeReq = (cookie?: string, remoteAddress = '10.88.0.10') => (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: '/api' + path,
      remoteAddress,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
      },
      ...(payload !== undefined ? { payload } : {}),
    });

  const loginAs = async (username: string, password: string, ip = '10.88.0.10') => {
    const res = await makeReq(undefined, ip)('POST', '/auth/login', { username, password });
    expect(res.statusCode).toBe(200);
    const cookie = 'hongbi_session=' + res.cookies[0].value;
    return { res, cookie, req: makeReq(cookie, ip) };
  };

  return {
    db,
    storage,
    storageMap,
    events,
    box,
    wf,
    app,
    jobs,
    at,
    capturedAiSystems,
    annotateCalls,
    setEnqueue: (fn: (job: Job) => Promise<void>) => {
      enqueueImpl = fn;
    },
    makeReq,
    loginAs,
    close: () => app.close(),
  };
}

describe('PR-3 Audit Remediation: Auth, Classroom Rate Limit, Anti-OOM, Privacy & Ops', () => {
  let env: Awaited<ReturnType<typeof createEnv>>;

  beforeEach(async () => {
    env = await createEnv();
  });

  afterEach(async () => {
    await env.close();
  });

  it('1. normalizes PUBLIC_ORIGIN, preserves nginx forwarded headers, and hardens docker-compose.yml', () => {
    expect(normalizePublicOrigin('https://math.school.edu.cn/')).toBe('https://math.school.edu.cn');
    expect(normalizePublicOrigin('https://math.school.edu.cn:8443/app/')).toBe('https://math.school.edu.cn:8443');
    expect(normalizePublicOrigin('   ')).toBeUndefined();
    expect(() => normalizePublicOrigin('not-a-valid-url')).toThrow(/Invalid PUBLIC_ORIGIN/);
    expect(() => normalizePublicOrigin('ftp://math.school.edu.cn')).toThrow(/Invalid PUBLIC_ORIGIN/);

    const repoRoot = resolve(process.cwd());
    const nginx = readFileSync(resolve(repoRoot, 'apps/web/nginx.conf'), 'utf8');
    expect(nginx).toContain('map $http_x_forwarded_proto $proxy_x_forwarded_proto');
    expect(nginx).toContain('proxy_set_header X-Forwarded-Proto $proxy_x_forwarded_proto;');
    expect(nginx).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    expect(nginx).not.toContain('proxy_set_header X-Forwarded-For $remote_addr;');

    const compose = readFileSync(resolve(repoRoot, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('TRUST_PROXY: ${TRUST_PROXY:-172.30.0.0/24}');
    expect(compose).toContain('stop_grace_period: 30s');
    expect(compose).toContain('stop_grace_period: 120s');
    expect(compose).toMatch(/postgres:[\s\S]*?restart:\s*unless-stopped/);
    expect(compose).toMatch(/redis:[\s\S]*?restart:\s*unless-stopped/);
    expect(compose).toMatch(/py-tools:[\s\S]*?restart:\s*unless-stopped/);
  });

  it('2. allows 45 classroom students on the same Wi-Fi IP to register, login, and join class without 429 while still blocking brute-force', async () => {
    const teacher = await env.loginAs('teacher1', 'TeacherPass12345', '10.1.1.1');
    const cls = (await teacher.req('POST', '/classes', { name: '高一（8）班' })).json() as {
      id: string;
      code: string;
    };
    const cls2 = (await teacher.req('POST', '/classes', { name: '高一（9）班' })).json() as {
      id: string;
      code: string;
    };

    const classIp = '192.168.50.100';
    const anon = env.makeReq(undefined, classIp);

    // 45 名学生同 Wi-Fi IP 连续注册进班：全部 201，零 429 误杀
    const studentReqs: Array<ReturnType<typeof env.makeReq>> = [];
    for (let i = 0; i < 45; i++) {
      const reg = await anon('POST', '/auth/register', {
        username: `class_stu_${String(i).padStart(2, '0')}`,
        password: 'ValidPassword1234',
        classCode: cls.code,
      });
      expect(reg.statusCode).toBe(201);
      studentReqs.push(env.makeReq('hongbi_session=' + reg.cookies[0].value, classIp));
    }

    // 45 名学生同 Wi-Fi IP 并发/连续正常登录：全部 200，零 429 误杀
    for (let i = 0; i < 45; i++) {
      const uname = `login_stu_${String(i).padStart(2, '0')}`;
      await env.db.put('users', {
        id: `stu-login-${i}`,
        username: uname,
        role: 'student',
        passwordHash: 'FAST_HASH',
        prefs: { locale: 'zh-CN' },
        disabled: false,
        createdAt: env.at,
      });
      const res = await anon('POST', '/auth/login', { username: uname, password: 'ClassroomPass123' });
      expect(res.statusCode).toBe(200);
    }

    // 40 名学生同 Wi-Fi IP 输入正确班级码加入第二班级：全部 200，零 429 误杀
    for (let i = 0; i < 40; i++) {
      const join = await studentReqs[i]('POST', '/student/classes/join', { classCode: cls2.code });
      expect(join.statusCode).toBe(200);
      expect(join.json().joined).toBe(true);
    }

    // 单号连续密码错误 8 次 -> 第 9 次返回 429；此前若登录成功则 reset 失败计数
    const victimIp = '10.99.0.1';
    const victimAnon = env.makeReq(undefined, victimIp);
    for (let i = 0; i < 3; i++) {
      expect(
        (await victimAnon('POST', '/auth/login', { username: 'teacher1', password: 'WrongPassword123' }))
          .statusCode,
      ).toBe(401);
    }
    // 成功后清零
    expect(
      (await victimAnon('POST', '/auth/login', { username: 'teacher1', password: 'TeacherPass12345' }))
        .statusCode,
    ).toBe(200);
    // 再次连续失败 8 次 -> 第 9 次 429
    for (let i = 0; i < 8; i++) {
      expect(
        (await victimAnon('POST', '/auth/login', { username: 'teacher1', password: 'WrongPassword123' }))
          .statusCode,
      ).toBe(401);
    }
    expect(
      (await victimAnon('POST', '/auth/login', { username: 'teacher1', password: 'TeacherPass12345' }))
        .statusCode,
    ).toBe(429);

    // 同一 IP 跨账号猜错班级码 30 次后拦截 429
    const guessIp = '10.99.0.2';
    let blockedJoin = false;
    const guessCookies: string[] = [];
    for (let i = 0; i < 6; i++) {
      const reg = await env.makeReq(undefined, `10.99.1.${i}`)('POST', '/auth/register', {
        username: `guesser_${i}`,
        password: 'ValidPassword1234',
      });
      guessCookies.push('hongbi_session=' + reg.cookies[0].value);
    }
    for (let i = 0; i < 35; i++) {
      const req = env.makeReq(guessCookies[i % guessCookies.length], guessIp);
      const res = await req('POST', '/student/classes/join', { classCode: '000000' });
      if (res.statusCode === 429) {
        blockedJoin = true;
        break;
      }
      expect(res.statusCode).toBe(400);
    }
    expect(blockedJoin).toBe(true);
  });

  it('3. blocks non-admin teachers from creating or patching shared: true providers (403) while allowing admins', async () => {
    const teacher = await env.loginAs('teacher1', 'TeacherPass12345');
    const admin = await env.loginAs('admin1', 'AdminPass12345');

    const badCreate = await teacher.req('POST', '/providers', {
      name: '越权共享引擎',
      api: 'openai-completions',
      baseUrl: 'https://8.8.8.8/v1',
      apiKey: 'sk-1',
      model: 'gpt-4o',
      shared: true,
    });
    expect(badCreate.statusCode).toBe(403);

    const okPrivate = await teacher.req('POST', '/providers', {
      name: '教师私有引擎',
      api: 'openai-completions',
      baseUrl: 'https://8.8.8.8/v1',
      apiKey: 'sk-2',
      model: 'gpt-4o',
      shared: false,
    });
    expect(okPrivate.statusCode).toBe(201);
    const pid = okPrivate.json().id as string;

    // 教师试图把私有引擎改成 shared: true -> 403
    expect((await teacher.req('PATCH', `/providers/${pid}`, { shared: true })).statusCode).toBe(403);
    // 保持 shared: false 修改名称 -> 200
    expect((await teacher.req('PATCH', `/providers/${pid}`, { name: '教师私有引擎V2', shared: false })).statusCode).toBe(200);

    // 管理员创建并切换 shared -> 201 / 200
    const adminShared = await admin.req('POST', '/providers', {
      name: '管理员共享引擎',
      api: 'openai-completions',
      baseUrl: 'https://8.8.8.8/v1',
      apiKey: 'sk-3',
      model: 'gpt-4o',
      shared: true,
    });
    expect(adminShared.statusCode).toBe(201);
    expect(adminShared.json().shared).toBe(true);
    const adminPid = adminShared.json().id as string;
    const toggled = await admin.req('PATCH', `/providers/${adminPid}`, { shared: false });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json().shared).toBe(false);
  });

  it('4. strips 1536-dim embedding arrays from API responses while preserving hasEmbedding and DB vectors', async () => {
    const teacher = await env.loginAs('teacher1', 'TeacherPass12345');
    await teacher.req('PATCH', '/me/prefs', { embeddingMode: 'local' });

    const paper = await env.db.put('papers', {
      id: 'p-oom-1',
      ownerId: 'teacher-1',
      title: '向量剥离测试卷',
      sourceFiles: [{ key: 'k', mime: 'image/png', name: 'a.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const addedQ = await teacher.req('POST', `/papers/${paper.id}/questions`, {
      no: '1',
      kind: 'written',
      maxScore: 5,
      stemLatex: '求一元二次方程 $x^2 - 5x + 6 = 0$ 的解。',
    });
    expect(addedQ.statusCode).toBe(201);
    const qBody = addedQ.json();
    expect(qBody.embedding).toBeUndefined();
    expect(qBody.hasEmbedding).toBe(true);
    expect((await env.db.get('paperQuestions', qBody.id))?.embedding).toHaveLength(1536);

    const paperDetail = (await teacher.req('GET', `/papers/${paper.id}`)).json();
    expect(paperDetail.questions[0].embedding).toBeUndefined();
    expect(paperDetail.questions[0].hasEmbedding).toBe(true);

    const qSearch = (
      await teacher.req('POST', '/questions/search', { q: '一元二次方程', mode: 'keyword', limit: 10 })
    ).json();
    expect(qSearch[0].embedding).toBeUndefined();
    expect(qSearch[0].hasEmbedding).toBe(true);

    const createdM = await teacher.req('POST', '/mistakes', {
      title: '一元二次方程求根',
      stemLatex: '解方程 $x^2 - 5x + 6 = 0$',
      paperQuestionId: qBody.id,
    });
    expect(createdM.statusCode).toBe(201);
    expect(createdM.json().embedding).toBeUndefined();
    expect(createdM.json().hasEmbedding).toBe(true);

    const listM = (await teacher.req('GET', '/mistakes')).json();
    expect(listM[0].embedding).toBeUndefined();
    expect(listM[0].hasEmbedding).toBe(true);

    const indexedM = await teacher.req('POST', `/mistakes/${createdM.json().id}/index`);
    expect(indexedM.statusCode).toBe(200);
    expect(indexedM.json().mistake.embedding).toBeNull();
    expect(indexedM.json().mistake.hasEmbedding).toBe(true);
    for (const cand of indexedM.json().candidates) {
      expect(cand.embedding).toBeNull();
      expect(cand.hasEmbedding).toBe(true);
    }

    // GET /submissions/:id strips embedding from attached paperQuestion
    const batch = await env.db.put('batches', {
      id: 'b-oom-1',
      ownerId: 'teacher-1',
      title: '测试批改',
      paperId: paper.id,
      createdAt: env.at,
    });
    await env.storage.put('s-src-1', PNG_1X1);
    const sub = await env.db.put('submissions', {
      id: 's-oom-1',
      batchId: batch.id,
      label: '张三',
      sourceFiles: [{ key: 'k', mime: 'image/png', name: 'a.png', bytes: 10 }],
      status: 'done',
      pageCount: 1,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.db.put('questionResults', {
      id: 'qr-oom-1',
      submissionId: sub.id,
      paperQuestionId: qBody.id,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      updatedAt: env.at,
    });
    const subDetail = (await teacher.req('GET', `/submissions/${sub.id}`)).json();
    expect(subDetail.results[0].paperQuestion.embedding).toBeUndefined();
    expect(subDetail.results[0].paperQuestion.hasEmbedding).toBe(true);
  });

  it('5. blocks all showAnswers=false leaks, enforces batch.published=false, and syncs teacher delete/merge/split to returned student mistakes', async () => {
    const teacher = await env.loginAs('teacher1', 'TeacherPass12345');
    const cls = (await teacher.req('POST', '/classes', { name: '高二（1）班' })).json() as {
      id: string;
      code: string;
    };
    const stuReg = await env.makeReq()('POST', '/auth/register', {
      username: 'stu_privacy',
      password: 'ValidPassword1234',
      classCode: cls.code,
    });
    const stuId = stuReg.json().user.id as string;
    const stuReq = env.makeReq('hongbi_session=' + stuReg.cookies[0].value);

    const paper = await env.db.put('papers', {
      id: 'p-priv-1',
      ownerId: 'teacher-1',
      title: '保密答案试卷',
      sourceFiles: [{ key: 'pk', mime: 'image/png', name: 'p.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    const pq1 = await env.db.put('paperQuestions', {
      id: 'pq-priv-1',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 0,
      no: '1',
      maxScore: 5,
      stemLatex: '求 $2x = 6$',
      answerLatex: '$x = 3$',
      analysisLatex: '绝密解析：两边同除以2得 $x=3$',
      rubric: [{ id: 'r1', step: '绝密采分点：同除以2', points: 5, rule: '' }],
      createdAt: env.at,
      updatedAt: env.at,
    });
    const pq2 = await env.db.put('paperQuestions', {
      id: 'pq-priv-2',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 1,
      no: '2',
      maxScore: 5,
      stemLatex: '求 $3x = 9$',
      answerLatex: '$x = 3$',
      analysisLatex: '绝密解析2',
      createdAt: env.at,
      updatedAt: env.at,
    });

    const asgn = (
      await teacher.req('POST', '/assignments', {
        classId: cls.id,
        paperId: paper.id,
        title: '保密周测',
        showAnswers: false,
      })
    ).json();

    // 学生提交
    expect(
      (
        await stuReq('POST', `/student/assignments/${asgn.id}/submit`, {
          files: [{ name: 'ans.png', mime: 'image/png', data: PNG_1X1.toString('base64') }],
        })
      ).statusCode,
    ).toBe(201);

    // 模拟批改完成（含 stepScores）
    const asRow = (await env.db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuId }))[0];
    await env.storage.put('s-src-1', PNG_1X1);
    const sub = await env.db.put('submissions', {
      id: 'sub-priv-1',
      batchId: asgn.batch.id,
      studentId: stuId,
      label: 'stu_privacy',
      sourceFiles: asRow.files,
      status: 'done',
      pageCount: 1,
      totalScore: 2,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.storage.put(pageKey('submission', sub.id, 1, 'preview'), JPEG_MIN);
    await env.storage.put(pageKey('submission', sub.id, 1, 'full'), JPEG_MIN);
    await env.storage.put(pageKey('submission', sub.id, 1, 'full'), JPEG_MIN);
    await env.db.put('assignmentSubmissions', { ...asRow, submissionId: sub.id, state: 'graded' });

    const qr1 = await env.db.put('questionResults', {
      id: 'qr-priv-1',
      submissionId: sub.id,
      paperQuestionId: pq1.id,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      verdict: 'partial',
      score: 2,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '$x=4$',
      comment: '计算粗心',
      stepScores: [{ stepId: 'r1', step: '绝密采分点：同除以2', score: 2, maxScore: 5 }],
      updatedAt: env.at,
    });
    const qr2 = await env.db.put('questionResults', {
      id: 'qr-priv-2',
      submissionId: sub.id,
      paperQuestionId: pq2.id,
      orderIndex: 1,
      questionNo: '2',
      page: 1,
      verdict: 'wrong',
      score: 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: '$x=1$',
      comment: '未移项',
      updatedAt: env.at,
    });

    // 发还作业（showAnswers === false）
    const ret = await teacher.req('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuId] });
    expect(ret.statusCode).toBe(200);
    expect(ret.json().returnedIds).toEqual([stuId]);

    // 出口 1：DB 中学生错题行不写入 analysisLatex
    const dbStuMistakes = await env.db.list('mistakes', { ownerId: stuId });
    expect(dbStuMistakes).toHaveLength(2);
    for (const m of dbStuMistakes) {
      expect(m.analysisLatex).toBe('');
    }

    // 出口 2：GET /student/assignments/:id 隐藏 stepScores、answerLatex、analysisLatex、rubric，但保留 score 与 comment
    const stuDetail = (await stuReq('GET', `/student/assignments/${asgn.id}`)).json();
    expect(stuDetail.feedback.showAnswers).toBe(false);
    const res1 = stuDetail.feedback.results.find((r: { id: string }) => r.id === qr1.id);
    expect(res1.score).toBe(2);
    expect(res1.comment).toBe('计算粗心');
    expect(res1.stepScores).toEqual([]);
    expect(res1.answerLatex).toBe('');
    expect(res1.analysisLatex).toBe('');
    expect(res1.rubric).toEqual([]);

    // 出口 3：export.pdf 请求 mode=detailed 时在 showAnswers=false 下强制降级为 compact
    const pdfRes = await stuReq('GET', `/student/assignments/${asgn.id}/export.pdf?mode=detailed`);
    expect(pdfRes.statusCode).toBe(200);
    const subAfterPdf = await env.db.get('submissions', sub.id);
    expect(subAfterPdf?.exportKey).toBeTruthy();
    expect(subAfterPdf?.exportDetailedKey).toBeNull();
    expect(pdfRes.headers['content-disposition']).toContain('filename="graded.pdf"');
    expect(pdfRes.headers['content-disposition']).toContain("filename*=UTF-8''");

    // 出口 4：学生 AI 复批订正时不向 AI system prompt 泄露 analysisLatex
    const m1 = dbStuMistakes.find((m) => m.questionResultId === qr1.id)!;
    // 即使手动往 DB 填了 analysisLatex，hideReferenceAnswer=true 也绝不能发给模型
    await env.db.put('mistakes', { ...m1, analysisLatex: '绝密解析不应发给AI' });
    env.capturedAiSystems.length = 0;
    const aiCheck = await stuReq('POST', `/student/mistakes/${m1.id}/corrections/check`, {
      answer: '$x = 3$',
      saveCorrection: true,
    });
    expect(aiCheck.statusCode).toBe(200);
    expect(env.capturedAiSystems.at(-1)).not.toContain('绝密解析不应发给AI');

    // 取消发布 batch.published=false -> 学生端隐藏 feedback、列表成绩与 PDF 导出 (409)
    expect(
      (await teacher.req('PATCH', `/batches/${asgn.batch.id}/publish`, { published: false })).statusCode,
    ).toBe(200);
    expect((await stuReq('GET', `/student/assignments/${asgn.id}`)).json().feedback).toBeNull();
    const stuListUnpub = (await stuReq('GET', '/student/assignments')).json();
    expect(stuListUnpub[0].totalScore).toBeNull();
    expect(stuListUnpub[0].maxScore).toBeNull();
    expect((await stuReq('GET', `/student/assignments/${asgn.id}/export.pdf`)).statusCode).toBe(409);

    // 重新发布后，测试教师删题/拆题/合并题同步学生错题本及订正图清理
    await teacher.req('PATCH', `/batches/${asgn.batch.id}/publish`, { published: true });

    // 给学生第 2 题加一张订正图
    const m2 = (await env.db.list('mistakes', { ownerId: stuId, questionResultId: qr2.id }))[0];
    const corrRes = await stuReq('POST', `/student/mistakes/${m2.id}/corrections`, {
      answer: '订正',
      image: { mime: 'image/jpeg', data: PNG_1X1.toString('base64') }, // 同时验证魔数优先纠偏！
    });
    expect(corrRes.statusCode).toBe(201);
    const savedM2 = await env.db.get('mistakes', m2.id);
    const corrImgKey = savedM2!.corrections[0].imageKey!;
    expect(corrImgKey).toMatch(/\.png$/);
    expect(savedM2!.corrections[0].imageMime).toBe('image/png');
    expect(env.storageMap.has(corrImgKey)).toBe(true);

    // 教师删题 DELETE /results/:qr2 -> 学生错题及订正图同步删除
    expect((await teacher.req('DELETE', `/results/${qr2.id}`)).statusCode).toBe(204);
    expect(await env.db.get('mistakes', m2.id)).toBeUndefined();
    expect(env.storageMap.has(corrImgKey)).toBe(false);

    // 教师拆题 POST /results/:qr1/split -> 学生同步生成拆出小问错题
    const splitRes = await teacher.req('POST', `/results/${qr1.id}/split`, {
      parts: [
        { questionNo: '1(1)', maxScore: 2, score: 0, verdict: 'wrong' },
        { questionNo: '1(2)', maxScore: 3, score: 1, verdict: 'partial' },
      ],
    });
    expect(splitRes.statusCode).toBe(200);
    const splitRows = splitRes.json() as Array<{ id: string }>;
    expect(await env.db.list('mistakes', { ownerId: stuId })).toHaveLength(2);

    // 教师合并题 POST /submissions/:id/results/merge -> 学生多余错题同步清理
    const mergeRes = await teacher.req('POST', `/submissions/${sub.id}/results/merge`, {
      resultIds: splitRows.map((r) => r.id),
      questionNo: '1',
      maxScore: 5,
    });
    expect(mergeRes.statusCode).toBe(200);
    const afterMergeMistakes = await env.db.list('mistakes', { ownerId: stuId });
    expect(afterMergeMistakes).toHaveLength(1);
    expect(afterMergeMistakes[0].questionResultId).toBe(splitRows[0].id);
  });

  it('6. cleans users.prefs on provider delete, guards queued/regrading deletes & storage errors, unlocks expired leases, and formats RFC 6266 filenames', async () => {
    const teacher = await env.loginAs('teacher1', 'TeacherPass12345');
    const admin = await env.loginAs('admin1', 'AdminPass12345');

    // A. 删除 AI 引擎清理所有用户 prefs 中的 5 个 providerId 字段
    const engRes = await teacher.req('POST', '/providers', {
      name: '待删引擎',
      api: 'openai-completions',
      baseUrl: 'https://8.8.8.8/v1',
      apiKey: 'sk-del',
      model: 'gpt-4o',
      shared: false,
    });
    const engId = engRes.json().id as string;
    await teacher.req('PATCH', '/me/prefs', {
      providerId: engId,
      paperProviderId: engId,
      helperProviderId: engId,
      recheckProviderId: engId,
      embeddingProviderId: engId,
    });
    expect((await teacher.req('DELETE', `/providers/${engId}`)).statusCode).toBe(204);
    const refreshedTeacher = await env.db.get('users', 'teacher-1');
    expect(refreshedTeacher?.prefs.providerId).toBeUndefined();
    expect(refreshedTeacher?.prefs.paperProviderId).toBeUndefined();
    expect(refreshedTeacher?.prefs.helperProviderId).toBeUndefined();
    expect(refreshedTeacher?.prefs.recheckProviderId).toBeUndefined();
    expect(refreshedTeacher?.prefs.embeddingProviderId).toBeUndefined();

    // B. POST /classes/:id/students 拒绝将 disabled: true 学生加入班级
    const cls = (await teacher.req('POST', '/classes', { name: '高三（2）班' })).json();
    await env.db.put('users', {
      id: 'disabled-stu-1',
      username: 'disabled_stu',
      role: 'student',
      passwordHash: 'h',
      prefs: {},
      disabled: true,
      createdAt: env.at,
    });
    expect(
      (await teacher.req('POST', `/classes/${cls.id}/students`, { studentId: 'disabled-stu-1' })).statusCode,
    ).toBe(400);

    // C. 删卷锁 + 合并题重置 embeddingSpace + 缺页图 404 + nosniff + RFC 6266 中文名 + 存储删除抛错容错
    const paper = await env.db.put('papers', {
      id: 'p-ops-1',
      ownerId: 'teacher-1',
      title: '2026春季数学期中卷',
      sourceFiles: [{ key: 'p-src-1', mime: 'image/png', name: 'p.png', bytes: 10 }],
      status: 'done',
      pageCount: 2,
      createdAt: env.at,
      updatedAt: env.at,
    });
    await env.storage.put(pageKey('paper', paper.id, 1, 'preview'), JPEG_MIN);
    const q1 = await env.db.put('paperQuestions', {
      id: 'pq-ops-1',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 0,
      no: '1',
      stemLatex: '题1',
      embedding: localTextEmbedding1536('题1'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const q2 = await env.db.put('paperQuestions', {
      id: 'pq-ops-2',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 1,
      no: '2',
      stemLatex: '题2',
      embedding: localTextEmbedding1536('题2'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });

    // 合并题在默认 autoLocalEmbed 模式下自动重算新的本地 1536 维向量；当通道为 off 或外部 provider 时重置为空
    const mergedPaperQ = await teacher.req('POST', `/papers/${paper.id}/questions/merge`, {
      questionIds: [q1.id, q2.id],
    });
    expect(mergedPaperQ.statusCode).toBe(200);
    expect(mergedPaperQ.json().embeddingSpace).toBe(LOCAL_EMBEDDING_SPACE);
    expect(mergedPaperQ.json().hasEmbedding).toBe(true);
    const mergedRawAuto = await env.db.get('paperQuestions', q1.id);
    expect(mergedRawAuto?.embedding).toHaveLength(1536);
    expect(mergedRawAuto?.embedding).not.toEqual(q1.embedding);

    await teacher.req('PATCH', '/me/prefs', { embeddingMode: 'off' });
    const qOff1 = await env.db.put('paperQuestions', {
      id: 'pq-ops-off-1',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 1,
      no: '3',
      stemLatex: '题3',
      normalizedText: '题3',
      embedding: localTextEmbedding1536('题3'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qOff2 = await env.db.put('paperQuestions', {
      id: 'pq-ops-off-2',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 2,
      no: '4',
      stemLatex: '题4',
      normalizedText: '题4',
      embedding: localTextEmbedding1536('题4'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const mergedOff = await teacher.req('POST', `/papers/${paper.id}/questions/merge`, {
      questionIds: [qOff1.id, qOff2.id],
    });
    expect(mergedOff.statusCode).toBe(200);
    expect(mergedOff.json().embeddingSpace).toBe('');
    expect(mergedOff.json().hasEmbedding).toBe(false);

    const extEmbProv = (
      await teacher.req('POST', '/providers', {
        name: '外部向量引擎',
        api: 'openai-completions',
        baseUrl: 'https://8.8.8.8/v1',
        apiKey: 'sk-ext-emb',
        model: 'gpt-4o',
        embeddingModel: 'text-embedding-3-small',
        shared: false,
      })
    ).json();
    await teacher.req('PATCH', '/me/prefs', {
      embeddingMode: 'provider',
      embeddingProviderId: extEmbProv.id,
    });
    const qExt1 = await env.db.put('paperQuestions', {
      id: 'pq-ops-ext-1',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 2,
      no: '5',
      stemLatex: '题5',
      normalizedText: '题5',
      embedding: localTextEmbedding1536('题5'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const qExt2 = await env.db.put('paperQuestions', {
      id: 'pq-ops-ext-2',
      paperId: paper.id,
      ownerId: 'teacher-1',
      orderIndex: 3,
      no: '6',
      stemLatex: '题6',
      normalizedText: '题6',
      embedding: localTextEmbedding1536('题6'),
      embeddingSpace: LOCAL_EMBEDDING_SPACE,
      createdAt: env.at,
      updatedAt: env.at,
    });
    const mergedExt = await teacher.req('POST', `/papers/${paper.id}/questions/merge`, {
      questionIds: [qExt1.id, qExt2.id],
    });
    expect(mergedExt.statusCode).toBe(200);
    expect(mergedExt.json().embeddingSpace).toBe('');
    expect(mergedExt.json().hasEmbedding).toBe(false);
    await teacher.req('DELETE', `/providers/${extEmbProv.id}`);
    await teacher.req('PATCH', '/me/prefs', { embeddingMode: 'auto' });

    // 页图存在带 nosniff；页图缺失返回 404（非 500）
    const pPage1 = await teacher.req('GET', `/papers/${paper.id}/pages/1`);
    expect(pPage1.statusCode).toBe(200);
    expect(pPage1.headers['x-content-type-options']).toBe('nosniff');
    expect((await teacher.req('GET', `/papers/${paper.id}/pages/2`)).statusCode).toBe(404);

    // 试卷导出 RFC 6266 双文件名
    const expPaper = await teacher.req('GET', `/papers/${paper.id}/export?format=tex`);
    expect(expPaper.statusCode).toBe(200);
    expect(expPaper.headers['content-disposition']).toBe(
      contentDispositionAttachment('2026春季数学期中卷.tex', 'paper.tex'),
    );

    // 存储删除抛错时 DELETE /papers/:id 仍返回 204
    const origDelete = env.storage.delete.bind(env.storage);
    env.storage.delete = async () => {
      throw new Error('EIO storage failure');
    };
    try {
      expect((await teacher.req('DELETE', `/papers/${paper.id}`)).statusCode).toBe(204);
    } finally {
      env.storage.delete = origDelete;
    }

    // D. 删除批次/答卷拦截 queued 与 regrading，且过期 solving 租约可正常删除
    const batch = await env.db.put('batches', {
      id: 'b-ops-1',
      ownerId: 'teacher-1',
      title: '期中一模',
      createdAt: env.at,
    });
    await env.storage.put('s-src-1', PNG_1X1);
    const sub = await env.db.put('submissions', {
      id: 's-ops-1',
      batchId: batch.id,
      label: '李四',
      sourceFiles: [{ key: 's-src-1', mime: 'image/png', name: 's.png', bytes: 10 }],
      status: 'queued',
      pageCount: 1,
      createdAt: env.at,
      updatedAt: env.at,
    });
    // queued 状态拦删
    expect((await teacher.req('DELETE', `/submissions/${sub.id}`)).statusCode).toBe(409);
    expect((await teacher.req('DELETE', `/batches/${batch.id}`)).statusCode).toBe(409);

    // done + regrading 题目拦删
    await env.db.put('submissions', { ...sub, status: 'done' });
    const qrRe = await env.db.put('questionResults', {
      id: 'qr-re-1',
      submissionId: sub.id,
      orderIndex: 0,
      questionNo: '1',
      page: 1,
      verdict: 'review',
      score: null,
      maxScore: 5,
      status: 'regrading',
      updatedAt: env.at,
    });
    expect((await teacher.req('DELETE', `/submissions/${sub.id}`)).statusCode).toBe(409);
    expect((await teacher.req('DELETE', `/batches/${batch.id}`)).statusCode).toBe(409);

    // 恢复 ok 后，答卷缺失页图返回 404，批注卷导出带中文 RFC 6266 文件名
    await env.db.put('questionResults', { ...qrRe, status: 'ok', verdict: 'correct', score: 5 });
    expect((await teacher.req('GET', `/submissions/${sub.id}/pages/1`)).statusCode).toBe(404);
    await env.storage.put(pageKey('submission', sub.id, 1, 'preview'), JPEG_MIN);
    await env.storage.put(pageKey('submission', sub.id, 1, 'full'), JPEG_MIN);
    const subPage = await teacher.req('GET', `/submissions/${sub.id}/pages/1`);
    expect(subPage.statusCode).toBe(200);
    expect(subPage.headers['x-content-type-options']).toBe('nosniff');

    const expSubPdf = await teacher.req('GET', `/submissions/${sub.id}/export.pdf`);
    expect(expSubPdf.statusCode).toBe(200);
    expect(expSubPdf.headers['content-disposition']).toBe(
      contentDispositionAttachment('期中一模-李四-批注卷.pdf', 'graded.pdf'),
    );

    // 过期 solving 租约解锁删除源答卷与批次（且即使 storage.delete 抛错也返 204）
    await env.db.put('batches', {
      ...(await env.db.get('batches', batch.id))!,
      draftStandard: {
        status: 'solving',
        sourceSubmissionId: sub.id,
        solvingToken: 'stale-tok',
        solvingOwner: 'job',
        solvingStartedAt: '2020-01-01T00:00:00.000Z',
        generatedAt: null,
        updatedAt: '2020-01-01T00:00:00.000Z',
        error: null,
        questions: [],
      },
    });
    env.storage.delete = async () => {
      throw new Error('simulated S3 delete error');
    };
    try {
      expect((await teacher.req('DELETE', `/submissions/${sub.id}`)).statusCode).toBe(204);
      expect((await teacher.req('DELETE', `/batches/${batch.id}`)).statusCode).toBe(204);
    } finally {
      env.storage.delete = origDelete;
    }

    // E. /tools/sort-pages 魔数优先纠偏（真实 PNG 标为 image/jpeg 仍放行）
    const sortRes = await teacher.req('POST', '/tools/sort-pages', {
      pages: [
        { index: 0, name: 'p1.jpg', mime: 'image/jpeg', data: PNG_1X1.toString('base64') },
        { index: 1, name: 'p2.jpg', mime: 'image/jpeg', data: PNG_1X1.toString('base64') },
      ],
    });
    expect(sortRes.statusCode).toBe(200);

    // F. extract_paper 入队异常时：若已进入 extracting 则不覆盖为 failed；仍为 queued 时回滚 failed
    const paperRun = await env.db.put('papers', {
      id: 'p-enq-1',
      ownerId: 'teacher-1',
      title: '入队竞态卷',
      sourceFiles: [{ key: 'k-enq', mime: 'image/png', name: 'e.png', bytes: 10 }],
      status: 'done',
      createdAt: env.at,
      updatedAt: env.at,
    });
    env.setEnqueue(async (job) => {
      if (job.type === 'extract_paper') {
        // 模拟 worker 在入队超时前已抢先将试卷置为 extracting
        const cur = await env.db.get('papers', job.id);
        await env.db.put('papers', { ...cur!, status: 'extracting' });
      }
      throw new Error('Redis reply timeout');
    });
    const runRace = await teacher.req('POST', `/papers/${paperRun.id}/run`);
    expect(runRace.statusCode).toBe(200);
    expect((await env.db.get('papers', paperRun.id))?.status).toBe('extracting');

    // G. logout 清除 Cookie 属性与登录保持一致（HttpOnly; Secure; SameSite=Lax; Path=/api）
    const logoutRes = await admin.req('POST', '/auth/logout');
    expect(logoutRes.statusCode).toBe(204);
    expect(logoutRes.headers['set-cookie']).toMatch(/Path=\/api.*HttpOnly.*Secure.*SameSite=Lax/);
  });
});
