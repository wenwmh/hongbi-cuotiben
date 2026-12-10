import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepositories } from '@hongbi/db';
import { PyToolsClient } from '@hongbi/grading-core';
import type { Annotation, StorageAdapter } from '@hongbi/grading-core';
import type { EntityInput, ProgressEvent } from '@hongbi/schema';
import { LocalEvents, Workflow } from '@hongbi/worker';
import type { Events } from '@hongbi/worker';
import { closeAllSseStreams, decodeValidatedUploads, saveUploads, streamEvents } from './assets.js';
import { HttpError } from './context.js';
import { exportBatch, exportPdf } from './exports.js';

const FIXED_TIME = '2026-04-10T08:00:00.000Z';

function createExportFixture(opts?: {
  onStorageGet?: (key: string, backing: Map<string, Buffer>) => Promise<Buffer>;
  annotate?: (
    input: Buffer,
    mime: string,
    marks: Annotation[],
    header?: string,
  ) => Promise<Buffer<ArrayBuffer>>;
}) {
  const db = new MemoryRepositories();
  const backing = new Map<string, Buffer>();
  const putKeys: string[] = [];
  const deletedKeys: string[] = [];

  const storage: StorageAdapter = {
    get: vi.fn(async (key: string) => {
      if (opts?.onStorageGet) return opts.onStorageGet(key, backing);
      const hit = backing.get(key);
      if (!hit) throw new Error(`ENOENT: ${key}`);
      return hit;
    }),
    put: vi.fn(async (key: string, data: Buffer) => {
      putKeys.push(key);
      backing.set(key, Buffer.from(data));
    }),
    delete: vi.fn(async (key: string) => {
      deletedKeys.push(key);
      backing.delete(key);
    }),
  };

  const py = new PyToolsClient('http://unused');
  const annotateSpy = vi
    .spyOn(py, 'annotate')
    .mockImplementation(
      opts?.annotate ??
        (async (_input, _mime, _marks, _header) => Buffer.from('%PDF-annotated-default')),
    );

  const workflow = new Workflow({
    db,
    py,
    events: new LocalEvents(),
    storage,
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
    embed: async () => [1, ...Array(1535).fill(0)],
  });

  async function seedSubmission(overrides?: {
    exportKey?: string | null;
    exportDetailedKey?: string | null;
    results?: Array<Partial<EntityInput<'questionResults'>>>;
  }) {
    await db.put('users', {
      id: 'teacher-1',
      username: 'teacher1',
      role: 'teacher',
      passwordHash: 'hash-placeholder',
      prefs: {},
      createdAt: FIXED_TIME,
    });
    await db.put('batches', {
      id: 'batch-1',
      ownerId: 'teacher-1',
      title: '单元测试批次',
      createdAt: FIXED_TIME,
    });
    const sourceKey = 'uploads/sub-1/source.pdf';
    backing.set(sourceKey, Buffer.from('%PDF-source-1'));

    const sub = await db.put('submissions', {
      id: 'sub-1',
      batchId: 'batch-1',
      label: '张三答卷',
      sourceFiles: [{ key: sourceKey, mime: 'application/pdf', name: 'zhangsan.pdf', bytes: 13 }],
      pageCount: 2,
      status: 'done',
      totalScore: 7,
      maxScore: 10,
      needsReviewCount: 0,
      exportKey: overrides?.exportKey ?? null,
      exportDetailedKey: overrides?.exportDetailedKey ?? null,
      createdAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
    });

    const resultInputs = overrides?.results ?? [
      {
        id: 'qr-1',
        questionNo: '1',
        orderIndex: 0,
        page: 1,
        pages: [1],
        anchorY: 180,
        verdict: 'partial' as const,
        score: 7,
        maxScore: 10,
        status: 'ok' as const,
        comment: '计算有误',
      },
    ];

    const results = [];
    for (let i = 0; i < resultInputs.length; i++) {
      const r = resultInputs[i];
      results.push(
        await db.put('questionResults', {
          id: r.id ?? `qr-${i + 1}`,
          submissionId: sub.id,
          orderIndex: r.orderIndex ?? i,
          questionNo: r.questionNo ?? String(i + 1),
          page: r.page ?? 1,
          pages: r.pages ?? [r.page ?? 1],
          anchorY: r.anchorY !== undefined ? r.anchorY : 200,
          verdict: r.verdict ?? 'correct',
          score: r.score !== undefined ? r.score : 5,
          maxScore: r.maxScore ?? 5,
          status: r.status ?? 'ok',
          studentAnswerLatex: r.studentAnswerLatex ?? '',
          studentSteps: r.studentSteps ?? [],
          stepScores: r.stepScores ?? [],
          stepScoresOverridden: r.stepScoresOverridden ?? false,
          errorTag: r.errorTag ?? null,
          comment: r.comment ?? '',
          teacherOverridden: r.teacherOverridden ?? false,
          aiMeta: r.aiMeta ?? null,
          updatedAt: r.updatedAt ?? FIXED_TIME,
        }),
      );
    }

    return { sub, results, sourceKey };
  }

  return { db, backing, storage, py, annotateSpy, workflow, putKeys, deletedKeys, seedSubmission };
}

