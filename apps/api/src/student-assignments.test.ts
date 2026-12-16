import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { hashPassword, pageKey, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';

const ORIGIN = 'https://hongbi.test';

const PDF_BYTES = Buffer.from('%PDF-1.4\n%synthetic-test\n');
const PNG_BYTES = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('synthetic-png-payload-123456'),
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('synthetic-jpeg-payload-123456'),
]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x20, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from('VP8 synthetic-webp'),
]);

const pdfUpload = (name = 'homework.pdf') => ({
  name,
  mime: 'application/pdf' as const,
  data: PDF_BYTES.toString('base64'),
});
const pngUpload = (name = 'answer.png') => ({
  name,
  mime: 'image/png' as const,
  data: PNG_BYTES.toString('base64'),
});
const jpegUpload = (name = 'answer.jpg') => ({
  name,
  mime: 'image/jpeg' as const,
  data: JPEG_BYTES.toString('base64'),
});

type RequestFn = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object,
  extraHeaders?: Record<string, string>,
) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof buildApi>>['inject']>>>;

async function fixture() {
  const db = new MemoryRepositories();
  const at = now();
  const storage = new Map<string, Buffer>();
  const jobs: Job[] = [];
  const events = new LocalEvents();
  const py = new PyToolsClient('http://unused');

  vi.spyOn(py, 'render').mockResolvedValue({
    page_count: 1,
    pages: [
      {
        page: 1,
        width: 800,
        height: 1200,
        rotation: 0,
        matrix: [1, 0, 0, 1, 0, 0],
        preview: JPEG_BYTES.toString('base64'),
        full: JPEG_BYTES.toString('base64'),
      },
    ],
  });
  vi.spyOn(py, 'annotate').mockResolvedValue(Buffer.from('%PDF-1.4\n%annotated\n'));
  vi.spyOn(py, 'merge').mockResolvedValue(Buffer.from('%PDF-1.4\n%merged\n'));
  vi.spyOn(py, 'pageCount').mockResolvedValue(1);

  let gradeResultsFactory = () => [
    {
      question_no: '1',
      page: 1,
      verdict: 'wrong' as const,
      score: 0,
      max_score: 5,
      needs_review: false,
      student_answer_latex: 'x = 5',
      comment: '移项符号错误',
      wrong_excerpt_latex: '解方程 $2x - 4 = 0$',
    },
    {
      question_no: '2',
      page: 1,
      verdict: 'correct' as const,
      score: 5,
      max_score: 5,
      needs_review: false,
      student_answer_latex: 'y = 3',
      comment: '解答完整',
    },
  ];

  const wf = new Workflow({
    db,
    py,
    events,
    storage: {
      get: async (key) => {
        const val = storage.get(key);
        if (!val) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return val;
      },
      put: async (k, v) => {
        storage.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        storage.delete(k);
      },
    },
    resolveModel: async () => ({
      provider: 'stub',
      model: 'stub',
      key: 'unused',
      baseUrl: 'https://test.invalid',
      api: 'openai-completions',
      admin: false,
      inputCost: 0,
      outputCost: 0,
      embeddingModel: 'stub',
    }),
    client: () => async () => ({ results: gradeResultsFactory() }),
    embed: async () => [1, ...Array(1535).fill(0)],
  });

  const enqueue = vi.fn(async (job: Job) => {
    jobs.push(job);
  });

  const app = await buildApi({
    workflow: wf,
    dispatcher: { enqueue },
    box: new SecretBox('bb'.repeat(32)),
    origin: ORIGIN,
  });

  const makeRequester = (cookie?: string): RequestFn => async (method, path, payload, extraHeaders) =>
    app.inject({
      method,
      url: '/api' + path,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...extraHeaders,
      },
      payload,
    });

  const teacherPass = 'TeacherPass1234!';
  await db.put('users', {
    id: 'teacher-1',
    username: 'teacher1',
    role: 'teacher',
    passwordHash: await hashPassword(teacherPass),
    prefs: {},
    createdAt: at,
  });

  const loginRes = await makeRequester()('POST', '/auth/login', {
    username: 'teacher1',
    password: teacherPass,
  });
  expect(loginRes.statusCode).toBe(200);
  const teacherReq = makeRequester('hongbi_session=' + loginRes.cookies[0].value);

  const registerStudent = async (username: string, classCode: string, password = 'StudentPass1234!') => {
    const res = await makeRequester()('POST', '/auth/register', { username, password, classCode });
    const cookie = res.cookies[0]?.value ? 'hongbi_session=' + res.cookies[0].value : undefined;
    return { res, req: makeRequester(cookie), cookie };
  };

  return {
    db,
    app,
    wf,
    storage,
    jobs,
    enqueue,
    at,
    teacherReq,
    anonReq: makeRequester(),
    makeRequester,
    registerStudent,
    setGradeResults: (fn: typeof gradeResultsFactory) => {
      gradeResultsFactory = fn;
    },
  };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f.app.close();
  vi.restoreAllMocks();
});

it('handles student self-registration, validation, rate limiting, joining another class, password update, and teacher roster removal', async () => {
  const { teacherReq, anonReq, registerStudent, makeRequester, db } = f;

  const cls1 = (await teacherReq('POST', '/classes', { name: '高一（1）班' })).json();
  const cls2 = (await teacherReq('POST', '/classes', { name: '高一（2）班' })).json();

  // Short password (<12) -> 400
  const shortPwd = await anonReq('POST', '/auth/register', {
    username: 'stu_short',
    password: 'short123',
    classCode: cls1.code,
  });
  expect(shortPwd.statusCode).toBe(400);

  // Invalid class code -> 400
  const badCode = await anonReq('POST', '/auth/register', {
    username: 'stu_badcode',
    password: 'ValidPassword1234',
    classCode: '000000',
  });
  expect(badCode.statusCode).toBe(400);
  expect(badCode.json().error).toContain('班级码无效');

  // Valid self-registration -> 201 + HttpOnly SameSite=Lax cookie + auto-joined class
  const reg1 = await registerStudent('alice_01', cls1.code, 'AlicePass123456');
  expect(reg1.res.statusCode).toBe(201);
  expect(reg1.res.headers['set-cookie']).toMatch(/HttpOnly.*SameSite=Lax/);
  expect(reg1.res.json()).toMatchObject({
    user: { username: 'alice_01', role: 'student' },
    joinedClass: { id: cls1.id, name: '高一（1）班', code: cls1.code },
  });

  // Immediately authenticated
  const me = await reg1.req('GET', '/me');
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ username: 'alice_01', role: 'student' });

  // Duplicate username -> 409
  const dup = await anonReq('POST', '/auth/register', {
    username: 'alice_01',
    password: 'AnotherPassword123',
    classCode: cls1.code,
  });
  expect(dup.statusCode).toBe(409);
  expect(dup.json().error).toContain('占用');

  // Join second class + idempotent duplicate join
  const join2 = await reg1.req('POST', '/student/classes/join', { classCode: cls2.code });
  expect(join2.statusCode).toBe(200);
  expect(join2.json()).toEqual({
    joined: true,
    alreadyMember: false,
    class: { id: cls2.id, name: '高一（2）班', code: cls2.code },
  });
  const join2Again = await reg1.req('POST', '/student/classes/join', { classCode: cls2.code });
  expect(join2Again.statusCode).toBe(200);
  expect(join2Again.json()).toEqual({
    joined: false,
    alreadyMember: true,
    class: { id: cls2.id, name: '高一（2）班', code: cls2.code },
  });

  // Student lists only joined classes (with teacherUsername, no classmates)
  const myClasses = await reg1.req('GET', '/student/classes');
  expect(myClasses.statusCode).toBe(200);
  expect(myClasses.json()).toHaveLength(2);
  expect(myClasses.json()[0]).toMatchObject({ teacherUsername: 'teacher1' });

  // Student changes own password via PATCH /me/password -> old cookie revoked, new cookie works
  const oldReq = reg1.req;
  const pwdRes = await oldReq('PATCH', '/me/password', {
    oldPassword: 'AlicePass123456',
    newPassword: 'AliceNewPass7890!',
  });
  expect(pwdRes.statusCode).toBe(200);
  expect((await oldReq('GET', '/me')).statusCode).toBe(401);
  const newReq = makeRequester('hongbi_session=' + pwdRes.cookies[0].value);
  expect((await newReq('GET', '/me')).statusCode).toBe(200);

  // Teacher removes student from class roster without deleting user account
  const studentId = reg1.res.json().user.id;
  const rm = await teacherReq('DELETE', `/classes/${cls2.id}/students/${studentId}`);
  expect(rm.statusCode).toBe(204);
  expect(await db.get('users', studentId)).toBeDefined();
  expect((await newReq('GET', '/student/classes')).json()).toHaveLength(1);

  // Rate limiting on /auth/register (8 attempts per minute per IP -> 9th gets 429)
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await anonReq('POST', '/auth/register', {
      username: `brute_${i}`,
      password: 'ValidPassword1234',
      classCode: '999999',
    });
    if (r.statusCode === 429) {
      hit429 = true;
      break;
    }
  }
  expect(hit429).toBe(true);
});

