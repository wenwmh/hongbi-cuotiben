import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { PgRepositories, Repositories } from '@hongbi/db';
import { hashPassword, LocalFsStorageAdapter, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import {
  MAX_IMAGE_SINGLE_FILE_BYTES,
  MAX_PDF_SINGLE_FILE_BYTES,
  MAX_TOTAL_UPLOAD_BYTES,
} from './multipart-upload.js';

const MIB = 1024 * 1024;
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');

function makeExactPdf(sizeBytes: number, marker = 'synthetic'): Buffer {
  const head = Buffer.from(`%PDF-1.4\n%${marker}\n`);
  const tail = Buffer.from('\n%%EOF\n');
  const buf = Buffer.alloc(sizeBytes, 0x30); // '0'
  head.copy(buf, 0);
  tail.copy(buf, sizeBytes - tail.length);
  return buf;
}

function makeExactPng(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes, 0x41);
  PNG_HEADER.copy(buf, 0);
  return buf;
}

function toBlob(buf: Buffer, type: string): Blob {
  return new Blob([buf as unknown as BlobPart], { type });
}

async function listUploadTempDirs(): Promise<Set<string>> {
  const entries = await readdir(tmpdir());
  return new Set(entries.filter((name) => name.startsWith('hongbi-upload-')));
}

async function listStorageFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(cur: string) {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) await walk(full);
      else out.push(full);
    }
  }
  await walk(dir);
  return out;
}