class FakeRawResponse extends EventEmitter {
  writableEnded = false;
  writableLength = 0;
  destroyed = false;
  statusCode: number | undefined;
  headers: Record<string, string> | undefined;
  chunks: string[] = [];

  writeHead = vi.fn((code: number, headers: Record<string, string>) => {
    this.statusCode = code;
    this.headers = headers;
  });

  write = vi.fn((chunk: string) => {
    this.chunks.push(chunk);
    return true;
  });

  end = vi.fn(() => {
    this.writableEnded = true;
  });
}

function createSseHarness() {
  const local = new LocalEvents();
  const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
  const events: Events = {
    publish: (e) => local.publish(e),
    subscribe: async (channel, fn) => {
      const rawUnsub = await local.subscribe(channel, fn);
      const spy = vi.fn(() => {
        rawUnsub();
      });
      unsubSpies.push(spy);
      return spy;
    },
  };

  const res = new FakeRawResponse();
  const req = { raw: { destroyed: false } } as unknown as FastifyRequest;
  const hijack = vi.fn();
  const reply = { raw: res, hijack } as unknown as FastifyReply;

  return { events, unsubSpies, res, req, reply, hijack };
}

function makeBatchProgressEvent(text: string): ProgressEvent {
  return {
    type: 'submission',
    batchId: 'b-sse',
    submissionId: 's-sse',
    status: 'grading',
    progressText: text,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('exportPdf 并发一致性与批注边界', () => {
  it('场景 A：缓存读取期间发生并发改分（修改 questionResults 或清空缓存键）时拒绝返回旧 PDF 并抛 409', async () => {
    const cachedKey = 'exports/sub-1/compact-cached.pdf';
    let mutatedDuringRead = false;

    const fx = createExportFixture({
      onStorageGet: async (key, backing) => {
        const buf = backing.get(key);
        if (!buf) throw new Error(`missing ${key}`);
        if (key === cachedKey && !mutatedDuringRead) {
          mutatedDuringRead = true;
          const existing = (await fx.db.get('questionResults', 'qr-1'))!;
          // 模拟同毫秒并发改分：即使 submission.updatedAt 与 exportKey 尚未变化，questionResults 已变
          await fx.db.put('questionResults', {
            ...existing,
            score: 9,
            comment: '教师复核改分',
            teacherOverridden: true,
          });
        }
        return buf;
      },
    });

    fx.backing.set(cachedKey, Buffer.from('%PDF-stale-cached'));
    await fx.seedSubmission({ exportKey: cachedKey });

    await expect(exportPdf(fx.workflow, 'sub-1', 'compact')).rejects.toMatchObject({
      statusCode: 409,
      message: '答卷已更新，请重新导出',
    });
    expect(fx.annotateSpy).not.toHaveBeenCalled();
  });

  it('场景 B：无缓存触发 py.annotate 期间发生同毫秒并发改分时，丢弃并删除孤儿 PDF key 且抛 409', async () => {
    const fx = createExportFixture({
      annotate: async () => {
        const existing = (await fx.db.get('questionResults', 'qr-1'))!;
        // 保持 sub.updatedAt 完全同毫秒不变，仅改分 questionResults
        await fx.db.put('questionResults', {
          ...existing,
          score: 8,
          verdict: 'partial',
          teacherOverridden: true,
        });
        return Buffer.from('%PDF-orphan-generated');
      },
    });

    await fx.seedSubmission({ exportKey: null });

    const err = await exportPdf(fx.workflow, 'sub-1', 'compact').catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      statusCode: 409,
      message: '答卷已更新，请重新导出',
    });

    // 刚写入的新导出 key 必须已被清理，不留孤儿文件
    expect(fx.putKeys).toHaveLength(1);
    const orphanKey = fx.putKeys[0];
    expect(orphanKey).toMatch(/^exports\/sub-1\/compact-/);
    expect(fx.deletedKeys).toContain(orphanKey);
    expect(fx.backing.has(orphanKey)).toBe(false);

    // 数据库不应记录过期的 exportKey
    const liveSub = await fx.db.get('submissions', 'sub-1');
    expect(liveSub?.exportKey).toBeNull();
  });

  it('场景 C：同版本并发导出（concurrent_same_version）时不覆盖已有键、清理多余副本并返回生成 PDF', async () => {
    const winnerKey = 'exports/sub-1/compact-winner.pdf';
    const generatedPdf = Buffer.from('%PDF-concurrent-loser-output');

    const fx = createExportFixture({
      annotate: async () => {
        // 模拟另一并发请求已率先完成并将同版本 exportKey 写入数据库（updatedAt 与 questionResults 不变）
        const live = (await fx.db.get('submissions', 'sub-1'))!;
        fx.backing.set(winnerKey, Buffer.from('%PDF-winner'));
        await fx.db.put('submissions', { ...live, exportKey: winnerKey });
        return generatedPdf;
      },
    });

    await fx.seedSubmission({ exportKey: null });

    const output = await exportPdf(fx.workflow, 'sub-1', 'compact');
    expect(output.equals(generatedPdf)).toBe(true);

    // 保留先写入的 winnerKey，不覆盖
    const liveSub = await fx.db.get('submissions', 'sub-1');
    expect(liveSub?.exportKey).toBe(winnerKey);
    expect(fx.backing.has(winnerKey)).toBe(true);

    // 本次额外写入的副本 key 已被主动删除
    expect(fx.putKeys).toHaveLength(1);
    const redundantKey = fx.putKeys[0];
    expect(redundantKey).not.toBe(winnerKey);
    expect(fx.deletedKeys).toContain(redundantKey);
    expect(fx.backing.has(redundantKey)).toBe(false);
  });

  it('场景 D：cachedKey 已被并发改分回收导致 storage.get 抛错时抛 409 而非 500，真实存储故障仍透传', async () => {
    const retiredKey = 'exports/sub-1/compact-retired.pdf';
    const fx = createExportFixture({
      onStorageGet: async (key) => {
        if (key === retiredKey) {
          // 并发改分已清空 DB 缓存键并删除存储对象
          const live = (await fx.db.get('submissions', 'sub-1'))!;
          await fx.db.put('submissions', { ...live, exportKey: null });
          throw new Error('ObjectNotFound');
        }
        throw new Error(`unexpected get: ${key}`);
      },
    });

    await fx.seedSubmission({ exportKey: retiredKey });

    await expect(exportPdf(fx.workflow, 'sub-1', 'compact')).rejects.toMatchObject({
      statusCode: 409,
      message: '答卷已更新，请重新导出',
    });

    // 若缓存键仍在 DB 指向同一 key 但底层存储报 IO 错误，不应误吞为 409
    const stillActiveKey = 'exports/sub-1/compact-broken-disk.pdf';
    const fx2 = createExportFixture({
      onStorageGet: async () => {
        throw new Error('EIO: storage disk read error');
      },
    });
    await fx2.seedSubmission({ exportKey: stillActiveKey });

    await expect(exportPdf(fx2.workflow, 'sub-1', 'compact')).rejects.toThrow(
      'EIO: storage disk read error',
    );
  });

  it('场景 E：detailed 模式批注格式化、孤立 UTF-16 代理项安全截断、过滤未定位漏题并绕过不兼容旧缓存', async () => {
    const legacyKey = 'exports/sub-1/legacy-old.pdf';
    let capturedMarks: Annotation[] = [];

    const fx = createExportFixture({
      annotate: async (_input, _mime, marks) => {
        capturedMarks = marks;
        return Buffer.from('%PDF-detailed-fresh');
      },
    });

    fx.backing.set(legacyKey, Buffer.from('%PDF-legacy-incompatible'));

    // 构造超过 150 个码点、包含孤立高低代理项、SMP Emoji（📐）、缺失数学符号（ℝ/ℤ/ℕ/⟹/⟺/∉）和换行制表符的评语
    const longCommentWithLoneSurrogates =
      '解方程步骤缺失\r\n\t\uD800前半孤立代理项与\uDC00后半孤立代理项，x∈ℝ, y∈ℤ, n∈ℕ, A⟹B⟺C, 0∉S，' +
      '📐步骤说明'.repeat(40);

    await fx.seedSubmission({
      exportDetailedKey: legacyKey,
      results: [
        {
          id: 'qr-step-loss',
          questionNo: '1',
          orderIndex: 0,
          page: 1,
          pages: [1],
          anchorY: 120,
          verdict: 'partial',
          score: 3,
          maxScore: 5,
          errorTag: 'calculation',
          stepScores: [
            { step: '列方程', score: 2, maxScore: 2, note: '正确' },
            { step: '移项化简', score: 1, maxScore: 3, note: '符号变错。后续沿用错值' },
          ],
          comment: '总评不应覆盖首条失分步骤备注',
        },
        {
          id: 'qr-surrogate',
          questionNo: '2',
          orderIndex: 1,
          page: 1,
          pages: [1],
          anchorY: 420,
          verdict: 'wrong',
          score: 0,
          maxScore: 6,
          errorTag: 'concept',
          comment: longCommentWithLoneSurrogates,
        },
        {
          // 满足 isUnlocatedMissedResult：aiMeta=null, teacherOverridden=false, anchorY=null, score=null, verdict='review', pages=[1], comment 含 'AI 漏判本题'
          id: 'qr-unlocated-missed',
          questionNo: '3',
          orderIndex: 2,
          page: 1,
          pages: [1],
          anchorY: null,
          verdict: 'review',
          score: null,
          maxScore: 4,
          status: 'needs_review',
          teacherOverridden: false,
          aiMeta: null,
          comment: 'AI 漏判本题，请人工定位核查',
        },
      ],
    });

    const output = await exportPdf(fx.workflow, 'sub-1', 'detailed');
    expect(output.equals(Buffer.from('%PDF-detailed-fresh'))).toBe(true);

    // 必须绕过不兼容旧缓存重新生成，并在落库后删除旧缓存键
    expect(fx.annotateSpy).toHaveBeenCalledTimes(1);
    expect(fx.deletedKeys).toContain(legacyKey);
    expect(fx.backing.has(legacyKey)).toBe(false);
    const liveSub = await fx.db.get('submissions', 'sub-1');
    expect(liveSub?.exportDetailedKey).toMatch(/^exports\/sub-1\/detailed-/);

    // 未定位漏题（第 3 题）必须被过滤，仅传第 1、2 题给 py.annotate
    expect(capturedMarks).toHaveLength(2);
    expect(capturedMarks.map((m) => m.text.split('：')[0])).toEqual(['△ 1', '× 2']);

    // 第 1 题：包含错因标签 [计算错误] 与首条失分步骤及首句备注
    const mark1 = capturedMarks[0].text;
    expect(mark1).toContain('[计算错误]');
    expect(mark1).toContain('移项化简（符号变错）');
    expect(mark1).not.toContain('后续沿用错值');

    // 第 2 题：孤立代理项替换为 \uFFFD、SMP Emoji 剥离、缺字数学符号替换、空白折叠、总码点长度 <= 150 且以省略号结尾、UTF-16 合法
    const mark2 = capturedMarks[1].text;
    expect(mark2).toContain('[概念/公式错误]');
    expect(mark2).toContain('\uFFFD');
    expect(mark2).not.toContain('📐');
    expect(mark2).not.toMatch(/[\r\n\t]/);
    expect(mark2).toContain('x∈R');
    expect(mark2).toContain('y∈Z');
    expect(mark2).toContain('n∈N');
    expect(mark2).toContain('A=>B<=>C');
    expect(mark2).toContain('0不属于S');
    expect(mark2.endsWith('…')).toBe(true);
    expect([...mark2].length).toBeLessThanOrEqual(150);
    expect(mark2).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('场景 F：多文件非 PDF 答卷跳过无效 py.pageCount，exportBatch 受控并发（并发度=2）并保持确定性顺序', async () => {
    const fx = createExportFixture();
    await fx.seedSubmission();
    const pageCountSpy = vi.spyOn(fx.py, 'pageCount').mockResolvedValue(1);
    const mergeSpy = vi.spyOn(fx.py, 'merge').mockResolvedValue(Buffer.from('%PDF-merged-images'));

    fx.backing.set('uploads/sub-img/1.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    fx.backing.set('uploads/sub-img/2.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fx.db.put('submissions', {
      id: 'sub-img',
      batchId: 'batch-1',
      label: '多图答卷',
      sourceFiles: [
        { key: 'uploads/sub-img/1.jpg', mime: 'image/jpeg', name: '1.jpg', bytes: 4 },
        { key: 'uploads/sub-img/2.png', mime: 'image/png', name: '2.png', bytes: 4 },
      ],
      pageCount: 2,
      status: 'done',
      totalScore: 10,
      maxScore: 10,
      needsReviewCount: 0,
      createdAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
    });

    const merged = await exportPdf(fx.workflow, 'sub-img', 'compact');
    expect(merged.toString()).toBe('%PDF-merged-images');
    expect(pageCountSpy).not.toHaveBeenCalled();
    expect(fx.annotateSpy).toHaveBeenCalledTimes(2);
    expect(mergeSpy).toHaveBeenCalledTimes(1);

    // 验证 exportBatch 受控并发（并发度 2）且保持确定性顺序
    let active = 0;
    let peak = 0;
    const fx2 = createExportFixture({
      annotate: async (_input, _mime, _marks, header) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return Buffer.from(`%PDF-${header ?? ''}`);
      },
    });
    await fx2.seedSubmission();
    for (let i = 2; i <= 4; i++) {
      const k = `uploads/sub-${i}/source.pdf`;
      fx2.backing.set(k, Buffer.from(`%PDF-source-${i}`));
      await fx2.db.put('submissions', {
        id: `sub-${i}`,
        batchId: 'batch-1',
        label: `学生${i}`,
        sourceFiles: [{ key: k, mime: 'application/pdf', name: `${i}.pdf`, bytes: 13 }],
        pageCount: 1,
        status: 'done',
        totalScore: i,
        maxScore: 10,
        needsReviewCount: 0,
        createdAt: `2026-04-10T08:00:0${i}.000Z`,
        updatedAt: FIXED_TIME,
      });
    }
    const batch = (await fx2.db.get('batches', 'batch-1'))!;
    const archive = await exportBatch(fx2.workflow, batch, 'zip', 'compact');
    expect(Buffer.isBuffer(archive)).toBe(true);
    expect(peak).toBe(2);
  });
});

describe('上传魔数优先自动纠 MIME、BOM/PJL PDF 裁切与 Live Photo HEIF 兼容', () => {
  it('按真实文件内容自动纠正 MIME，自动裁切 PDF 前置 BOM/PJL，兼容 msf1 与 compatible_brands HEIF，并严格拦截非法格式', async () => {
    const pngBytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('synthetic-png-body'),
    ]);
    const webpBytes = Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.alloc(4),
      Buffer.from('WEBP', 'latin1'),
      Buffer.from('VP8 '),
    ]);
    const bomPdf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('%PDF-1.7\nbody')]);
    const pjlPdf = Buffer.from('\x1b%-12345X@PJL ENTER LANGUAGE=PDF\r\n%PDF-1.4\nscan');
    const heifMsf1 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypmsf1\x00\x00\x00\x00mif1heic', 'latin1'),
    ]);
    const heifCompat = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x1c]),
      Buffer.from('ftypisom\x00\x00\x00\x00iso2hevxmp41', 'latin1'),
    ]);

    const decoded = decodeValidatedUploads([
      // WebP 伪报 image/jpeg、PNG 伪报 image/jpeg -> 自动以真实 MIME 纠正
      { name: 'misnamed.jpg', mime: 'image/jpeg', data: webpBytes.toString('base64') },
      { name: 'renamed.jpg', mime: 'image/jpeg', data: pngBytes.toString('base64') },
      { name: 'bom.pdf', mime: 'application/pdf', data: bomPdf.toString('base64') },
      { name: 'scanner.pdf', mime: 'application/pdf', data: pjlPdf.toString('base64') },
      { name: 'live.heic', mime: 'image/jpeg', data: heifMsf1.toString('base64') },
      { name: 'compat.heif', mime: 'image/heic', data: heifCompat.toString('base64') },
    ]);

    expect(decoded.map((d) => d.mime)).toEqual([
      'image/webp',
      'image/png',
      'application/pdf',
      'application/pdf',
      'image/heic',
      'image/heic',
    ]);
    expect(decoded[2].data.toString('latin1')).toBe('%PDF-1.7\nbody');
    expect(decoded[3].data.toString('latin1')).toBe('%PDF-1.4\nscan');

    // saveUploads 落盘字节与 meta.mime 均使用纠正后的数据与 MIME
    const stored = new Map<string, Buffer>();
    const storage: StorageAdapter = {
      get: async (k) => stored.get(k)!,
      put: async (k, v) => {
        stored.set(k, Buffer.from(v));
      },
      delete: async (k) => {
        stored.delete(k);
      },
    };
    const saved = await saveUploads(
      storage,
      [
        { name: 'photo.jpg', mime: 'image/jpeg', data: webpBytes.toString('base64') },
        { name: 'bom.pdf', mime: 'application/pdf', data: bomPdf.toString('base64') },
      ],
      'uploads/test',
    );
    expect(saved[0].mime).toBe('image/webp');
    expect(saved[1].mime).toBe('application/pdf');
    expect(stored.get(saved[1].key)!.toString('latin1').startsWith('%PDF-')).toBe(true);
    expect(saved[1].bytes).toBe('%PDF-1.7\nbody'.length);

    // 严格拦截 HTML / SVG / 可执行文件 / 纯 MP4（非 HEIF）
    const illegalSamples = [
      Buffer.from('<html><script>alert(1)</script></html>'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
      Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypisom\x00\x00\x00\x00iso2mp41', 'latin1'),
      ]),
    ];
    for (const badBuf of illegalSamples) {
      expect(() =>
        decodeValidatedUploads([{ name: 'bad.jpg', mime: 'image/jpeg', data: badBuf.toString('base64') }]),
      ).toThrowError(HttpError);
    }
    // 跨文档类型伪装（PDF 冒充 image/png）仍严格拒绝
    expect(() =>
      decodeValidatedUploads([
        { name: 'fake.png', mime: 'image/png', data: Buffer.from('%PDF-1.7\n').toString('base64') },
      ]),
    ).toThrowError(HttpError);
  });
});