it('runs full assignment lifecycle: publish, submit/resubmit with file cleanup, grading lock, strict return guardrails, and mistake sync', async () => {
  const { teacherReq, registerStudent, db, storage, jobs, wf, enqueue, setGradeResults, at } = f;

  const cls = (await teacherReq('POST', '/classes', { name: '高二（3）班' })).json();
  const s1 = await registerStudent('stu_one', cls.code);
  const s2 = await registerStudent('stu_two', cls.code);
  const s3 = await registerStudent('stu_three', cls.code);
  const s1Id = s1.res.json().user.id;
  const s2Id = s2.res.json().user.id;
  const s3Id = s3.res.json().user.id;

  // Prepare a structured paper with answer & analysis
  const paper = await db.put('papers', {
    id: 'paper-1',
    ownerId: 'teacher-1',
    title: '二次函数周测卷',
    sourceFiles: [{ key: 'p/1.pdf', mime: 'application/pdf', name: 'p.pdf', bytes: 10 }],
    status: 'done',
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    id: 'pq-1',
    paperId: paper.id,
    ownerId: 'teacher-1',
    orderIndex: 0,
    no: '1',
    kind: 'written',
    maxScore: 5,
    stemLatex: '解方程 $2x - 4 = 0$',
    answerLatex: '$x = 2$',
    analysisLatex: '移项得 $2x=4$，两边同除以 2 得 $x=2$。',
    rubric: [{ id: 'r-1', step: '正确移项并求解', points: 5, rule: '' }],
    createdAt: at,
    updatedAt: at,
  });
  await db.put('paperQuestions', {
    id: 'pq-2',
    paperId: paper.id,
    ownerId: 'teacher-1',
    orderIndex: 1,
    no: '2',
    kind: 'written',
    maxScore: 5,
    stemLatex: '求 $y=3$ 时的值',
    answerLatex: '$y = 3$',
    analysisLatex: '直接代入即可。',
    rubric: [{ id: 'r-2', step: '得出结果', points: 5, rule: '' }],
    createdAt: at,
    updatedAt: at,
  });

  // Teacher creates assignment with attachment and showAnswers=false
  const createdRes = await teacherReq('POST', '/assignments', {
    classId: cls.id,
    title: '周测一：方程与函数',
    description: '独立完成并拍照上传',
    paperId: paper.id,
    allowResubmit: true,
    showAnswers: false,
    attachments: [pdfUpload('周测题面.pdf')],
  });
  expect(createdRes.statusCode).toBe(201);
  const asgn = createdRes.json();
  expect(asgn.className).toBe('高二（3）班');
  expect(asgn.showAnswers).toBe(false);
  expect(asgn.roster).toHaveLength(3);
  expect(asgn.counts).toEqual({
    studentCount: 3,
    submittedCount: 0,
    gradingCount: 0,
    gradedCount: 0,
    needsReviewCount: 0,
    returnedCount: 0,
  });

  // Enrolled student downloads attachment with nosniff
  const attRes = await s1.req('GET', `/assignments/${asgn.id}/attachments/0`);
  expect(attRes.statusCode).toBe(200);
  expect(attRes.headers['x-content-type-options']).toBe('nosniff');
  expect(attRes.headers['content-type']).toContain('application/pdf');
  expect(attRes.rawPayload.equals(PDF_BYTES)).toBe(true);

  // Student 1 submits revision 1 then resubmits revision 2 (single DB row + old file removed)
  const sub1 = await s1.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [pngUpload('rev1.png')],
    note: '第一次提交',
  });
  expect(sub1.statusCode).toBe(201);
  expect(sub1.json()).toMatchObject({ revision: 1, state: 'submitted', note: '第一次提交' });

  const [asRowRev1] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s1Id });
  const rev1FileKey = asRowRev1.files[0].key;
  expect(storage.has(rev1FileKey)).toBe(true);

  const sub1Rev2 = await s1.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [jpegUpload('rev2.jpg')],
    note: '改交第二版',
  });
  expect(sub1Rev2.statusCode).toBe(200);
  expect(sub1Rev2.json()).toMatchObject({ revision: 2, state: 'submitted', note: '改交第二版' });

  const allS1Rows = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s1Id });
  expect(allS1Rows).toHaveLength(1);
  expect(allS1Rows[0].revision).toBe(2);
  expect(storage.has(rev1FileKey)).toBe(false);
  expect(storage.has(allS1Rows[0].files[0].key)).toBe(true);

  // Student 1 can download own submitted file
  const ownFile = await s1.req('GET', `/student/assignments/${asgn.id}/files/0`);
  expect(ownFile.statusCode).toBe(200);
  expect(ownFile.rawPayload.equals(JPEG_BYTES)).toBe(true);

  // Student 2 also submits
  const sub2 = await s2.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [pngUpload('s2.png')],
  });
  expect(sub2.statusCode).toBe(201);

  // Student 3 submits too (we'll keep s3 ungraded for batch return testing)
  await s3.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [pngUpload('s3.png')],
  });

  // Test enqueue failure graceful rollback for s3
  enqueue.mockRejectedValueOnce(new Error('redis down'));
  const failedQueueRes = await teacherReq('POST', `/assignments/${asgn.id}/grade`, {
    studentIds: [s3Id],
  });
  expect(failedQueueRes.statusCode).toBe(200);
  expect(failedQueueRes.json().queuedIds).toEqual([]);
  expect(failedQueueRes.json().skipped).toHaveLength(1);
  const [s3AsAfterFail] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s3Id });
  expect(s3AsAfterFail.state).toBe('submitted');

  // Teacher grades s1 and s2
  const gradeRes = await teacherReq('POST', `/assignments/${asgn.id}/grade`, {
    studentIds: [s1Id, s2Id],
  });
  expect(gradeRes.statusCode).toBe(200);
  expect(gradeRes.json().queuedIds.sort()).toEqual([s1Id, s2Id].sort());
  expect(gradeRes.json().skipped).toEqual([]);

  // While grading: student 1 cannot resubmit (409) & canSubmit is false
  const blockedResubmit = await s1.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [pngUpload('rev3.png')],
  });
  expect(blockedResubmit.statusCode).toBe(409);
  const detailWhileGrading = (await s1.req('GET', `/student/assignments/${asgn.id}`)).json();
  expect(detailWhileGrading.canSubmit).toBe(false);
  expect(detailWhileGrading.feedback).toBeNull();

  // Duplicate grade call while queued/grading skips both and creates NO duplicate submissions
  const dupGrade = await teacherReq('POST', `/assignments/${asgn.id}/grade`, {
    studentIds: [s1Id, s2Id],
  });
  expect(dupGrade.statusCode).toBe(200);
  expect(dupGrade.json().queuedIds).toEqual([]);
  expect(dupGrade.json().skipped).toHaveLength(2);
  expect((await db.list('submissions', { batchId: asgn.batchId })).filter((x) => x.studentId === s1Id)).toHaveLength(1);

  // Worker grades s1 WITH a needs_review question, and s2 cleanly (0 needs_review)
  const s1BoundSubId = (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s1Id }))[0]
    .submissionId!;
  const s2BoundSubId = (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s2Id }))[0]
    .submissionId!;
  const s1Job = jobs.find((j) => j.type === 'grade_submission' && j.id === s1BoundSubId)!;
  const s2Job = jobs.find((j) => j.type === 'grade_submission' && j.id === s2BoundSubId)!;

  setGradeResults(() => [
    {
      question_no: '1',
      page: 1,
      verdict: 'wrong',
      score: 0,
      max_score: 5,
      needs_review: true,
      student_answer_latex: 'x = 5',
      comment: '字迹模糊需老师核对',
      wrong_excerpt_latex: '解方程 $2x - 4 = 0$',
      step_scores: [{ stepId: 'r-1', step: '正确移项并求解', score: 0, maxScore: 5, note: '移项有误' }],
    },
    {
      question_no: '2',
      page: 1,
      verdict: 'correct',
      score: 5,
      max_score: 5,
      needs_review: false,
      student_answer_latex: 'y = 3',
      comment: '正确',
      step_scores: [{ stepId: 'r-2', step: '得出结果', score: 5, maxScore: 5, note: '' }],
    },
  ]);
  await wf.run(s1Job);

  setGradeResults(() => [
    {
      question_no: '1',
      page: 1,
      verdict: 'wrong',
      score: 0,
      max_score: 5,
      needs_review: false,
      student_answer_latex: 'x = -2',
      comment: '符号错了',
      wrong_excerpt_latex: '解方程 $2x - 4 = 0$',
      step_scores: [{ stepId: 'r-1', step: '正确移项并求解', score: 0, maxScore: 5, note: '符号错了' }],
    },
    {
      question_no: '2',
      page: 1,
      verdict: 'correct',
      score: 5,
      max_score: 5,
      needs_review: false,
      student_answer_latex: 'y = 3',
      comment: '正确',
      step_scores: [{ stepId: 'r-2', step: '得出结果', score: 5, maxScore: 5, note: '' }],
    },
  ]);
  await wf.run(s2Job);

  // Verify auto state transition grading -> graded
  const detailAfterGrade = (await teacherReq('GET', `/assignments/${asgn.id}`)).json();
  expect(detailAfterGrade.counts).toMatchObject({
    studentCount: 3,
    submittedCount: 3,
    gradingCount: 0,
    gradedCount: 2,
    needsReviewCount: 1,
    returnedCount: 0,
  });

  // Before return: student 2 still cannot see scores, feedback, or export PDF!
  const s2ListBeforeReturn = (await s2.req('GET', '/student/assignments')).json();
  expect(s2ListBeforeReturn[0]).toMatchObject({
    state: 'graded',
    totalScore: null,
    maxScore: null,
    returnedAt: null,
    teacherNote: null,
  });
  expect((await s2.req('GET', `/student/assignments/${asgn.id}`)).json().feedback).toBeNull();
  expect((await s2.req('GET', `/student/assignments/${asgn.id}/export.pdf`)).statusCode).toBe(409);

  // Strict return guardrail: zero backdoor parameter allowed!
  const bypassAttempt = await teacherReq('POST', `/assignments/${asgn.id}/return`, {
    studentIds: [s1Id],
    force: true,
  });
  expect(bypassAttempt.statusCode).toBe(400);

  // Single return for s1 (has needsReviewCount=1) is REFUSED
  const singleReturnRefused = await teacherReq('POST', `/assignments/${asgn.id}/return`, {
    studentIds: [s1Id],
  });
  expect(singleReturnRefused.statusCode).toBe(200);
  expect(singleReturnRefused.json().returnedIds).toEqual([]);
  expect(singleReturnRefused.json().skipped).toHaveLength(1);
  expect(singleReturnRefused.json().skipped[0].reason).toContain('存疑');
  expect((await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s1Id }))[0].state).toBe('graded');

  // Batch return (no studentIds) returns s2 cleanly, skips s1 (needsReview) and s3 (unfinished)
  const batchReturn = await teacherReq('POST', `/assignments/${asgn.id}/return`, {
    teacherNote: '请认真订正第 1 题',
  });
  expect(batchReturn.statusCode).toBe(200);
  expect(batchReturn.json().returnedIds).toEqual([s2Id]);
  expect(batchReturn.json().skipped).toHaveLength(2);
  const skippedReasons = new Map(batchReturn.json().skipped.map((x: { studentId: string; reason: string }) => [x.studentId, x.reason]));
  expect(skippedReasons.get(s1Id)).toContain('存疑');
  expect(skippedReasons.get(s3Id)).toContain('尚未完成批改');

  // Now teacher resolves s1's needs_review result via PATCH /results/:resultId
  const s1SubId = (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: s1Id }))[0].submissionId!;
  const s1Results = await db.list('questionResults', { submissionId: s1SubId });
  const q1Result = s1Results.find((r) => r.questionNo === '1')!;
  const resolveRes = await teacherReq('PATCH', `/results/${q1Result.id}`, {
    score: 0,
    verdict: 'wrong',
    status: 'ok',
    comment: '核对确认移项错',
  });
  expect(resolveRes.statusCode).toBe(200);

  // Now returning s1 succeeds and syncs s1's personal mistakes!
  const returnS1 = await teacherReq('POST', `/assignments/${asgn.id}/return`, {
    studentIds: [s1Id],
    teacherNote: '核对完毕，加油',
  });
  expect(returnS1.statusCode).toBe(200);
  expect(returnS1.json()).toEqual({ returnedIds: [s1Id], skipped: [] });

  // Student 1 sees score, feedback, can export PDF, and gets personal mistake
  const s1Detail = (await s1.req('GET', `/student/assignments/${asgn.id}`)).json();
  expect(s1Detail.state).toBe('returned');
  expect(s1Detail.canSubmit).toBe(false);
  expect(s1Detail.feedback).toMatchObject({
    totalScore: 5,
    maxScore: 10,
    teacherNote: '核对完毕，加油',
    showAnswers: false,
  });
  // showAnswers=false strictly hides answerLatex, analysisLatex, rubric!
  const s1Q1 = s1Detail.feedback.results.find((r: { questionNo: string }) => r.questionNo === '1');
  expect(s1Q1.stemLatex).toBe('解方程 $2x - 4 = 0$');
  expect(s1Q1.answerLatex).toBe('');
  expect(s1Q1.analysisLatex).toBe('');
  expect(s1Q1.rubric).toEqual([]);

  // Student 1 can export annotated PDF after return
  const pdfRes = await s1.req('GET', `/student/assignments/${asgn.id}/export.pdf?mode=detailed`);
  expect(pdfRes.statusCode).toBe(200);
  expect(pdfRes.headers['content-type']).toContain('application/pdf');

  // Student 1 can view rendered page
  const pageRes = await s1.req('GET', `/student/assignments/${asgn.id}/pages/1?resolution=preview`);
  expect(pageRes.statusCode).toBe(200);
  expect(pageRes.headers['content-type']).toContain('image/jpeg');

  // Student 1 mistakes list & detail hide analysisLatex while showAnswers=false
  const s1Mistakes = (await s1.req('GET', '/student/mistakes')).json();
  expect(s1Mistakes).toHaveLength(1);
  expect(s1Mistakes[0]).toMatchObject({
    analysisLatex: '',
    corrected: false,
    correctionCount: 0,
    source: {
      classId: cls.id,
      className: '高二（3）班',
      assignmentId: asgn.id,
      assignmentTitle: '周测一：方程与函数',
      questionNo: '1',
      showAnswers: false,
    },
  });
  const s1MistakeId = s1Mistakes[0].id;
  expect((await s1.req('GET', `/student/mistakes/${s1MistakeId}`)).json().analysisLatex).toBe('');

  // Teacher enables showAnswers=true -> student immediately sees standard answer/analysis/rubric!
  const patchShow = await teacherReq('PATCH', `/assignments/${asgn.id}`, { showAnswers: true });
  expect(patchShow.statusCode).toBe(200);
  expect(patchShow.json().showAnswers).toBe(true);

  const s1DetailAfterShow = (await s1.req('GET', `/student/assignments/${asgn.id}`)).json();
  const s1Q1Shown = s1DetailAfterShow.feedback.results.find((r: { questionNo: string }) => r.questionNo === '1');
  expect(s1Q1Shown.answerLatex).toBe('$x = 2$');
  expect(s1Q1Shown.analysisLatex).toContain('移项得');
  expect(s1Q1Shown.rubric).toHaveLength(1);
  expect((await s1.req('GET', `/student/mistakes/${s1MistakeId}`)).json().analysisLatex).toContain('移项得');

  // Teacher list endpoint returns accurate aggregate counts
  const listRes = await teacherReq('GET', `/assignments?classId=${cls.id}`);
  expect(listRes.statusCode).toBe(200);
  expect(listRes.json()).toHaveLength(1);
  expect(listRes.json()[0].counts).toMatchObject({
    studentCount: 3,
    submittedCount: 3,
    gradedCount: 2,
    returnedCount: 2,
    needsReviewCount: 0,
  });
});