describe('multipart/form-data streaming upload & 50 MiB PDF / 64 MiB total limits', () => {
  let db: Repositories;
  let pgDb: PgRepositories | undefined;
  let storageDir: string;
  let storage: LocalFsStorageAdapter;
  let app: Awaited<ReturnType<typeof buildApi>>;
  let baseUrl: string;
  let teacherId: string;
  let studentId: string;
  let classId: string;
  let teacherCookie: string;
  let studentCookie: string;
  const jobs: Job[] = [];

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    const match = setCookie.match(/hongbi_session=([^;]+)/);
    expect(match?.[1]).toBeTruthy();
    return `hongbi_session=${match![1]}`;
  }

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'hongbi-mp-storage-'));
    storage = new LocalFsStorageAdapter(storageDir);
    if (process.env.TEST_DATABASE_URL) {
      await migrate(process.env.TEST_DATABASE_URL);
      pgDb = pgFromEnv({ DATABASE_URL: process.env.TEST_DATABASE_URL });
      db = pgDb;
    } else {
      db = new MemoryRepositories();
    }

    const py = new PyToolsClient('http://unused');
    vi.spyOn(py, 'pageCount').mockResolvedValue(1);

    const box = new SecretBox(randomBytes(32).toString('hex'));
    const workflow = new Workflow({
      db,
      storage,
      py,
      events: new LocalEvents(),
      resolveModel: async () => undefined,
      embed: async () => [],
    });

    app = await buildApi({
      workflow,
      dispatcher: {
        enqueue: async (job) => {
          jobs.push(job);
        },
      },
      box,
      secureCookie: false,
      disableCatalogBackgroundSync: true,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind API server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const suffix = randomUUID().slice(0, 8);
    const teacherName = `mp_teacher_${suffix}`;
    const studentName = `mp_student_${suffix}`;
    const password = 'ValidPassword123456!';
    const passwordHash = await hashPassword(password);
    const at = now();

    teacherId = randomUUID();
    studentId = randomUUID();
    classId = randomUUID();

    await db.put('users', {
      id: teacherId,
      username: teacherName,
      role: 'teacher',
      passwordHash,
      prefs: { locale: 'zh-CN' },
      disabled: false,
      createdAt: at,
    });
    await db.put('users', {
      id: studentId,
      username: studentName,
      role: 'student',
      passwordHash,
      prefs: { locale: 'zh-CN' },
      disabled: false,
      createdAt: at,
    });
    await db.put('classes', {
      id: classId,
      ownerId: teacherId,
      name: `测试班_${suffix}`,
      code: String(Math.floor(100000 + Math.random() * 900000)),
      createdAt: at,
    });
    await db.put('memberships', {
      id: randomUUID(),
      classId,
      studentId,
      joinedAt: at,
    });

    teacherCookie = await loginAs(teacherName, password);
    studentCookie = await loginAs(studentName, password);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pgDb?.close();
    if (storageDir) await rm(storageDir, { recursive: true, force: true });
  });

  async function postMultipart(
    path: string,
    form: FormData,
    cookie?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api${path}`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: form,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  }

  it('rejects unauthenticated multipart upload with 401 before writing temp files or storage objects', async () => {
    const beforeTmp = await listUploadTempDirs();
    const beforeStorage = await listStorageFiles(storageDir);

    const form = new FormData();
    form.append('metadata', JSON.stringify({ title: '未登录测试卷', subject: '数学' }));
    form.append(
      'sourceFiles',
      toBlob(makeExactPdf(2 * MIB, 'unauth'), 'application/pdf'),
      'unauth.pdf',
    );

    const res = await postMultipart('/papers', form);
    expect(res.status).toBe(401);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);
    expect(await listStorageFiles(storageDir)).toEqual(beforeStorage);
  });

  it('keeps tight JSON bodyLimit on non-upload endpoints and returns clear Chinese 413 message', async () => {
    const oversizedLogin = JSON.stringify({
      username: 'teacher',
      password: 'x'.repeat(100_000),
    });
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: oversizedLogin,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('超出大小限制');
    expect(body.error).not.toBe('请求无效');
  });

  it('accepts 25 MiB, 40 MiB, exact 50 MiB PDFs and exact 50 MiB + 14 MiB (= 64 MiB) combined upload', async () => {
    const beforeTmp = await listUploadTempDirs();

    for (const sizeMib of [25, 40, 50]) {
      const form = new FormData();
      form.append('metadata', JSON.stringify({ title: `大型试卷_${sizeMib}MiB`, subject: '数学' }));
      const pdfBuf = makeExactPdf(sizeMib * MIB, `paper-${sizeMib}m`);
      form.append('sourceFiles', toBlob(pdfBuf, 'application/pdf'), `exam-${sizeMib}m.pdf`);

      const res = await postMultipart('/papers', form, teacherCookie);
      expect(res.status, `size=${sizeMib}MiB`).toBe(201);
      const sourceFiles = res.body.sourceFiles as Array<{ bytes: number; mime: string; key: string }>;
      expect(sourceFiles).toHaveLength(1);
      expect(sourceFiles[0].bytes).toBe(sizeMib * MIB);
      expect(sourceFiles[0].mime).toBe('application/pdf');
      // Verify stored file is readable via LocalFsStorageAdapter
      const stored = await storage.get(sourceFiles[0].key, MAX_PDF_SINGLE_FILE_BYTES);
      expect(stored.length).toBe(sizeMib * MIB);
    }

    // Exact 50 MiB source PDF + 14 MiB answer PDF = exact 64 MiB total
    const comboForm = new FormData();
    comboForm.append('metadata', JSON.stringify({ title: '64MiB组合试卷', subject: '物理' }));
    comboForm.append(
      'sourceFiles',
      toBlob(makeExactPdf(50 * MIB, 'combo-50m'), 'application/pdf'),
      'exam-50m.pdf',
    );
    comboForm.append(
      'answerFiles',
      toBlob(makeExactPdf(14 * MIB, 'combo-14m'), 'application/pdf'),
      'answer-14m.pdf',
    );
    const comboRes = await postMultipart('/papers', comboForm, teacherCookie);
    expect(comboRes.status).toBe(201);
    const comboSources = comboRes.body.sourceFiles as Array<{ bytes: number }>;
    const comboAnswers = comboRes.body.answerFiles as Array<{ bytes: number }>;
    expect(comboSources[0].bytes + comboAnswers[0].bytes).toBe(MAX_TOTAL_UPLOAD_BYTES);

    expect(await listUploadTempDirs()).toEqual(beforeTmp);
  }, 60_000);

  it('rejects 50 MiB + 1 B PDF, 20 MiB + 1 B image, and 64 MiB + 1 B total with 413 and cleans temp dirs', async () => {
    const beforeTmp = await listUploadTempDirs();

    // 1. 50 MiB + 1 byte PDF
    const overPdf = new FormData();
    overPdf.append('metadata', JSON.stringify({ title: '超限PDF', subject: '数学' }));
    overPdf.append(
      'sourceFiles',
      toBlob(makeExactPdf(MAX_PDF_SINGLE_FILE_BYTES + 1, 'over-pdf'), 'application/pdf'),
      'over-50m.pdf',
    );
    const resPdf = await postMultipart('/papers', overPdf, teacherCookie);
    expect(resPdf.status).toBe(413);
    expect(String(resPdf.body.error ?? '')).toContain('50 MB');

    // 2. 20 MiB + 1 byte PNG image
    const overImg = new FormData();
    overImg.append('metadata', JSON.stringify({ title: '超限图片', subject: '数学' }));
    overImg.append(
      'sourceFiles',
      toBlob(makeExactPng(MAX_IMAGE_SINGLE_FILE_BYTES + 1), 'image/png'),
      'over-20m.png',
    );
    const resImg = await postMultipart('/papers', overImg, teacherCookie);
    expect(resImg.status).toBe(413);
    expect(String(resImg.body.error ?? '')).toContain('20 MB');

    // 3. 50 MiB PDF + (14 MiB + 1 B) answer PDF = 64 MiB + 1 B total
    const overTotal = new FormData();
    overTotal.append('metadata', JSON.stringify({ title: '超限总量', subject: '数学' }));
    overTotal.append(
      'sourceFiles',
      toBlob(makeExactPdf(50 * MIB, 'total-50m'), 'application/pdf'),
      'src-50m.pdf',
    );
    overTotal.append(
      'answerFiles',
      toBlob(makeExactPdf(14 * MIB + 1, 'total-14m1b'), 'application/pdf'),
      'ans-14m1b.pdf',
    );
    const resTotal = await postMultipart('/papers', overTotal, teacherCookie);
    expect(resTotal.status).toBe(413);
    expect(String(resTotal.body.error ?? '')).toContain('64 MB');

    expect(await listUploadTempDirs()).toEqual(beforeTmp);
  }, 60_000);

  it('cleans up temp files and storage keys when a downstream DB/business validation fails', async () => {
    const beforeTmp = await listUploadTempDirs();
    const beforeStorage = await listStorageFiles(storageDir);

    // 1. Pre-storage validation error (invalid promptTemplateId) -> 0 temp dirs & 0 storage files
    const form = new FormData();
    form.append(
      'metadata',
      JSON.stringify({
        title: '异常回滚试卷',
        subject: '数学',
        promptTemplateId: 'non-existent-template-id',
      }),
    );
    form.append(
      'sourceFiles',
      toBlob(makeExactPdf(1 * MIB, 'rollback'), 'application/pdf'),
      'rollback.pdf',
    );
    const res = await postMultipart('/papers', form, teacherCookie);
    expect(res.status).toBe(400);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);
    expect(await listStorageFiles(storageDir)).toEqual(beforeStorage);

    // 2. Post-storage DB transaction failure -> already-written storage keys must be rolled back too
    const txSpy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('synthetic db failure'));
    try {
      const form2 = new FormData();
      form2.append('metadata', JSON.stringify({ title: 'DB异常回滚试卷', subject: '数学' }));
      form2.append(
        'sourceFiles',
        toBlob(makeExactPdf(1 * MIB, 'db-rollback'), 'application/pdf'),
        'db-rollback.pdf',
      );
      const res2 = await postMultipart('/papers', form2, teacherCookie);
      expect(res2.status).toBe(500);
      expect(await listUploadTempDirs()).toEqual(beforeTmp);
      expect(await listStorageFiles(storageDir)).toEqual(beforeStorage);
    } finally {
      txSpy.mockRestore();
    }
  });

  it('supports all 7 upload routes via multipart/form-data including idempotency, retry, promote-paper, assignments, and student 50 MiB PDF submission', async () => {
    const beforeTmp = await listUploadTempDirs();

    // Route 2: POST /api/batches with referenceFiles + idempotent requestId fingerprint
    const batchRequestId = randomUUID();
    const refPdf = makeExactPdf(1 * MIB, 'batch-ref');
    const makeBatchForm = (refBuf: Buffer) => {
      const f = new FormData();
      f.append(
        'metadata',
        JSON.stringify({
          requestId: batchRequestId,
          title: 'Multipart 批次',
          classId,
          referenceText: '参考说明',
        }),
      );
      f.append('referenceFiles', toBlob(refBuf, 'application/pdf'), 'ref.pdf');
      return f;
    };
    const batchRes1 = await postMultipart('/batches', makeBatchForm(refPdf), teacherCookie);
    expect(batchRes1.status).toBe(201);
    const batchId = String(batchRes1.body.id);

    // Replay same requestId + same file -> 200 idempotent hit
    const batchResReplay = await postMultipart('/batches', makeBatchForm(refPdf), teacherCookie);
    expect(batchResReplay.status).toBe(200);
    expect(batchResReplay.body.id).toBe(batchId);

    // Replay same requestId + altered file bytes -> 409 conflict
    const batchResConflict = await postMultipart(
      '/batches',
      makeBatchForm(makeExactPdf(1 * MIB, 'batch-ref-modified')),
      teacherCookie,
    );
    expect(batchResConflict.status).toBe(409);

    // Route 3: POST /api/batches/:id/submissions with idempotent requestId
    const subRequestId = randomUUID();
    const subPdf = makeExactPdf(2 * MIB, 'sub-v1');
    const makeSubForm = (buf: Buffer) => {
      const f = new FormData();
      f.append('metadata', JSON.stringify({ requestId: subRequestId, label: '张三答卷', studentId: null }));
      f.append('files', toBlob(buf, 'application/pdf'), 'zs.pdf');
      return f;
    };
    const subRes1 = await postMultipart(`/batches/${batchId}/submissions`, makeSubForm(subPdf), teacherCookie);
    expect(subRes1.status).toBe(201);
    const subId = String(subRes1.body.id);

    const subReplay = await postMultipart(`/batches/${batchId}/submissions`, makeSubForm(subPdf), teacherCookie);
    expect(subReplay.status).toBe(200);
    expect(subReplay.body.id).toBe(subId);

    const subConflict = await postMultipart(
      `/batches/${batchId}/submissions`,
      makeSubForm(makeExactPdf(2 * MIB, 'sub-v1-changed')),
      teacherCookie,
    );
    expect(subConflict.status).toBe(409);

    // Route 4: POST /api/submissions/:id/run (failed submission retry with multipart files)
    const liveSub = await db.get('submissions', subId);
    expect(liveSub).toBeTruthy();
    await db.put('submissions', { ...liveSub!, status: 'failed', pageCount: 0, error: 'synthetic fail' });

    const retryForm = new FormData();
    retryForm.append('metadata', JSON.stringify({ label: '张三答卷重传', sourceRevision: randomUUID() }));
    retryForm.append(
      'files',
      toBlob(makeExactPdf(3 * MIB, 'sub-retry'), 'application/pdf'),
      'zs-retry.pdf',
    );
    const retryRes = await postMultipart(`/submissions/${subId}/run`, retryForm, teacherCookie);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.status).toBe('queued');
    expect((retryRes.body.sourceFiles as Array<{ bytes: number }>)[0].bytes).toBe(3 * MIB);

    // Route 5: POST /api/batches/:id/promote-paper with multipart overrideSourceFiles
    const promoteForm = new FormData();
    promoteForm.append(
      'metadata',
      JSON.stringify({
        title: '固化空白原卷',
        subject: '数学',
        extractWithAi: true,
        sourceKind: 'library',
      }),
    );
    promoteForm.append(
      'overrideSourceFiles',
      toBlob(makeExactPdf(2 * MIB, 'blank-override'), 'application/pdf'),
      'blank.pdf',
    );
    const promoteRes = await postMultipart(`/batches/${batchId}/promote-paper`, promoteForm, teacherCookie);
    expect(promoteRes.status).toBe(201);
    const promotedPaper = promoteRes.body.paper as { sourceFiles: Array<{ bytes: number }> };
    expect(promotedPaper.sourceFiles[0].bytes).toBe(2 * MIB);

    // Route 6: POST /api/assignments with multipart attachments
    const asgnForm = new FormData();
    asgnForm.append(
      'metadata',
      JSON.stringify({
        classId,
        title: '周末大卷作业',
        description: '请上传 PDF 解答',
        allowResubmit: true,
        showAnswers: false,
      }),
    );
    asgnForm.append(
      'attachments',
      toBlob(makeExactPdf(2 * MIB, 'asgn-att'), 'application/pdf'),
      'homework-sheet.pdf',
    );
    const asgnRes = await postMultipart('/assignments', asgnForm, teacherCookie);
    expect(asgnRes.status).toBe(201);
    const assignmentId = String(asgnRes.body.id);

    // Route 7: POST /api/student/assignments/:id/submit with exact 50 MiB PDF
    const stuForm = new FormData();
    stuForm.append('metadata', JSON.stringify({ note: '已完成全部题目' }));
    stuForm.append(
      'files',
      toBlob(makeExactPdf(MAX_PDF_SINGLE_FILE_BYTES, 'student-50m'), 'application/pdf'),
      'student-solution-50m.pdf',
    );
    const stuRes = await postMultipart(`/student/assignments/${assignmentId}/submit`, stuForm, studentCookie);
    expect(stuRes.status).toBe(201);
    const stuFiles = stuRes.body.files as Array<{ bytes: number; mime: string }>;
    expect(stuFiles).toHaveLength(1);
    expect(stuFiles[0].bytes).toBe(MAX_PDF_SINGLE_FILE_BYTES);
    expect(stuFiles[0].mime).toBe('application/pdf');

    // Student >50 MiB PDF rejected with 413
    const stuOver = new FormData();
    stuOver.append('metadata', JSON.stringify({ note: '超限' }));
    stuOver.append(
      'files',
      toBlob(makeExactPdf(MAX_PDF_SINGLE_FILE_BYTES + 1, 'student-over'), 'application/pdf'),
      'student-over.pdf',
    );
    const stuOverRes = await postMultipart(`/student/assignments/${assignmentId}/submit`, stuOver, studentCookie);
    expect(stuOverRes.status).toBe(413);

    expect(await listUploadTempDirs()).toEqual(beforeTmp);
  }, 60_000);
});
