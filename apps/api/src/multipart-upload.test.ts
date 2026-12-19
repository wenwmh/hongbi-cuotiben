import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories, migrate, pgFromEnv } from '@hongbi/db';
import type { PgRepositories, Repositories } from '@hongbi/db';
import { hashPassword, LocalFsStorageAdapter, PyToolsClient, SecretBox } from '@hongbi/grading-core';
import type { StorageAdapter } from '@hongbi/grading-core';
import { z } from '@hongbi/schema';
import { LocalEvents, Workflow, now } from '@hongbi/worker';
import type { Job } from '@hongbi/worker';
import { buildApi } from './index.js';
import {
  MAX_IMAGE_SINGLE_FILE_BYTES,
  MAX_PDF_SINGLE_FILE_BYTES,
  MAX_TOTAL_UPLOAD_BYTES,
  UploadConcurrencyLimiter,
  parseMultipartUpload,
  persistStagedUploads,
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

  it('rejects oversized JSON on /api/auth/logout (>64 KiB) and /api/classes (>2 MiB) with 413', async () => {
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ pad: 'a'.repeat(80_000) }),
    });
    expect(logoutRes.status).toBe(413);

    const classesRes = await fetch(`${baseUrl}/api/classes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: teacherCookie,
      },
      body: JSON.stringify({ name: 'x'.repeat(2_200_000) }),
    });
    expect(classesRes.status).toBe(413);
  });

  it('rejects truncated metadata field (>2 MiB) with 413 and accepts application/json metadata part', async () => {
    const beforeTmp = await listUploadTempDirs();

    // 1. Metadata > 2 MiB triggers valueTruncated -> 413
    const hugeMetaForm = new FormData();
    hugeMetaForm.append('metadata', JSON.stringify({ title: 'a'.repeat(2_200_000), subject: '数学' }));
    hugeMetaForm.append('sourceFiles', toBlob(makeExactPdf(4096, 'trunc'), 'application/pdf'), 't.pdf');
    const truncRes = await postMultipart('/papers', hugeMetaForm, teacherCookie);
    expect(truncRes.status).toBe(413);

    // 2. Explicit Content-Type: application/json on metadata text part (no filename)
    const boundary = '----HongbiJsonMetaBoundary71';
    const pdfBytes = makeExactPdf(2048, 'json-meta');
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="metadata"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${JSON.stringify({ title: 'JSON元数据段试卷', subject: '数学' })}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="sourceFiles"; filename="doc.pdf"\r\n` +
          `Content-Type: application/pdf\r\n\r\n`,
      ),
      pdfBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const jsonMetaRes = await fetch(`${baseUrl}/api/papers`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        Cookie: teacherCookie,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    expect(jsonMetaRes.status).toBe(201);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);
  });

  it('keeps requestFingerprint identical across JSON and multipart for batches and submissions', async () => {
    const refPdf = makeExactPdf(4096, 'cross-proto-ref');
    const batchReqId = randomUUID();

    // 1. Create batch via JSON, then replay exact same requestId + file via multipart -> 200
    const jsonBatchRes = await fetch(`${baseUrl}/api/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: teacherCookie,
      },
      body: JSON.stringify({
        requestId: batchReqId,
        title: '跨协议幂等批次',
        classId,
        referenceText: '同一份说明',
        referenceFiles: [{ name: 'ref.pdf', mime: 'application/pdf', data: refPdf.toString('base64') }],
      }),
    });
    expect(jsonBatchRes.status).toBe(201);
    const createdBatch = (await jsonBatchRes.json()) as { id: string };

    const mpBatchForm = new FormData();
    mpBatchForm.append(
      'metadata',
      JSON.stringify({
        requestId: batchReqId,
        title: '跨协议幂等批次',
        classId,
        referenceText: '同一份说明',
      }),
    );
    mpBatchForm.append('referenceFiles', toBlob(refPdf, 'application/pdf'), 'ref.pdf');
    const mpReplay = await postMultipart('/batches', mpBatchForm, teacherCookie);
    expect(mpReplay.status).toBe(200);
    expect(mpReplay.body.id).toBe(createdBatch.id);

    // 2. Create submission via multipart, then replay exact same requestId + file via JSON -> 200
    const subPdf = makeExactPdf(4096, 'cross-proto-sub');
    const subReqId = randomUUID();
    const mpSubForm = new FormData();
    mpSubForm.append('metadata', JSON.stringify({ requestId: subReqId, label: '李四', studentId: null }));
    mpSubForm.append('files', toBlob(subPdf, 'application/pdf'), 'ls.pdf');
    const mpSubRes = await postMultipart(`/batches/${createdBatch.id}/submissions`, mpSubForm, teacherCookie);
    expect(mpSubRes.status).toBe(201);
    const createdSubId = String(mpSubRes.body.id);

    const jsonSubReplay = await fetch(`${baseUrl}/api/batches/${createdBatch.id}/submissions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: teacherCookie,
      },
      body: JSON.stringify({
        requestId: subReqId,
        label: '李四',
        studentId: null,
        files: [{ name: 'ls.pdf', mime: 'application/pdf', data: subPdf.toString('base64') }],
      }),
    });
    expect(jsonSubReplay.status).toBe(200);
    const replayedSub = (await jsonSubReplay.json()) as { id: string };
    expect(replayedSub.id).toBe(createdSubId);

    // 3. Pre-stream state guard on POST /api/submissions/:id/run rejects done/queued submissions with 409 before writing temp files
    const beforeTmp = await listUploadTempDirs();
    const beforeStorage = await listStorageFiles(storageDir);
    const badRetryForm = new FormData();
    badRetryForm.append('metadata', JSON.stringify({ label: '不允许覆盖' }));
    badRetryForm.append('files', toBlob(makeExactPdf(4096, 'blocked-retry'), 'application/pdf'), 'x.pdf');
    const badRetryRes = await postMultipart(`/submissions/${createdSubId}/run`, badRetryForm, teacherCookie);
    expect(badRetryRes.status).toBe(409);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);
    expect(await listStorageFiles(storageDir)).toEqual(beforeStorage);
  });

  it('enforces UploadConcurrencyLimiter slot handoff, disconnect eviction, mkdtemp failure release, and ENOSPC stream cleanup', async () => {
    // 1. Direct slot handoff: concurrent active count must never exceed maxConcurrent
    const limiter = new UploadConcurrencyLimiter(1, 4, 5_000);
    const rel1 = await limiter.acquire();
    expect(limiter.activeCount).toBe(1);
    const p2 = limiter.acquire();
    const p3 = limiter.acquire();
    expect(limiter.queuedCount).toBe(2);

    rel1();
    // Immediately after handoff, activeCount stays 1 (not 0), so a racing acquire() must queue instead of jumping ahead
    expect(limiter.activeCount).toBe(1);
    const p4 = limiter.acquire();
    expect(limiter.activeCount).toBe(1);

    const rel2 = await p2;
    expect(limiter.activeCount).toBe(1);
    rel2();
    const rel3 = await p3;
    rel3();
    const rel4 = await p4;
    rel4();
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);

    // 2. Client disconnect evicts queued waiter immediately
    const hold = await limiter.acquire();
    const disconnectEmitter = new EventEmitter();
    const queuedPromise = limiter.acquire(disconnectEmitter);
    expect(limiter.queuedCount).toBe(1);
    disconnectEmitter.emit('close');
    await expect(queuedPromise).rejects.toMatchObject({ statusCode: 408 });
    expect(limiter.queuedCount).toBe(0);
    hold();
    expect(limiter.activeCount).toBe(0);

    // 3. mkdtemp failure releases acquired concurrency slot (no leak/deadlock)
    const fakeReqBase = {
      raw: new EventEmitter(),
      parts: () => (async function* () {})(),
    } as unknown as FastifyRequest;
    await expect(
      parseMultipartUpload(fakeReqBase, {
        metaSchema: z.object({}),
        fileFields: { files: { min: 0, max: 1 } },
        fsHooks: {
          limiter,
          makeTempDir: async () => {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          },
        },
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(limiter.activeCount).toBe(0);

    // 4. WriteStream error (e.g. ENOSPC) is caught without unhandled 'error' event and cleans up temp dir
    const beforeTmp = await listUploadTempDirs();
    const fakePdf = makeExactPdf(8192, 'enospc');
    const failingReq = {
      raw: new EventEmitter(),
      parts: () =>
        (async function* () {
          yield {
            type: 'file',
            fieldname: 'files',
            filename: 'enospc.pdf',
            mimetype: 'application/pdf',
            file: Readable.from([fakePdf.subarray(0, 4096), fakePdf.subarray(4096)]),
          };
        })(),
    } as unknown as FastifyRequest;

    await expect(
      parseMultipartUpload(failingReq, {
        metaSchema: z.object({}),
        fileFields: { files: { min: 1, max: 1 } },
        fsHooks: {
          limiter,
          createFileStream: () => {
            const ws = new Writable({
              write(_chunk, _enc, cb) {
                cb(Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' }));
              },
            });
            return ws as unknown as WriteStream;
          },
        },
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(limiter.activeCount).toBe(0);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);

    // 5. persistStagedUploads deletes attemptedKeys even if putFile rejects mid-flight
    const deletedKeys: string[] = [];
    const flakyStorage: StorageAdapter = {
      put: async () => {},
      putFile: async () => {
        throw new Error('simulated S3 timeout after partial write');
      },
      get: async () => Buffer.alloc(0),
      delete: async (k) => {
        deletedKeys.push(k);
      },
    };
    await expect(
      persistStagedUploads(
        flakyStorage,
        [{ field: 'files', name: 'a.pdf', mime: 'application/pdf', bytes: 100, sha256: 'abc', tempPath: '/nonexistent' }],
        'originals/test',
      ),
    ).rejects.toThrow(/simulated S3 timeout/);
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toMatch(/^originals\/test\//);
  });

  it('rejects rate-limited multipart upload before writing temp files or storage objects', async () => {
    const suffix = randomUUID().slice(0, 8);
    const spamTeacherName = `mp_spam_${suffix}`;
    const spamTeacherId = randomUUID();
    const password = 'ValidPassword123456!';
    await db.put('users', {
      id: spamTeacherId,
      username: spamTeacherName,
      role: 'teacher',
      passwordHash: await hashPassword(password),
      prefs: { locale: 'zh-CN' },
      disabled: false,
      createdAt: now(),
    });
    const spamCookie = await loginAs(spamTeacherName, password);

    // Exhaust upload limiter (120/min) via lightweight multipart requests with empty invalid metadata
    for (let i = 0; i < 120; i++) {
      const f = new FormData();
      f.append('metadata', JSON.stringify({ title: '', subject: '' }));
      const r = await postMultipart('/assignments', f, spamCookie);
      expect(r.status).not.toBe(429);
    }

    const beforeTmp = await listUploadTempDirs();
    const beforeStorage = await listStorageFiles(storageDir);
    const blockedForm = new FormData();
    blockedForm.append('metadata', JSON.stringify({ title: '限流后测试', subject: '数学' }));
    blockedForm.append('sourceFiles', toBlob(makeExactPdf(4096, 'rate-limited'), 'application/pdf'), 'rl.pdf');
    const blockedRes = await postMultipart('/papers', blockedForm, spamCookie);
    expect(blockedRes.status).toBe(429);
    expect(await listUploadTempDirs()).toEqual(beforeTmp);
    expect(await listStorageFiles(storageDir)).toEqual(beforeStorage);
  });
});