it('enforces teacher/student mistake isolation, photo corrections, and cross-role/cross-student security matrix', async () => {
  const { teacherReq, registerStudent, db, storage, jobs, wf } = f;

  const clsA = (await teacherReq('POST', '/classes', { name: 'A班' })).json();
  const clsB = (await teacherReq('POST', '/classes', { name: 'B班' })).json();
  const stuA = await registerStudent('student_a', clsA.code);
  const stuB = await registerStudent('student_b', clsA.code);
  const stuOutsider = await registerStudent('student_out', clsB.code);
  const stuAId = stuA.res.json().user.id;

  const asgn = (
    await teacherReq('POST', '/assignments', {
      classId: clsA.id,
      title: '隔离测试作业',
      showAnswers: false,
      attachments: [pngUpload('题图.png')],
    })
  ).json();

  // Outsider cannot view assignment or download attachment
  expect((await stuOutsider.req('GET', `/student/assignments/${asgn.id}`)).statusCode).toBe(403);
  expect((await stuOutsider.req('GET', `/assignments/${asgn.id}/attachments/0`)).statusCode).toBe(403);

  // Student A submits, teacher grades, worker runs, teacher returns
  await stuA.req('POST', `/student/assignments/${asgn.id}/submit`, { files: [pngUpload('a.png')] });
  await teacherReq('POST', `/assignments/${asgn.id}/grade`, { studentIds: [stuAId] });
  await wf.run(jobs[0]);
  await teacherReq('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuAId] });

  // Both teacher AND student A have separate mistakes pointing to the same questionResultId!
  const stuASubId = (await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuAId }))[0].submissionId!;
  const q1 = (await db.list('questionResults', { submissionId: stuASubId })).find((r) => r.questionNo === '1')!;
  const teacherMistakes = await db.list('mistakes', { ownerId: 'teacher-1', questionResultId: q1.id });
  const studentMistakes = await db.list('mistakes', { ownerId: stuAId, questionResultId: q1.id });
  expect(teacherMistakes).toHaveLength(1);
  expect(studentMistakes).toHaveLength(1);
  expect(teacherMistakes[0].id).not.toBe(studentMistakes[0].id);
  const stuMistakeId = studentMistakes[0].id;

  // Student A stars mistake and submits text + PNG photo correction
  expect((await stuA.req('PATCH', `/student/mistakes/${stuMistakeId}`, { favorite: true })).statusCode).toBe(200);

  // Invalid correction payloads rejected
  expect((await stuA.req('POST', `/student/mistakes/${stuMistakeId}/corrections`, { answer: '   ' })).statusCode).toBe(400);
  expect(
    (
      await stuA.req('POST', `/student/mistakes/${stuMistakeId}/corrections`, {
        answer: 'fake image',
        image: { mime: 'image/jpeg', data: Buffer.from('NOT_A_REAL_IMAGE_12345').toString('base64') },
      })
    ).statusCode,
  ).toBe(400);

  const corr1 = await stuA.req('POST', `/student/mistakes/${stuMistakeId}/corrections`, {
    answer: '$2x=4 \\Rightarrow x=2$',
    note: '下次注意符号',
    image: { mime: 'image/png', data: PNG_BYTES.toString('base64') },
  });
  expect(corr1.statusCode).toBe(201);
  expect(corr1.json()).toMatchObject({
    favorite: true,
    corrected: true,
    correctionCount: 1,
    corrections: [
      {
        index: 0,
        answer: '$2x=4 \\Rightarrow x=2$',
        note: '下次注意符号',
        hasImage: true,
        imageMime: 'image/png',
      },
    ],
  });

  // Image-only correction (WebP) also succeeds
  const corr2 = await stuA.req('POST', `/student/mistakes/${stuMistakeId}/corrections`, {
    image: { mime: 'image/webp', data: WEBP_BYTES.toString('base64') },
  });
  expect(corr2.statusCode).toBe(201);
  expect(corr2.json().correctionCount).toBe(2);

  // Student A can read own correction image
  const imgRes = await stuA.req('GET', `/student/mistakes/${stuMistakeId}/corrections/0/image`);
  expect(imgRes.statusCode).toBe(200);
  expect(imgRes.headers['content-type']).toContain('image/png');
  expect(imgRes.headers['x-content-type-options']).toBe('nosniff');
  expect(imgRes.rawPayload.equals(PNG_BYTES)).toBe(true);

  // Filter student mistakes by favorite / corrected / keyword
  expect((await stuA.req('GET', '/student/mistakes?favorite=1&corrected=1')).json()).toHaveLength(1);
  expect((await stuA.req('GET', '/student/mistakes?corrected=0')).json()).toHaveLength(0);

  // Teacher overrides q1 to correct on a returned assignment -> BOTH teacher & student mistakes sync-removed!
  const overrideRes = await teacherReq('PATCH', `/results/${q1.id}`, { score: 5, verdict: 'correct' });
  expect(overrideRes.statusCode).toBe(200);
  expect(await db.list('mistakes', { ownerId: 'teacher-1', questionResultId: q1.id })).toHaveLength(0);
  expect(await db.list('mistakes', { ownerId: stuAId, questionResultId: q1.id })).toHaveLength(0);

  // Teacher undo restores BOTH teacher mistake AND student mistake (including favorite & corrections)
  const undoToken = String(overrideRes.headers['x-undo-token']);
  expect((await teacherReq('POST', `/results/${q1.id}/undo`, { token: undoToken })).statusCode).toBe(200);
  expect(await db.list('mistakes', { ownerId: 'teacher-1', questionResultId: q1.id })).toHaveLength(1);
  const stuMistakeAfterUndo = await db.get('mistakes', stuMistakeId);
  expect(stuMistakeAfterUndo).toBeDefined();
  expect(stuMistakeAfterUndo!.favorite).toBe(true);
  expect(stuMistakeAfterUndo!.corrections).toHaveLength(2);

  // Re-return after teacher marks q1 as partial preserves student favorite & corrections
  await teacherReq('PATCH', `/results/${q1.id}`, { score: 2, verdict: 'partial', comment: '步骤给2分' });
  await teacherReq('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuAId] });
  const stuMistakeAfterReReturn = await db.get('mistakes', stuMistakeId);
  expect(stuMistakeAfterReReturn!.favorite).toBe(true);
  expect(stuMistakeAfterReReturn!.corrections).toHaveLength(2);

  // Cross-student isolation: Student B (same class!) CANNOT access Student A's submission, files, pages, PDF, mistakes, or correction images
  expect((await stuB.req('GET', `/student/assignments/${asgn.id}/files/0`)).statusCode).toBe(404);
  expect((await stuB.req('GET', `/student/assignments/${asgn.id}/pages/1`)).statusCode).toBe(404);
  expect((await stuB.req('GET', `/student/assignments/${asgn.id}/export.pdf`)).statusCode).toBe(404);
  expect((await stuB.req('GET', `/student/mistakes/${stuMistakeId}`)).statusCode).toBe(403);
  expect((await stuB.req('PATCH', `/student/mistakes/${stuMistakeId}`, { favorite: false })).statusCode).toBe(403);
  expect(
    (await stuB.req('POST', `/student/mistakes/${stuMistakeId}/corrections`, { answer: 'hijack' })).statusCode,
  ).toBe(403);
  expect((await stuB.req('GET', `/student/mistakes/${stuMistakeId}/corrections/0/image`)).statusCode).toBe(403);

  // Role isolation: Student CANNOT access any teacher/admin endpoints -> 403
  for (const [method, path] of [
    ['GET', '/assignments'],
    ['GET', `/assignments/${asgn.id}`],
    ['GET', '/batches'],
    ['GET', '/papers'],
    ['GET', '/mistakes'],
    ['GET', '/providers'],
    ['GET', '/classes'],
    ['GET', '/admin/users'],
  ] as const) {
    expect((await stuA.req(method, path)).statusCode).toBe(403);
  }
  expect((await stuA.req('POST', `/mistakes/${stuMistakeId}/hint`, {})).statusCode).toBe(403);

  // Role isolation: Teacher CANNOT access any /student/* endpoints -> 403
  for (const [method, path] of [
    ['GET', '/student/classes'],
    ['GET', '/student/assignments'],
    ['GET', `/student/assignments/${asgn.id}`],
    ['GET', '/student/mistakes'],
    ['GET', `/student/mistakes/${stuMistakeId}`],
  ] as const) {
    expect((await teacherReq(method, path)).statusCode).toBe(403);
  }
  expect((await teacherReq('POST', '/student/classes/join', { classCode: clsA.code })).statusCode).toBe(403);

  // When teacher overrides q1 to correct AND re-returns, student's auto-synced mistake & correction images are cleaned up
  const corrImageKeys = (await db.get('mistakes', stuMistakeId))!
    .corrections.map((c) => c.imageKey)
    .filter((k): k is string => Boolean(k));
  expect(corrImageKeys).toHaveLength(2);
  for (const k of corrImageKeys) expect(storage.has(k)).toBe(true);

  await teacherReq('PATCH', `/results/${q1.id}`, { score: 5, verdict: 'correct' });
  await teacherReq('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuAId] });
  expect(await db.get('mistakes', stuMistakeId)).toBeUndefined();
  for (const k of corrImageKeys) expect(storage.has(k)).toBe(false);

  // Deleting teacher mistake also cleans up any correction image keys
  const teacherMWithImg = await db.put('mistakes', {
    id: randomUUID(),
    ownerId: 'teacher-1',
    title: '含订正图错题',
    stemLatex: 'stem',
    corrections: [{ createdAt: now(), answer: 'ans', imageKey: 'mistakes/t/corrections/x.png', imageMime: 'image/png' }],
    createdAt: now(),
    updatedAt: now(),
  });
  storage.set('mistakes/t/corrections/x.png', PNG_BYTES);
  expect((await teacherReq('DELETE', `/mistakes/${teacherMWithImg.id}`)).statusCode).toBe(204);
  expect(storage.has('mistakes/t/corrections/x.png')).toBe(false);

  // Deleting assignment cleans up batch, assignment_submissions, submissions, attachments, student files, and rendered pages
  const attKey = (await db.get('assignments', asgn.id))!.attachments[0].key;
  const stuSub = (await db.get('submissions', stuASubId))!;
  const stuFileKey = stuSub.sourceFiles[0].key;
  const pagePreviewKey = pageKey('submission', stuSub.renderedPageSetId ?? stuSub.id, 1, 'preview');
  expect(storage.has(attKey)).toBe(true);
  expect(storage.has(stuFileKey)).toBe(true);
  expect(storage.has(pagePreviewKey)).toBe(true);

  expect((await teacherReq('DELETE', `/assignments/${asgn.id}`)).statusCode).toBe(204);
  expect(await db.get('assignments', asgn.id)).toBeUndefined();
  expect(await db.get('batches', asgn.batchId)).toBeUndefined();
  expect(await db.list('assignmentSubmissions', { assignmentId: asgn.id })).toHaveLength(0);
  expect(storage.has(attKey)).toBe(false);
  expect(storage.has(stuFileKey)).toBe(false);
  expect(storage.has(pagePreviewKey)).toBe(false);
});

it('supports retrying failed assignment grading without creating duplicate submissions and respects closed/no-resubmit flags', async () => {
  const { teacherReq, registerStudent, db, jobs, wf } = f;

  const cls = (await teacherReq('POST', '/classes', { name: '重批班' })).json();
  const stu = await registerStudent('stu_retry', cls.code);
  const stuId = stu.res.json().user.id;

  const asgn = (
    await teacherReq('POST', '/assignments', {
      classId: cls.id,
      title: '不允许改交测试',
      allowResubmit: false,
    })
  ).json();

  expect((await stu.req('POST', `/student/assignments/${asgn.id}/submit`, { files: [pngUpload('1.png')] })).statusCode).toBe(201);
  // allowResubmit=false rejects second submit
  expect((await stu.req('POST', `/student/assignments/${asgn.id}/submit`, { files: [pngUpload('2.png')] })).statusCode).toBe(409);

  // Queue grading, then simulate failed grading
  const g1 = await teacherReq('POST', `/assignments/${asgn.id}/grade`, {});
  expect(g1.json().queuedIds).toEqual([stuId]);
  const [asRow1] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuId });
  const firstSubId = asRow1.submissionId!;
  await wf.failGradeJob({ type: 'grade_submission', id: firstSubId, runId: (await db.get('submissions', firstSubId))!.gradingRunId ?? undefined }, 'timeout');
  expect((await db.get('submissions', firstSubId))!.status).toBe('failed');

  // Re-grade without studentIds automatically picks up failed submission and REUSES the exact same submission ID
  const g2 = await teacherReq('POST', `/assignments/${asgn.id}/grade`, {});
  expect(g2.statusCode).toBe(200);
  expect(g2.json().queuedIds).toEqual([stuId]);
  const allBatchSubs = await db.list('submissions', { batchId: asgn.batchId });
  expect(allBatchSubs).toHaveLength(1);
  expect(allBatchSubs[0].id).toBe(firstSubId);
  expect(allBatchSubs[0].status).toBe('queued');

  // Complete grading
  await wf.run(jobs[jobs.length - 1]);
  expect((await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuId }))[0].state).toBe('graded');

  // Close assignment -> another student cannot submit
  const stuLate = await registerStudent('stu_late', cls.code);
  expect((await teacherReq('PATCH', `/assignments/${asgn.id}`, { status: 'closed' })).statusCode).toBe(200);
  expect(
    (await stuLate.req('POST', `/student/assignments/${asgn.id}/submit`, { files: [pngUpload('late.png')] })).statusCode,
  ).toBe(409);
  expect((await stuLate.req('GET', `/student/assignments/${asgn.id}`)).json().canSubmit).toBe(false);
});