describe('streamEvents SSE 鉴权、快照、积压、心跳与清理边界', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('场景 A：snapshot 发出前缓存最多 200 条 pending 事件，snapshot 后按序鉴权并推送，关闭时清理订阅与定时器', async () => {
    vi.useFakeTimers();
    const { events, unsubSpies, res, req, reply, hijack } = createSseHarness();

    let resolveSnapshot!: (v: unknown) => void;
    const snapshot = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const authorize = vi.fn(async () => ({ id: 'teacher-1' }));

    const streamPromise = streamEvents(req, reply, events, 'batch-b-sse', authorize, snapshot);

    // 等待 events.subscribe 完成（snapshot 仍未 resolve）
    await flushMicrotasks();
    expect(unsubSpies).toHaveLength(1);

    // 在 snapshot 返回前发布 205 条事件，应只缓存前 200 条
    for (let i = 0; i < 205; i++) {
      await events.publish(makeBatchProgressEvent(`queued-${i}`));
    }
    expect(res.chunks).toHaveLength(0);

    resolveSnapshot({ status: 'grading', total: 5 });
    await streamPromise;
    await flushMicrotasks(1200);

    expect(hijack).toHaveBeenCalledTimes(1);
    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      'X-Accel-Buffering': 'no',
    });

    // 首帧必为 snapshot，紧随 200 条按序推送的 progress
    expect(res.chunks).toHaveLength(201);
    expect(res.chunks[0]).toBe('event: snapshot\ndata: {"status":"grading","total":5}\n\n');
    expect(res.chunks[1]).toContain('"progressText":"queued-0"');
    expect(res.chunks[200]).toContain('"progressText":"queued-199"');
    expect(res.chunks.some((c) => c.includes('queued-200'))).toBe(false);

    // 初始 1 次 + 200 条 pending 各校验 1 次
    expect(authorize).toHaveBeenCalledTimes(201);

    // 连接关闭后释放订阅与心跳定时器
    res.emit('close');
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('场景 B：推送 progress 事件期间 authorize() 失败时拒绝写入、立即 end 并清理订阅与定时器（不依赖 close 事件）', async () => {
    vi.useFakeTimers();
    const { events, unsubSpies, res, req, reply } = createSseHarness();

    const authorize = vi
      .fn()
      .mockResolvedValueOnce({ id: 'teacher-1' })
      .mockRejectedValueOnce(new HttpError(401, '会话已过期'));

    await streamEvents(req, reply, events, 'batch-b-sse', authorize, async () => ({ ok: true }));
    expect(res.chunks).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    // 触发事件 -> authorize 失败
    await events.publish(makeBatchProgressEvent('should-not-deliver'));
    await flushMicrotasks();

    // 不得推送未鉴权事件，且不触发 res 'close' 事件也要立即清理订阅与定时器
    expect(res.chunks).toHaveLength(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(true);
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // 后续补发 close 事件保持幂等，不重复调用 unsub
    res.emit('close');
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
  });

  it('场景 C：15 秒普通心跳不重复鉴权，达到 60 秒定期复查鉴权失败时立即关闭并清理定时器与订阅', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-10T08:00:00.000Z'));
    const { events, unsubSpies, res, req, reply } = createSseHarness();

    const authorize = vi.fn(async () => ({ id: 'teacher-1' }));

    await streamEvents(req, reply, events, 'batch-b-sse', authorize, async () => ({ ok: true }));
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(res.chunks).toHaveLength(1);

    // 推进 15 秒：普通保活心跳，不重复查库鉴权
    await vi.advanceTimersByTimeAsync(15_000);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(res.chunks).toHaveLength(2);
    expect(res.chunks[1]).toBe('event: heartbeat\ndata: {}\n\n');

    // 继续推进至 45 秒（累计 3 次普通心跳）：仍不重复调用 authorize
    await vi.advanceTimersByTimeAsync(30_000);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(res.chunks).toHaveLength(4);

    // 下一次（累计 60 秒）触发定期鉴权复查，模拟权限已被撤销
    authorize.mockRejectedValueOnce(new HttpError(403, '权限已撤销'));
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();

    expect(authorize).toHaveBeenCalledTimes(2);
    expect(res.chunks).toHaveLength(4);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(true);
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('场景 D：初始 snapshot() 或 authorize() 抛错时取消已注册订阅且不泄漏资源', async () => {
    vi.useFakeTimers();

    // 1. snapshot() 抛错
    const h1 = createSseHarness();
    const auth1 = vi.fn(async () => ({ id: 'teacher-1' }));
    await expect(
      streamEvents(h1.req, h1.reply, h1.events, 'batch-b-sse', auth1, async () => {
        throw new HttpError(404, '批次不存在');
      }),
    ).rejects.toMatchObject({ statusCode: 404, message: '批次不存在' });

    expect(h1.unsubSpies).toHaveLength(1);
    expect(h1.unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(h1.hijack).not.toHaveBeenCalled();
    expect(auth1).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // 2. snapshot() 成功但初始 authorize() 抛错
    const h2 = createSseHarness();
    await expect(
      streamEvents(
        h2.req,
        h2.reply,
        h2.events,
        'batch-b-sse',
        async () => {
          throw new HttpError(403, '没有权限');
        },
        async () => ({ ok: true }),
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: '没有权限' });

    expect(h2.unsubSpies).toHaveLength(1);
    expect(h2.unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(h2.hijack).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('场景 E：写入背压超过 256KB 时主动断开连接并清理订阅与定时器', async () => {
    vi.useFakeTimers();
    const { events, unsubSpies, res, req, reply } = createSseHarness();
    const authorize = vi.fn(async () => ({ id: 'teacher-1' }));

    await streamEvents(req, reply, events, 'batch-b-sse', authorize, async () => ({ ok: true }));
    expect(res.chunks).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    // 模拟慢客户端导致待写缓冲区超过 256_000 字节上限
    res.writableLength = 256_001;
    await events.publish(makeBatchProgressEvent('backpressure-trigger'));
    await flushMicrotasks();

    // 不得继续写入，必须立即 close() + res.end() 清理订阅与定时器
    expect(res.chunks).toHaveLength(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(true);
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // 后续即使底层终于触发 close，也保持幂等
    res.emit('close');
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
  });

  it('场景 F：closeAllSseStreams() 立即优雅关闭全部活跃 SSE 流并释放定时器与订阅', async () => {
    vi.useFakeTimers();
    const h1 = createSseHarness();
    const h2 = createSseHarness();

    await streamEvents(
      h1.req,
      h1.reply,
      h1.events,
      'batch-1',
      async () => ({ id: 'teacher-1' }),
      async () => ({ ok: 1 }),
    );
    await streamEvents(
      h2.req,
      h2.reply,
      h2.events,
      'batch-2',
      async () => ({ id: 'teacher-1' }),
      async () => ({ ok: 2 }),
    );
    expect(vi.getTimerCount()).toBe(2);

    closeAllSseStreams();

    expect(h1.res.end).toHaveBeenCalledTimes(1);
    expect(h2.res.end).toHaveBeenCalledTimes(1);
    expect(h1.res.writableEnded).toBe(true);
    expect(h2.res.writableEnded).toBe(true);
    expect(h1.unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(h2.unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // 幂等重复调用无副作用
    closeAllSseStreams();
    expect(h1.unsubSpies[0]).toHaveBeenCalledTimes(1);
    expect(h2.unsubSpies[0]).toHaveBeenCalledTimes(1);
  });
});
