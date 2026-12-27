import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  analyzeClassAnswerImport,
  matchRosterStudent,
  readClassAnswerDataTransfer,
  readClassAnswerSources,
  readZipArchive,
  ZIP_MAX_ENTRIES,
} from './classAnswerImport';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry {
  name: Uint8Array;
  data: Uint8Array;
  deflate?: boolean;
  utf8?: boolean;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function buildZip(entries: ZipFixtureEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const flags = entry.utf8 === false ? 0 : 0x800;
    const compressed = entry.deflate
      ? new Uint8Array(deflateRawSync(entry.data))
      : entry.data;
    const local = new Uint8Array(30 + entry.name.byteLength + compressed.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, entry.deflate ? 8 : 0, true);
    localView.setUint32(14, crc32(entry.data), true);
    localView.setUint32(18, compressed.byteLength, true);
    localView.setUint32(22, entry.data.byteLength, true);
    localView.setUint16(26, entry.name.byteLength, true);
    local.set(entry.name, 30);
    local.set(compressed, 30 + entry.name.byteLength);
    localParts.push(local);

    const central = new Uint8Array(46 + entry.name.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 0x031e, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, flags, true);
    centralView.setUint16(10, entry.deflate ? 8 : 0, true);
    centralView.setUint32(16, crc32(entry.data), true);
    centralView.setUint32(20, compressed.byteLength, true);
    centralView.setUint32(24, entry.data.byteLength, true);
    centralView.setUint16(28, entry.name.byteLength, true);
    centralView.setUint32(42, localOffset, true);
    central.set(entry.name, 46);
    centralParts.push(central);
    localOffset += local.byteLength;
  }
  const centralDirectory = concatBytes(centralParts);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralDirectory.byteLength, true);
  endView.setUint32(16, localOffset, true);
  return concatBytes([...localParts, centralDirectory, end]);
}

function encodeGb18030(value: string): Uint8Array {
  const encoded: Record<string, number[]> = {
    '/': [47],
    '.': [46],
    '1': [49],
    'j': [106],
    'p': [112],
    'g': [103],
    学: [209, 167],
    生: [201, 250],
    小: [208, 161],
    明: [195, 247],
  };
  return new Uint8Array(Array.from(value).flatMap((char) => {
    const bytes = encoded[char];
    if (!bytes) throw new Error(`未收录测试用 GB18030 字符：${char}`);
    return bytes;
  }));
}

function jpeg(path: string, deflate = false): ZipFixtureEntry {
  return {
    name: new TextEncoder().encode(path),
    data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    deflate,
  };
}

function zipFile(entries: ZipFixtureEntry[], name = '全班作业.zip'): File {
  const bytes = buildZip(entries);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type: 'application/zip' });
}