it('blocks student resubmit while graded, guards /return state, resets assignmentSubmission on submission delete, and toggles student mistake mastered', async () => {
  const { teacherReq, registerStudent, db, storage, jobs, wf } = f;

  const cls = (await teacherReq('POST', '/classes', { name: '状态机回归班' })).json();
  const stu = await registerStudent('stu_audit', cls.code);
  const stuId = stu.res.json().user.id;

  const asgn = (
    await teacherReq('POST', '/assignments', {
      classId: cls.id,
      title: '状态机回归作业',
      allowResubmit: true,
    })
  ).json();

  // Student submits, teacher grades, worker completes -> state becomes 'graded'
  expect((await stu.req('POST', `/student/assignments/${asgn.id}/submit`, { files: [pngUpload('v1.png')] })).statusCode).toBe(201);
  expect((await teacherReq('POST', `/assignments/${asgn.id}/grade`, { studentIds: [stuId] })).statusCode).toBe(200);
  await wf.run(jobs[0]);

  const [gradedAs] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuId });
  expect(gradedAs.state).toBe('graded');
  const subId = gradedAs.submissionId!;
  const fileKey = gradedAs.files[0].key;
  expect(storage.has(fileKey)).toBe(true);

  // While state === 'graded': canSubmit MUST be false and POST /submit MUST reject with 409
  const detailWhileGraded = (await stu.req('GET', `/student/assignments/${asgn.id}`)).json();
  expect(detailWhileGraded.canSubmit).toBe(false);
  const overwriteRes = await stu.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [jpegUpload('v2-overwrite.jpg')],
  });
  expect(overwriteRes.statusCode).toBe(409);
  expect(overwriteRes.json().error).toBe('你的答卷已完成批改等待发还，暂不可改交');
  // Original file and revision remain intact
  const [stillGradedAs] = await db.list('assignmentSubmissions', { assignmentId: asgn.id, studentId: stuId });
  expect(stillGradedAs.revision).toBe(1);
  expect(stillGradedAs.state).toBe('graded');
  expect(stillGradedAs.files[0].key).toBe(fileKey);

  // Defense-in-depth on /return: even if an assignmentSubmission row were in 'submitted' with a 'done' submissionId, /return must skip it
  await db.put('assignmentSubmissions', { ...stillGradedAs, state: 'submitted' });
  const returnSubmitted = await teacherReq('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuId] });
  expect(returnSubmitted.statusCode).toBe(200);
  expect(returnSubmitted.json().returnedIds).toEqual([]);
  expect(returnSubmitted.json().skipped).toEqual([
    { studentId: stuId, reason: '该答卷当前版本尚未完成批改，请先送批' },
  ]);

  // Restore to 'graded', return to student, and verify student can toggle mastered on own mistake
  await db.put('assignmentSubmissions', { ...stillGradedAs, state: 'graded' });
  const retOk = await teacherReq('POST', `/assignments/${asgn.id}/return`, { studentIds: [stuId] });
  expect(retOk.statusCode).toBe(200);
  expect(retOk.json().returnedIds).toEqual([stuId]);

  const [stuMistake] = (await stu.req('GET', '/student/mistakes')).json();
  expect(stuMistake.mastered).toBe(false);
  const masteredOn = await stu.req('PATCH', `/student/mistakes/${stuMistake.id}`, { mastered: true });
  expect(masteredOn.statusCode).toBe(200);
  expect(masteredOn.json().mastered).toBe(true);
  expect((await stu.req('GET', `/student/mistakes/${stuMistake.id}`)).json().mastered).toBe(true);
  const masteredOff = await stu.req('PATCH', `/student/mistakes/${stuMistake.id}`, { mastered: false });
  expect(masteredOff.statusCode).toBe(200);
  expect(masteredOff.json().mastered).toBe(false);

  // Teacher deletes linked submission via DELETE /submissions/:id -> assignmentSubmission resets cleanly to 'submitted' with submissionId=null and returnedAt=null, preserving student files
  const delSub = await teacherReq('DELETE', `/submissions/${subId}`);
  expect(delSub.statusCode).toBe(204);
  const resetAs = await db.get('assignmentSubmissions', gradedAs.id);
  expect(resetAs).toMatchObject({
    submissionId: null,
    state: 'submitted',
    returnedAt: null,
  });
  expect(storage.has(fileKey)).toBe(true);
  expect((await stu.req('GET', `/student/assignments/${asgn.id}/files/0`)).statusCode).toBe(200);
  // Student can now resubmit again because state is back to 'submitted' and allowResubmit is true
  expect((await stu.req('GET', `/student/assignments/${asgn.id}`)).json().canSubmit).toBe(true);
});

it('supports classless student registration, multi-class join/leave with mistake preservation, and role boundaries', async () => {
  const { teacherReq, anonReq, makeRequester, db, jobs, wf, at } = f;

  // Prepare an admin account for cross-role boundary verification
  await db.put('users', {
    id: 'admin-1',
    username: 'admin1',
    role: 'admin',
    passwordHash: await hashPassword('AdminPass123456!'),
    prefs: {},
    createdAt: at,
  });
  const adminLogin = await anonReq('POST', '/auth/login', {
    username: 'admin1',
    password: 'AdminPass123456!',
  });
  expect(adminLogin.statusCode).toBe(200);
  const adminReq = makeRequester('hongbi_session=' + adminLogin.cookies[0].value);

  const mathCls = (await teacherReq('POST', '/classes', { name: '高一数学班' })).json();
  const physCls = (await teacherReq('POST', '/classes', { name: '高一物理班' })).json();

  // 1. Short invalid classCode -> 400; non-existent 6-digit classCode -> 400
  expect(
    (
      await anonReq('POST', '/auth/register', {
        username: 'stu_short_code',
        password: 'ValidPassword1234',
        classCode: '123',
      })
    ).statusCode,
  ).toBe(400);
  const missingClsRes = await anonReq('POST', '/auth/register', {
    username: 'stu_missing_code',
    password: 'ValidPassword1234',
    classCode: '000000',
  });
  expect(missingClsRes.statusCode).toBe(400);
  expect(missingClsRes.json().error).toContain('班级码无效');

  // 2. Register without classCode (omitted) -> 201 + joinedClass: null
  const freeReg1 = await anonReq('POST', '/auth/register', {
    username: 'stu_free_omit',
    password: 'ValidPassword1234',
  });
  expect(freeReg1.statusCode).toBe(201);
  expect(freeReg1.headers['set-cookie']).toMatch(/HttpOnly.*SameSite=Lax/);
  expect(freeReg1.json()).toMatchObject({
    user: { username: 'stu_free_omit', role: 'student' },
    joinedClass: null,
  });
  const freeReq = makeRequester('hongbi_session=' + freeReg1.cookies[0].value);
  const freeStuId = freeReg1.json().user.id;

  // Register with empty string classCode -> 201 + joinedClass: null
  const freeReg2 = await anonReq('POST', '/auth/register', {
    username: 'stu_free_empty',
    password: 'ValidPassword1234',
    classCode: '',
  });
  expect(freeReg2.statusCode).toBe(201);
  expect(freeReg2.json()).toMatchObject({
    user: { username: 'stu_free_empty', role: 'student' },
    joinedClass: null,
  });

  // Classless student sees empty lists and cannot access teacher/admin routes or unjoined assignments
  expect((await freeReq('GET', '/student/classes')).json()).toEqual([]);
  expect((await freeReq('GET', '/student/assignments')).json()).toEqual([]);
  expect((await freeReq('GET', '/student/mistakes')).json()).toEqual([]);
  expect((await freeReq('GET', '/batches')).statusCode).toBe(403);
  expect((await freeReq('GET', '/admin/users')).statusCode).toBe(403);

  const mathAsgn = (
    await teacherReq('POST', '/assignments', {
      classId: mathCls.id,
      title: '数学函数作业',
    })
  ).json();
  const physAsgn = (
    await teacherReq('POST', '/assignments', {
      classId: physCls.id,
      title: '物理力学作业',
    })
  ).json();
  expect((await freeReq('GET', `/student/assignments/${mathAsgn.id}`)).statusCode).toBe(403);

  // 3. Student joins both math & physics classes
  expect((await freeReq('POST', '/student/classes/join', { classCode: mathCls.code })).statusCode).toBe(200);
  expect((await freeReq('POST', '/student/classes/join', { classCode: physCls.code })).statusCode).toBe(200);
  expect((await freeReq('GET', '/student/classes')).json()).toHaveLength(2);
  expect((await freeReq('GET', '/student/assignments')).json()).toHaveLength(2);

  // Complete a math assignment so a personal mistake + correction is accumulated
  expect(
    (await freeReq('POST', `/student/assignments/${mathAsgn.id}/submit`, { files: [pngUpload('m.png')] })).statusCode,
  ).toBe(201);
  await teacherReq('POST', `/assignments/${mathAsgn.id}/grade`, { studentIds: [freeStuId] });
  await wf.run(jobs[jobs.length - 1]);
  await teacherReq('POST', `/assignments/${mathAsgn.id}/return`, { studentIds: [freeStuId] });

  const mistakesBeforeLeave = (await freeReq('GET', '/student/mistakes')).json();
  expect(mistakesBeforeLeave).toHaveLength(1);
  const mistakeId = mistakesBeforeLeave[0].id;
  expect(
    (
      await freeReq('POST', `/student/mistakes/${mistakeId}/corrections`, {
        answer: '$x = 2$',
        note: '移项要变号',
      })
    ).statusCode,
  ).toBe(201);

  // 4. Student leaves math class via DELETE /student/classes/:id
  const leaveRes = await freeReq('DELETE', `/student/classes/${mathCls.id}`);
  expect(leaveRes.statusCode).toBe(200);
  expect(leaveRes.json()).toEqual({ ok: true });

  // Math class removed, physics class remains
  const classesAfterLeave = (await freeReq('GET', '/student/classes')).json();
  expect(classesAfterLeave).toHaveLength(1);
  expect(classesAfterLeave[0].id).toBe(physCls.id);

  // Teacher publishes a new math assignment -> left student does not see math assignments, still sees physics
  await teacherReq('POST', '/assignments', {
    classId: mathCls.id,
    title: '数学新作业（退班后发布）',
  });
  const assignmentsAfterLeave = (await freeReq('GET', '/student/assignments')).json();
  expect(assignmentsAfterLeave).toHaveLength(1);
  expect(assignmentsAfterLeave[0].id).toBe(physAsgn.id);

  // Personal mistakes & corrections from math class are 100% preserved!
  const mistakesAfterLeave = (await freeReq('GET', '/student/mistakes')).json();
  expect(mistakesAfterLeave).toHaveLength(1);
  expect(mistakesAfterLeave[0].id).toBe(mistakeId);
  expect(mistakesAfterLeave[0].correctionCount).toBe(1);
  expect(mistakesAfterLeave[0].corrections[0].answer).toBe('$x = 2$');

  // Leaving the same class again -> 404
  const leaveAgain = await freeReq('DELETE', `/student/classes/${mathCls.id}`);
  expect(leaveAgain.statusCode).toBe(404);
  expect(leaveAgain.json().error).toContain('未加入该班级');

  // Cross-role security: teacher & admin & unauthenticated cannot call DELETE /student/classes/:id
  expect((await teacherReq('DELETE', `/student/classes/${physCls.id}`)).statusCode).toBe(403);
  expect((await adminReq('DELETE', `/student/classes/${physCls.id}`)).statusCode).toBe(403);
  expect((await anonReq('DELETE', `/student/classes/${physCls.id}`)).statusCode).toBe(401);

  // Student can rejoin math class anytime with the 6-digit code
  const rejoin = await freeReq('POST', '/student/classes/join', { classCode: mathCls.code });
  expect(rejoin.statusCode).toBe(200);
  expect(rejoin.json().joined).toBe(true);
  expect((await freeReq('GET', '/student/classes')).json()).toHaveLength(2);
});