describe('本地 ZIP 与文件夹导入', () => {
  it('展开 UTF-8 deflated ZIP、跳过公共顶层目录与 macOS 垃圾文件', async () => {
    const archive = zipFile([
      jpeg('周六10点作业/刘子涵/第2页.jpg', true),
      jpeg('周六10点作业/刘子涵/第1页.jpg'),
      jpeg('__MACOSX/周六10点作业/刘子涵/._第1页.jpg'),
      jpeg('周六10点作业/.DS_Store'),
    ]);
    const read = await readZipArchive(archive);
    expect(read.files.map((entry) => entry.path)).toEqual([
      '周六10点作业/刘子涵/第1页.jpg',
      '周六10点作业/刘子涵/第2页.jpg',
    ]);
    expect(read.skippedFiles).toBe(2);
    expect(read.files.every((entry) => entry.file.type === 'image/jpeg')).toBe(true);

    const analysis = analyzeClassAnswerImport(
      read.files,
      [{ id: 's1', username: '刘子涵' }],
      { skippedFiles: read.skippedFiles },
    );
    expect(analysis.groups).toHaveLength(1);
    expect(analysis.groups[0].sourceName).toBe('刘子涵');
    expect(analysis.groups[0].files).toHaveLength(2);
    expect(analysis.groups[0].match).toMatchObject({ kind: 'unique', basis: 'exact' });
    expect(analysis.summary.skippedFileCount).toBe(2);
  });

  it('无 UTF-8 标志时按 GB18030 解码中文 Windows/微信 ZIP', async () => {
    const name = encodeGb18030('学生/小明/1.jpg');
    const zip = buildZip([{
      name,
      data: new Uint8Array([0xff, 0xd8, 0xff]),
      deflate: true,
      utf8: false,
    }]);
    const copy = new Uint8Array(zip.byteLength);
    copy.set(zip);
    const archive = new File([copy], 'gbk.zip', { type: 'application/zip' });
    const read = await readZipArchive(archive);
    expect(read.files.map((entry) => entry.path)).toEqual(['学生/小明/1.jpg']);
    expect(read.skippedFiles).toBe(0);
  });

  it.each([false, true])('非法名称字节仅替换坏字符，继续读取后续条目（utf8=%s）', async (utf8) => {
    const bad = jpeg('x.jpg');
    bad.name[0] = 0xff;
    const read = await readZipArchive(zipFile([{ ...bad, utf8 }, jpeg('小明.jpg')]));
    expect(read.errors).toEqual([]);
    expect(read.files.map(({ path }) => path).sort()).toEqual(['小明.jpg', '\uFFFD.jpg']);
  });

  it('拖放目录通过 webkitGetAsEntry 递归读取并保留相对路径', async () => {
    const fileEntry = (name: string, file: File) => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (success: (file: File) => void) => success(file),
    });
    const directoryEntry = (
      name: string,
      children: unknown[],
    ) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let handedOut = false;
        return {
          readEntries: (success: (entries: unknown[]) => void) => {
            if (handedOut) {
              success([]);
              return;
            }
            handedOut = true;
            success(children);
          },
        };
      },
    });
    const page = new File([new Uint8Array([0xff, 0xd8, 0xff])], '1.jpg', { type: 'image/jpeg' });
    const root = directoryEntry('周六作业', [
      directoryEntry('小明', [fileEntry('1.jpg', page)]),
      directoryEntry('__MACOSX', [fileEntry('._1.jpg', page)]),
    ]);
    const transfer = {
      items: [{
        kind: 'file',
        webkitGetAsEntry: () => root,
        getAsFile: () => null,
      }],
      files: [],
    } as unknown as DataTransfer;
    const read = await readClassAnswerDataTransfer(transfer);
    expect(read.files.map((entry) => entry.path)).toEqual(['周六作业/小明/1.jpg']);
    expect(read.files[0].file).toBe(page);
  });

  const students = ['小明', '小红', '小刚'].map((username) => ({ id: username, username }));

  it('单层平铺文件夹剥离共同目录，按文件名匹配并聚合学生的多页答卷', () => {
    const files = ['小明.jpg', '小红_2.jpg', '小红_1.jpg'].map((name) => ({
      path: `收集箱/${name}`,
      file: new File(['image'], name, { type: 'image/jpeg' }),
    }));
    const { groups } = analyzeClassAnswerImport(files, students);
    expect(groups.map(({ sourceKind, sourceName, files }) =>
      [sourceKind, sourceName, files.map(({ path }) => path)],
    )).toEqual([
      ['file', '小明', ['小明.jpg']],
      ['file', '小红', ['小红_1.jpg', '小红_2.jpg']],
    ]);
  });

  it.each(['周六作业', '收集箱'])('无名册的平铺 ZIP 也能识别包装目录 %s', async (root) => {
    const read = await readZipArchive(zipFile([jpeg(`${root}/小明.jpg`), jpeg(`${root}/小红.jpg`)]));
    const { groups } = analyzeClassAnswerImport(read.files, []);
    expect(groups.map((group) => group.sourceName).sort()).toEqual(['小明', '小红']);
    expect(groups.every((group) => group.sourceKind === 'file')).toBe(true);
  });

  it('无名册时显式作业包装中的单个姓名文件也按平铺处理', async () => {
    const read = await readZipArchive(zipFile([jpeg('周六作业/小明.jpg')]));
    expect(analyzeClassAnswerImport(read.files, []).groups).toMatchObject([
      { sourceKind: 'file', sourceName: '小明' },
    ]);
  });

  it.each(['周六作业', '根目录/周六作业'])('混合导入 %s 独立聚合子目录和顶层散图', async (root) => {
    const paths = ['小明/2.jpg', '小明/1.jpg', '小红.jpg', '小红_2.jpg', '小刚.jpg'];
    const read = await readZipArchive(zipFile(paths.map((path) => jpeg(`${root}/${path}`))));
    const { groups } = analyzeClassAnswerImport(read.files, students);
    expect(groups).toHaveLength(3);
    expect(groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: 'directory', sourceName: '小明' }),
      expect.objectContaining({ sourceKind: 'file', sourceName: '小红' }),
      expect.objectContaining({ sourceKind: 'file', sourceName: '小刚' }),
    ]));
    expect(Object.fromEntries(groups.map((group) =>
      [group.sourceName, group.files.map(({ path }) => path)],
    ))).toEqual({
      小明: ['小明/1.jpg', '小明/2.jpg'],
      小红: expect.arrayContaining(['小红.jpg', '小红_2.jpg']),
      小刚: ['小刚.jpg'],
    });
  });

  it('不同姓名的顶层散图即使只有同一位近形候选人也不合并', async () => {
    const read = await readZipArchive(zipFile([
      jpeg('周六作业/小明/1.jpg'), jpeg('周六作业/小红.jpg'), jpeg('周六作业/小刚.jpg'),
    ]));
    const { groups } = analyzeClassAnswerImport(read.files, students.slice(0, 1));
    expect(groups.filter((group) => group.match.kind === 'confirm')).toHaveLength(2);
    expect(groups).toHaveLength(3);
  });

  it('有无名册均保留单生目录及其数字页码，已匹配目录优先于文件名', async () => {
    const read = await readZipArchive(zipFile([jpeg('小明/1.jpg'), jpeg('小明/2.jpg')]));
    for (const roster of [students, []]) {
      const { groups } = analyzeClassAnswerImport(read.files, roster);
      expect(groups).toMatchObject([{ sourceName: '小明', sourceKind: 'directory' }]);
      expect(groups[0].files).toHaveLength(2);
    }
    const named = await readZipArchive(zipFile([jpeg('小明/小红.jpg'), jpeg('小明/小刚.jpg')]));
    expect(analyzeClassAnswerImport(named.files, students).groups).toMatchObject([
      { sourceName: '小明', sourceKind: 'directory' },
    ]);
  });

  it('将单层包装目录下的 31 名学生 90 页完整聚合，不丢一页', async () => {
    const entries: ZipFixtureEntry[] = [];
    for (let student = 1; student <= 31; student++) {
      const pages = student <= 28 ? 3 : 2;
      for (let page = 1; page <= pages; page++) {
        entries.push(jpeg(`周六10点作业/同学${student}/page${page}.jpg`, page === 2));
      }
    }
    const read = await readZipArchive(zipFile(entries));
    const analysis = analyzeClassAnswerImport(
      read.files,
      Array.from({ length: 31 }, (_, index) => ({
        id: `s${index + 1}`,
        username: `同学${index + 1}`,
      })),
    );
    expect(analysis.groups).toHaveLength(31);
    expect(analysis.summary.pageCount).toBe(90);
    expect(analysis.summary.matchedCount).toBe(31);
    expect(analysis.groups.reduce((sum, group) => sum + group.files.length, 0)).toBe(90);
    expect(analysis.groups.filter((group) => group.files.length === 3)).toHaveLength(28);
    expect(analysis.groups.filter((group) => group.files.length === 2)).toHaveLength(3);
    expect(analysis.groups.every((group) => group.blockedReasons.length === 0)).toBe(true);
  });

  it('同音近形只给候选并强制确认，精确姓名始终优先', () => {
    const fuzzy = matchRosterStudent('刘子涵', [{ id: 's1', username: '刘梓涵' }]);
    expect(fuzzy).toMatchObject({
      kind: 'confirm',
      reason: 'fuzzy',
      candidates: [{ id: 's1', username: '刘梓涵' }],
    });

    const exact = matchRosterStudent('刘子涵', [
      { id: 's1', username: '刘子涵' },
      { id: 's2', username: '刘梓涵' },
    ]);
    expect(exact).toMatchObject({
      kind: 'unique',
      basis: 'exact',
      student: { id: 's1', username: '刘子涵' },
    });

    expect(matchRosterStudent('学生_01-小明', [
      { id: 's1', username: '小明' },
      { id: 's2', username: '小红' },
    ])).toMatchObject({ kind: 'unique', basis: 'cleaned', student: { id: 's1' } });

    const ambiguous = matchRosterStudent('刘子涵', [
      { id: 's1', username: '刘梓涵' },
      { id: 's2', username: '刘子寒' },
    ]);
    expect(ambiguous).toMatchObject({
      kind: 'confirm',
      reason: 'fuzzy',
      candidates: [
        { id: 's1', username: '刘梓涵' },
        { id: 's2', username: '刘子寒' },
      ],
    });
  });

  it('平铺文件按文件名匹配学生并聚合多页，未匹配文件保持独立待确认', () => {
    const entries = [
      { file: new File([new Uint8Array([0xff, 0xd8, 0xff])], '学生_小明_2.jpg', { type: 'image/jpeg' }), path: '学生_小明_2.jpg' },
      { file: new File([new Uint8Array([0xff, 0xd8, 0xff])], '学生_小明_1.jpg', { type: 'image/jpeg' }), path: '学生_小明_1.jpg' },
      { file: new File([new Uint8Array([0xff, 0xd8, 0xff])], '陌生同学.jpg', { type: 'image/jpeg' }), path: '陌生同学.jpg' },
    ];
    const analysis = analyzeClassAnswerImport(entries, [
      { id: 's1', username: '小明' },
      { id: 's2', username: '小红' },
    ]);
    expect(analysis.groups).toHaveLength(2);
    const matched = analysis.groups.find((group) => group.match.kind === 'unique');
    expect(matched?.sourceName).toBe('小明');
    expect(matched?.files.map((entry) => entry.file.name)).toEqual(['学生_小明_1.jpg', '学生_小明_2.jpg']);
    expect(analysis.groups.find((group) => group.sourceName === '陌生同学')?.match.kind).toBe('none');
    expect(analysis.summary.pageCount).toBe(3);
    expect(analysis.summary.groupCount).toBe(2);
    expect(analysis.summary.matchedCount).toBe(1);
  });

  it('单生超过 40 页或 64 MiB 时完整保留并阻断整组，绝不静默截断', () => {
    const files = Array.from({ length: 41 }, (_, index) => ({
      file: new File([new Uint8Array([0xff, 0xd8, 0xff])], `${index + 1}.jpg`, {
        type: 'image/jpeg',
      }),
      path: `作业/小明/${String(index + 1).padStart(2, '0')}.jpg`,
    }));
    const pages = analyzeClassAnswerImport(
      files,
      [{ id: 's1', username: '小明' }],
    );
    expect(pages.groups).toHaveLength(1);
    expect(pages.groups[0].files).toHaveLength(41);
    expect(pages.groups[0].blockedReasons.join('')).toContain('超过单份答卷 40 页上限');
    expect(pages.summary.blockedFileCount).toBe(41);

    const bytes = analyzeClassAnswerImport(
      files.slice(0, 2),
      [{ id: 's1', username: '小明' }],
      { maxGroupBytes: 5 },
    );
    expect(bytes.groups[0].files).toHaveLength(2);
    expect(bytes.groups[0].blockedReasons.join('')).toContain('超过单份答卷');
    expect(bytes.groups[0].blockedReasons.join('')).toContain('上限');
  });

  it('ZIP 条目数、总展开量与损坏 CRC 均明确报错', async () => {
    const archive = zipFile([
      jpeg('作业/小明/1.jpg'),
      jpeg('作业/小明/2.jpg'),
    ]);
    await expect(
      readZipArchive(archive, { maxEntries: 1 }),
    ).rejects.toThrow(`ZIP 条目数 2 超过 1 个安全上限`);
    expect(ZIP_MAX_ENTRIES).toBe(10_000);
    await expect(
      readZipArchive(archive, { maxUncompressedBytes: 10 }),
    ).rejects.toThrow('ZIP 展开总大小超过');

    const broken = buildZip([jpeg('作业/小明/1.jpg')]);
    const centralStart = broken.findIndex((_, index) =>
      index + 4 <= broken.length &&
      broken[index] === 0x50 &&
      broken[index + 1] === 0x4b &&
      broken[index + 2] === 0x01 &&
      broken[index + 3] === 0x02,
    );
    broken[centralStart + 16] ^= 0xff;
    const brokenCopy = new Uint8Array(broken.byteLength);
    brokenCopy.set(broken);
    await expect(
      readZipArchive(new File([brokenCopy], 'broken.zip', { type: 'application/zip' })),
    ).rejects.toThrow('校验失败');
  });
});