it('links teacher proxy uploads on online assignment batches to assignmentSubmissions, supports return + mistake sync, blocks duplicate proxy upload for online-submitted students, and returns >50 stats samples', async () => {
  const { teacherReq, registerStudent, db, jobs, wf, at } = f;

  const cls = (await teacherReq('POST', '/classes', { name: '高三（1）班' })).json();
  const sProxy = await registerStudent('stu_paper_proxy', cls.code);
  const sOnline = await registerStudent('stu_already_online', cls.code);
  const sProxyId = sProxy.res.json().user.id;
  const sOnlineId = sOnline.res.json().user.id;

  const asgnRes = await teacherReq('POST', '/assignments', {
    classId: cls.id,
    title: '在线作业代传闭环测试',
    showAnswers: true,
  });
  expect(asgnRes.statusCode).toBe(201);
  const asgn = asgnRes.json();

  // 1. sOnline submits online -> teacher proxy upload for sOnline MUST be rejected with 409
  const onlineSub = await sOnline.req('POST', `/student/assignments/${asgn.id}/submit`, {
    files: [pngUpload('online.png')],
  });
  expect(onlineSub.statusCode).toBe(201);

  const dupProxyRes = await teacherReq('POST', `/batches/${asgn.batchId}/submissions`, {
    label: 'stu_already_online',
    studentId: sOnlineId,
    files: [pngUpload('dup-proxy.png')],
  });
  expect(dupProxyRes.statusCode).toBe(409);
  expect(dupProxyRes.json().error).toContain('已提交在线作业');

  // 2. sProxy has NOT submitted online -> teacher proxy upload succeeds and auto-creates assignmentSubmissions
  const proxyRes = await teacherReq('POST', `/batches/${asgn.batchId}/submissions`, {
    label: 'stu_paper_proxy',
    studentId: sProxyId,
    files: [pngUpload('paper-proxy.png')],
  });
  expect(proxyRes.statusCode).toBe(201);
  const proxySub = proxyRes.json();

  const [linkedAsRow] = await db.list('assignmentSubmissions', {
    assignmentId: asgn.id,
    studentId: sProxyId,
  });
  expect(linkedAsRow).toBeDefined();
  expect(linkedAsRow).toMatchObject({
    assignmentId: asgn.id,
    studentId: sProxyId,
    submissionId: proxySub.id,
    state: 'grading',
    note: '教师代传纸质答卷',
    revision: 1,
  });

  // Duplicate second proxy upload for sProxy is also rejected with 409
  const secondProxy = await teacherReq('POST', `/batches/${asgn.batchId}/submissions`, {
    label: 'stu_paper_proxy',
    studentId: sProxyId,
    files: [pngUpload('paper-proxy-2.png')],
  });
  expect(secondProxy.statusCode).toBe(409);

  // Worker completes grading -> assignmentSubmissions auto-advances from 'grading' to 'graded'
  const proxyJob = jobs.find((j) => j.type === 'grade_submission' && j.id === proxySub.id)!;
  expect(proxyJob).toBeDefined();
  await wf.run(proxyJob);

  const asgnAfterGrade = (await teacherReq('GET', `/assignments/${asgn.id}`)).json();
  const proxyRosterRow = asgnAfterGrade.roster.find((r: { studentId: string }) => r.studentId === sProxyId);
  expect(proxyRosterRow).toMatchObject({
    state: 'graded',
    submissionId: proxySub.id,
    submissionStatus: 'done',
    totalScore: 5,
    maxScore: 10,
    needsReviewCount: 0,
  });

  // Teacher returns the graded proxy submission -> student receives feedback & synced personal mistakes
  const returnRes = await teacherReq('POST', `/assignments/${asgn.id}/return`, {
    studentIds: [sProxyId],
    teacherNote: '纸质答卷已代录入并批改发还',
  });
  expect(returnRes.statusCode).toBe(200);
  expect(returnRes.json()).toEqual({ returnedIds: [sProxyId], skipped: [] });

  const stuDetail = (await sProxy.req('GET', `/student/assignments/${asgn.id}`)).json();
  expect(stuDetail.state).toBe('returned');
  expect(stuDetail.feedback).toMatchObject({
    totalScore: 5,
    maxScore: 10,
    teacherNote: '纸质答卷已代录入并批改发还',
  });
  const stuMistakes = (await sProxy.req('GET', '/student/mistakes')).json();
  expect(stuMistakes).toHaveLength(1);

  // 3. Large class (60 done submissions): GET /batches/:id/stats returns all 60 student samples without truncating at 50
  for (let i = 0; i < 60; i++) {
    const sid = `sub-large-${i}`;
    await db.put('submissions', {
      id: sid,
      batchId: asgn.batchId,
      studentId: null,
      label: `学生${String(i + 1).padStart(2, '0')}`,
      sourceFiles: [{ key: `k/${i}.png`, mime: 'image/png', name: `${i}.png`, bytes: 10 }],
      status: 'done',
      pageCount: 1,
      totalScore: 5,
      maxScore: 5,
      needsReviewCount: 0,
      exportKey: null,
      exportDetailedKey: null,
      answerSheetWarning: null,
      progressText: '批改完成',
      error: null,
      createdAt: at,
      updatedAt: at,
    });
    await db.put('questionResults', {
      id: `qr-large-${i}`,
      submissionId: sid,
      paperQuestionId: null,
      orderIndex: 0,
      questionNo: '99',
      page: 1,
      pages: [1],
      anchorY: 100,
      verdict: i % 2 === 0 ? 'correct' : 'wrong',
      score: i % 2 === 0 ? 5 : 0,
      maxScore: 5,
      status: 'ok',
      studentAnswerLatex: 'x=1',
      studentSteps: [],
      stepScores: [],
      stepScoresOverridden: false,
      errorTag: null,
      comment: '',
      wrongExcerptLatex: null,
      teacherOverridden: false,
      aiMeta: null,
      recheck: null,
      updatedAt: at,
    });
  }

  const statsRes = await teacherReq('GET', `/batches/${asgn.batchId}/stats`);
  expect(statsRes.statusCode).toBe(200);
  const q99Stat = statsRes.json().find((s: { questionNo: string }) => s.questionNo === '99');
  expect(q99Stat).toBeDefined();
  expect(q99Stat.count).toBe(60);
  expect(q99Stat.samples).toHaveLength(60);

  // 4. GET /assignments?batchId=... narrows directly to the target batch
  const byBatch = await teacherReq('GET', `/assignments?batchId=${asgn.batchId}`);
  expect(byBatch.statusCode).toBe(200);
  expect((byBatch.json() as Array<{ id: string }>).map((a) => a.id)).toEqual([asgn.id]);
  const missingBatch = await teacherReq('GET', '/assignments?batchId=nonexistent-batch');
  expect(missingBatch.statusCode).toBe(200);
  expect(missingBatch.json()).toEqual([]);
});