describe('多层来源隔离 #155', () => {
  const roster = ['alice', 'bob'].map((username) => ({ id: username, username }));
  const folders = ['alice/扫描件/1.jpg', 'bob/扫描件/1.jpg', 'alice/背面/2.jpg'];
  it('同生子目录按唯一祖先归并，同名叶目录跨生分离', async () => {
    const { files } = await readZipArchive(zipFile(folders.map((path) => jpeg('作业/' + path))));
    const { groups } = analyzeClassAnswerImport(files, roster);
    expect(groups.map((group) => [group.sourceName, group.files.length, group.match.kind]))
      .toEqual([['alice', 2, 'unique'], ['bob', 1, 'unique']]);
    expect(analyzeClassAnswerImport(files, []).summary).toMatchObject({ groupCount: 3, matchedCount: 0 });
  });

  it('同名 ZIP 分组隔离，冲突祖先保持待确认', async () => {
    const archive = () => zipFile([jpeg('alice/bob/扫描件/1.jpg'), jpeg('alice/扫描件/1.jpg')]);
    const { files } = await readClassAnswerSources([archive(), archive()]);
    const { groups, summary } = analyzeClassAnswerImport(files, roster);
    expect(summary).toMatchObject({ groupCount: 4, matchedCount: 2, needsConfirmationCount: 2 });
    expect(new Set(groups.map((group) => group.id)).size).toBe(4);
    expect(groups.filter((group) => group.match.kind === 'confirm')).toHaveLength(2);
  });
});
