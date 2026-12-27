import {
  formatLimitMb,
  MAX_SUBMISSION_BYTES,
  MAX_SUBMISSION_FILES,
  resolveAllowedMime,
  stripExtension,
  validateUploadFile,
} from './files';

export const ZIP_MAX_ENTRIES = 10_000;
export const ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const ZIP_MAX_SINGLE_ENTRY_BYTES = 80 * 1024 * 1024;
export const ZIP_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

// Source identity survives the desk's File[] handoff and roster re-analysis.
const archives = new WeakMap<File, { name: string }>();
export function importSourcePath(file: File) {
  const archive = archives.get(file);
  return [archive?.name, getClassAnswerImportPath(file)].filter(Boolean).join(' / ');
}

const IMPORT_PATH_KEY = '__classAnswerImportPath';
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export interface ImportedAnswerFile {
  file: File;
  path: string;
}

export interface ClassAnswerSourceRead {
  files: ImportedAnswerFile[];
  skippedFiles: number;
  archiveCount: number;
  warnings: string[];
  errors: string[];
}

export interface ZipReadOptions {
  maxEntries?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryBytes?: number;
  maxArchiveBytes?: number;
}

export type RosterMatch<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T; basis: 'exact' | 'cleaned' }
  | { kind: 'confirm'; candidates: T[]; reason: 'ambiguous' | 'fuzzy' }
  | { kind: 'none' };

export interface ClassAnswerImportGroup<T extends { id: string; username: string }> {
  id: string;
  sourceName: string;
  sourceKind: 'directory' | 'file';
  files: ImportedAnswerFile[];
  bytes: number;
  match: RosterMatch<T>;
  blockedReasons: string[];
}

export interface ClassAnswerImportSummary {
  inputFiles: number;
  pageCount: number;
  groupCount: number;
  matchedCount: number;
  needsConfirmationCount: number;
  blockedFileCount: number;
  skippedFileCount: number;
}

export interface ClassAnswerImportAnalysis<T extends { id: string; username: string }> {
  groups: ClassAnswerImportGroup<T>[];
  summary: ClassAnswerImportSummary;
}

export interface AnalyzeOptions {
  skippedFiles?: number;
  maxFilesPerGroup?: number;
  maxGroupBytes?: number;
}

const ZIP_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heic',
};

function withImportPath(file: File, path: string): File {
  try {
    Object.defineProperty(file, IMPORT_PATH_KEY, {
      value: path,
      configurable: true,
      enumerable: false,
    });
  } catch {
    const copy = new File([file], file.name, { type: file.type, lastModified: file.lastModified });
    Object.defineProperty(copy, IMPORT_PATH_KEY, {
      value: path,
      configurable: true,
      enumerable: false,
    });
    return copy;
  }
  return file;
}

export function getClassAnswerImportPath(file: File): string {
  const attached = (file as File & Record<string, unknown>)[IMPORT_PATH_KEY];
  if (typeof attached === 'string' && attached.trim()) return attached;
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return relative?.trim() || file.name;
}

function splitImportPath(rawPath: string): string[] {
  return rawPath
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
}

export function isJunkImportPath(rawPath: string): boolean {
  const parts = splitImportPath(rawPath);
  const basename = parts.at(-1) ?? '';
  return (
    parts.some((part) => part === '__MACOSX' || part === '.idea' || part === '.git') ||
    basename === '.DS_Store' ||
    basename === 'Thumbs.db' ||
    basename.startsWith('._')
  );
}

function safeZipPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '..' || part.includes('\0'))) return null;
  return parts.join('/');
}

function mimeForZipName(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return ZIP_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function decodeZipName(bytes: Uint8Array, utf8Flag: boolean): string {
  const encodings = utf8Flag ? ['utf-8'] : ['gb18030', 'utf-8'];
  for (const encoding of encodings) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // 继续尝试下一种编码，最后仅替换无法解码的字节。
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index++) {
      let value = index;
      for (let bit = 0; bit < 8; bit++) value = (value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1);
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflateRawBytes(
  compressed: Uint8Array,
  expectedBytes: number,
  maxBytes: number,
): Promise<Uint8Array> {
  const Decoder = globalThis.DecompressionStream;
  if (typeof Decoder !== 'function') {
    throw new Error('当前浏览器不支持本地展开压缩 ZIP，请改用未压缩 ZIP 或直接选择文件夹');
  }
  const stream = new Decoder('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const writeTask = (async () => {
    const input = new Uint8Array(compressed.byteLength);
    input.set(compressed);
    await writer.write(input);
    await writer.close();
  })();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes || total > expectedBytes) {
        await reader.cancel();
        throw new Error(`ZIP 内单个文件展开后超过 ${formatLimitMb(maxBytes)} MB 保护上限`);
      }
      chunks.push(value);
    }
    await writeTask;
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    await writeTask.catch(() => {});
    throw error;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('读取 ZIP 文件失败'));
    reader.readAsArrayBuffer(file);
  });
  return new Uint8Array(buffer);
}

export async function readZipArchive(
  archive: File,
  options: ZipReadOptions = {},
): Promise<ClassAnswerSourceRead> {
  const maxEntries = options.maxEntries ?? ZIP_MAX_ENTRIES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? ZIP_MAX_UNCOMPRESSED_BYTES;
  const maxSingleEntryBytes = options.maxSingleEntryBytes ?? ZIP_MAX_SINGLE_ENTRY_BYTES;
  const maxArchiveBytes = options.maxArchiveBytes ?? ZIP_MAX_ARCHIVE_BYTES;
  if (archive.size > maxArchiveBytes) {
    throw new Error(`ZIP 原文件超过 ${formatLimitMb(maxArchiveBytes)} MB 保护上限`);
  }
  const bytes = await readFileBytes(archive);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const scanStart = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= scanStart; offset--) {
    if (readU32(view, offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP 结构损坏：找不到中央目录');

  const diskNo = readU16(view, eocd + 4);
  const centralDiskNo = readU16(view, eocd + 6);
  const diskEntries = readU16(view, eocd + 8);
  const totalEntries = readU16(view, eocd + 10);
  const centralSize = readU32(view, eocd + 12);
  const centralOffset = readU32(view, eocd + 16);
  if (diskNo !== 0 || centralDiskNo !== 0 || diskEntries !== totalEntries) {
    throw new Error('暂不支持分卷 ZIP，请改用单卷压缩包或选择文件夹');
  }
  if (
    totalEntries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new Error('暂不支持 ZIP64 超大压缩包，请改用文件夹导入');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP 条目数 ${totalEntries} 超过 ${maxEntries} 个安全上限`);
  }
  if (centralOffset + centralSize > bytes.length) {
    throw new Error('ZIP 结构损坏：中央目录超出文件范围');
  }

  const files: ImportedAnswerFile[] = [];
  const warnings: string[] = [];
  let skippedFiles = 0;
  let declaredUncompressedTotal = 0;
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > bytes.length || readU32(view, cursor) !== 0x02014b50) {
      throw new Error('ZIP 结构损坏：中央目录条目无效');
    }
    const flags = readU16(view, cursor + 8);
    const method = readU16(view, cursor + 10);
    const expectedCrc = readU32(view, cursor + 16);
    const compressedSize = readU32(view, cursor + 20);
    const uncompressedSize = readU32(view, cursor + 24);
    const nameLength = readU16(view, cursor + 28);
    const extraLength = readU16(view, cursor + 30);
    const commentLength = readU16(view, cursor + 32);
    const localOffset = readU32(view, cursor + 42);
    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLength + extraLength + commentLength;
    if (nextCursor > bytes.length) throw new Error('ZIP 结构损坏：中央目录名称越界');
    const decodedName = decodeZipName(
      bytes.subarray(nameStart, nameStart + nameLength),
      (flags & 0x800) !== 0,
    );
    cursor = nextCursor;
    if (decodedName.endsWith('/')) continue;

    declaredUncompressedTotal += uncompressedSize;
    if (declaredUncompressedTotal > maxUncompressedBytes) {
      throw new Error(`ZIP 展开总大小超过 ${formatLimitMb(maxUncompressedBytes)} MB 安全上限`);
    }
    if (uncompressedSize > maxSingleEntryBytes) {
      throw new Error(`ZIP 内文件「${decodedName}」展开后超过 ${formatLimitMb(maxSingleEntryBytes)} MB 安全上限`);
    }
    const path = safeZipPath(decodedName);
    if (!path) {
      skippedFiles += 1;
      warnings.push(`已跳过不安全的 ZIP 路径：${decodedName}`);
      continue;
    }
    if (isJunkImportPath(path)) {
      skippedFiles += 1;
      continue;
    }
    const basename = path.split('/').at(-1) ?? path;
    const mimeType = mimeForZipName(basename);
    if (!resolveAllowedMime({ name: basename, type: mimeType })) {
      skippedFiles += 1;
      continue;
    }
    if (flags & 0x1) {
      skippedFiles += 1;
      warnings.push(`已跳过加密的 ZIP 文件：${path}`);
      continue;
    }
    if (method !== 0 && method !== 8) {
      skippedFiles += 1;
      warnings.push(`已跳过不支持的 ZIP 压缩方式（${method}）：${path}`);
      continue;
    }
    if (localOffset + 30 > bytes.length || readU32(view, localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 内文件「${path}」的本地文件头损坏`);
    }
    const localNameLength = readU16(view, localOffset + 26);
    const localExtraLength = readU16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < 0 || dataEnd > bytes.length) {
      throw new Error(`ZIP 内文件「${path}」的压缩数据越界`);
    }
    const compressed = bytes.subarray(dataStart, dataEnd);
    const uncompressed = method === 0
      ? compressed
      : await inflateRawBytes(compressed, uncompressedSize, maxSingleEntryBytes);
    if (uncompressed.byteLength !== uncompressedSize) {
      throw new Error(`ZIP 内文件「${path}」展开大小不一致，可能已损坏`);
    }
    if (crc32(uncompressed) !== expectedCrc) {
      throw new Error(`ZIP 内文件「${path}」校验失败，文件可能已损坏`);
    }
    const fileBytes = new Uint8Array(uncompressed.byteLength);
    fileBytes.set(uncompressed);
    const file = new File([fileBytes], basename, { type: mimeType });
    files.push({ file: withImportPath(file, path), path });
  }
  const source = { name: archive.name };
  for (const page of files) archives.set(page.file, source);
  files.sort((left, right) => collator.compare(left.path, right.path));
  return { files, skippedFiles, archiveCount: 1, warnings, errors: [] };
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (error: unknown) => void,
    ) => void;
  };
}
function readDirectoryBatch(
  reader: NonNullable<ReturnType<NonNullable<FileSystemEntryLike['createReader']>>>,
): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function readEntryFile(entry: FileSystemEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error(`无法读取拖入文件：${entry.name}`));
      return;
    }
    entry.file(resolve, reject);
  });
}

async function walkFileSystemEntry(
  entry: FileSystemEntryLike,
  parentPath: string,
  output: ImportedAnswerFile[],
): Promise<void> {
  const ownPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
  if (isJunkImportPath(ownPath)) return;
  if (entry.isDirectory) {
    const reader = entry.createReader?.();
    if (!reader) return;
    for (;;) {
      const batch = await readDirectoryBatch(reader);
      if (!batch.length) break;
      for (const child of batch) await walkFileSystemEntry(child, ownPath, output);
    }
    return;
  }
  if (!entry.isFile) return;
  const file = await readEntryFile(entry);
  output.push({ file: withImportPath(file, ownPath), path: ownPath });
}

async function expandSourceFiles(
  rawFiles: ImportedAnswerFile[],
  options: ZipReadOptions,
): Promise<ClassAnswerSourceRead> {
  const files: ImportedAnswerFile[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  let skippedFiles = 0;
  let archiveCount = 0;
  for (const entry of rawFiles) {
    if (entry.path.toLowerCase().endsWith('.zip')) {
      try {
        const archive = await readZipArchive(entry.file, options);
        const source = { name: `${entry.path} (#${archiveCount + 1})` };
        for (const page of archive.files) {
          archives.set(page.file, source);
          files.push(page);
        }
        skippedFiles += archive.skippedFiles;
        warnings.push(...archive.warnings);
        archiveCount += 1;
      } catch (error) {
        errors.push(`${entry.file.name}：${(error as Error).message}`);
      }
      continue;
    }
    if (isJunkImportPath(entry.path)) {
      skippedFiles += 1;
      continue;
    }
    files.push(entry);
  }
  return { files, skippedFiles, archiveCount, warnings, errors };
}

export async function readClassAnswerSources(
  sources: FileList | readonly File[],
  options: ZipReadOptions = {},
): Promise<ClassAnswerSourceRead> {
  const rawFiles: ImportedAnswerFile[] = Array.from(sources).map((file) => ({
    file,
    path: getClassAnswerImportPath(file),
  }));
  return expandSourceFiles(rawFiles, options);
}

export async function readClassAnswerDataTransfer(
  transfer: DataTransfer,
  options: ZipReadOptions = {},
): Promise<ClassAnswerSourceRead> {
  const rawFiles: ImportedAnswerFile[] = [];
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null })
      .webkitGetAsEntry?.();
    if (entry) {
      await walkFileSystemEntry(entry, '', rawFiles);
      continue;
    }
    const file = item.getAsFile();
    if (file) rawFiles.push({ file, path: getClassAnswerImportPath(file) });
  }
  if (!rawFiles.length) {
    for (const file of Array.from(transfer.files ?? [])) {
      rawFiles.push({ file, path: getClassAnswerImportPath(file) });
    }
  }
  return expandSourceFiles(rawFiles, options);
}

/** 识别类似微信/相册导出的纯随机哈希文件名（如 6BCC3B8D...），合并为整卷时改用更易读的默认名称 */
function looksLikeHashName(stem: string): boolean {
  return /^[0-9a-f]{16,}$/i.test(stem.replace(/[-_]/g, '')) || /^img[_-]?\d{6,}$/i.test(stem);
}

export function defaultMergedLabel(files: File[]): string {
  const firstStem = stripExtension(files[0].name);
  if (files.length === 1) return firstStem;
  if (looksLikeHashName(firstStem)) return `整卷答卷（${files.length}个文件）`;
  return `${firstStem}（共${files.length}个文件）`;
}

function displayStem(value: string): string {
  const dot = value.lastIndexOf('.');
  return (dot > 0 ? value.slice(0, dot) : value).trim();
}

function cleanRosterToken(value: string): string {
  let token = displayStem(value).normalize('NFKC').trim().toLowerCase();
  let previous = '';
  while (previous !== token) {
    previous = token;
    token = token
      .replace(/^[\[【(（]?\d{1,6}[\]】)）]?[\s._-]+/, '')
      .replace(/^(?:班级|姓名|学生|学号|作业|答卷|答案|扫描件|拍照|照片|收卷)[\s:_-]*/i, '')
      .replace(/^(?:周[末六日]|星期[一二三四五六日天])(?:作业|答卷)?[\s:_-]*/i, '');
  }
  token = token.replace(/(?:[\s._-]*[（(]\d{1,3}[)）]|[\s._-]+\d{1,3})$/, '');
  return token.replace(/[\s\u3000·•,，、:：;；_\-().（）[\]【】]+/g, '').trim();
}

function bareRosterName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function codePoints(value: string): string[] {
  return Array.from(value);
}

function editDistance(left: string, right: string, stopAfter = 2): number {
  const a = codePoints(left);
  const b = codePoints(right);
  if (Math.abs(a.length - b.length) > stopAfter) return stopAfter + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > stopAfter) return stopAfter + 1;
    previous = current;
  }
  return previous[b.length];
}

export function matchRosterStudent<T extends { id: string; username: string }>(
  sourceName: string,
  students: readonly T[],
): RosterMatch<T> {
  const raw = bareRosterName(sourceName);
  const exact = students.filter((student) => bareRosterName(student.username) === raw);
  if (exact.length === 1) return { kind: 'unique', student: exact[0], basis: 'exact' };
  if (exact.length > 1) return { kind: 'confirm', candidates: exact, reason: 'ambiguous' };

  const cleaned = cleanRosterToken(sourceName);
  if (!cleaned) return { kind: 'none' };
  const cleanedExact = students.filter((student) => cleanRosterToken(student.username) === cleaned);
  if (cleanedExact.length === 1) {
    return { kind: 'unique', student: cleanedExact[0], basis: 'cleaned' };
  }
  if (cleanedExact.length > 1) {
    return { kind: 'confirm', candidates: cleanedExact, reason: 'ambiguous' };
  }

  const bounded = students.filter((student) => {
    const username = cleanRosterToken(student.username);
    if (!username) return false;
    const index = cleaned.indexOf(username);
    if (index < 0) return false;
    const before = cleaned[index - 1];
    const after = cleaned[index + username.length];
    return (!before || !/[a-z0-9]/i.test(before)) && (!after || !/[a-z0-9]/i.test(after));
  });
  if (bounded.length === 1) return { kind: 'unique', student: bounded[0], basis: 'cleaned' };
  if (bounded.length > 1) return { kind: 'confirm', candidates: bounded, reason: 'ambiguous' };

  const fuzzy = students.filter((student) => {
    const username = cleanRosterToken(student.username);
    return username.length >= 2 && cleaned.length >= 2 && editDistance(cleaned, username, 1) === 1;
  });
  if (fuzzy.length) return { kind: 'confirm', candidates: fuzzy, reason: 'fuzzy' };
  return { kind: 'none' };
}

function isFlatWrapper(
  directory: string,
  files: readonly ImportedAnswerFile[],
  students: readonly { id: string; username: string }[],
): boolean {
  if (matchRosterStudent(directory, students).kind !== 'none') return false;

  // 无名册或名册不全时，识别显式作业包装及不同姓名，保留单生目录中的数字页码。
  if (/(?:作业|答卷|收卷|homework)$/i.test(directory)) return true;
  const names = new Set<string>();
  for (const { file } of files) {
    if (students.length && matchRosterStudent(file.name, students).kind !== 'none') return true;
    const name = cleanRosterToken(file.name);
    if (/^\p{L}+$/u.test(name)) names.add(name);
    if (names.size > 1) return true;
  }
  return false;
}

function normalizeRelativePaths(
  files: readonly ImportedAnswerFile[],
  students: readonly { id: string; username: string }[],
): ImportedAnswerFile[] {
  const paths = files.map(({ path, file }) => splitImportPath(path || file.name));
  let depth = 0;
  while (paths[0]?.[depth]) {
    const directory = paths[0][depth];
    const shared = paths.every((parts) =>
      parts.length >= depth + 2 && parts[depth] === directory,
    );
    if (!shared || matchRosterStudent(directory, students).kind !== 'none') break;
    const hasSubdirectory = paths.some((parts) => parts.length >= depth + 3);
    if (!hasSubdirectory && !isFlatWrapper(directory, files, students)) break;
    depth++;
  }
  return files.map(({ file }, index) => ({ file, path: paths[index].slice(depth).join('/') }));
}

function groupFlatFiles<T extends { id: string; username: string }>(
  files: readonly ImportedAnswerFile[],
  students: readonly T[],
): Array<{ sourceName: string; files: ImportedAnswerFile[]; match: RosterMatch<T> }> {
  const grouped = new Map<
    string,
    { sourceName: string; files: ImportedAnswerFile[]; match: RosterMatch<T> }
  >();
  for (const entry of files) {
    const match = matchRosterStudent(entry.file.name, students);
    let key = `__single__:${entry.path}`;
    if (match.kind === 'unique') {
      key = `student:${match.student.id}`;
    } else if (match.kind === 'confirm' && match.candidates.length) {
      key = `confirm:${cleanRosterToken(entry.file.name)}`;
    }
    const existing = grouped.get(key);
    if (existing) {
      existing.files.push(entry);
    } else {
      grouped.set(key, {
        sourceName: match.kind === 'unique' ? match.student.username : displayStem(entry.file.name),
        files: [entry],
        match,
      });
    }
  }
  return [...grouped.values()];
}

export function analyzeClassAnswerImport<T extends { id: string; username: string }>(
  rawFiles: readonly ImportedAnswerFile[],
  students: readonly T[],
  options: AnalyzeOptions = {},
): ClassAnswerImportAnalysis<T> {
  const maxFilesPerGroup = options.maxFilesPerGroup ?? MAX_SUBMISSION_FILES;
  const maxGroupBytes = options.maxGroupBytes ?? MAX_SUBMISSION_BYTES;
  let skipped = options.skippedFiles ?? 0;
  const supported: ImportedAnswerFile[] = [];
  for (const entry of rawFiles) {
    if (isJunkImportPath(entry.path || entry.file.name)) {
      skipped += 1;
      continue;
    }
    if (!resolveAllowedMime(entry.file)) {
      skipped += 1;
      continue;
    }
    supported.push(entry);
  }
  if (!supported.length) {
    return {
      groups: [],
      summary: {
        inputFiles: skipped,
        pageCount: 0,
        groupCount: 0,
        matchedCount: 0,
        needsConfirmationCount: 0,
        blockedFileCount: 0,
        skippedFileCount: skipped,
      },
    };
  }

  // Each archive is an independent collection, even when names or paths coincide.
  const sources = new Map<object | undefined, ImportedAnswerFile[]>();
  for (const entry of supported) {
    const source = archives.get(entry.file);
    const files = sources.get(source) ?? [];
    files.push(entry);
    sources.set(source, files);
  }
  const rawGroups = [...sources.values()].flatMap((source) => {
    const directories = new Map<string, {
      sourceName: string;
      sourceKind: 'directory';
      files: ImportedAnswerFile[];
      match: RosterMatch<T>;
    }>();
    const flatFiles: ImportedAnswerFile[] = [];
    for (const entry of normalizeRelativePaths(source, students)) {
      const parents = splitImportPath(entry.path).slice(0, -1);
      if (!parents.length) {
        flatFiles.push(entry);
        continue;
      }
      // Only collapse subfolders under the same uniquely identified ancestor.
      const matches = parents.map((name) => matchRosterStudent(name, students));
      const candidates = new Map<string, T>();
      for (const match of matches) {
        if (match.kind === 'unique') candidates.set(match.student.id, match.student);
        if (match.kind === 'confirm') {
          for (const student of match.candidates) candidates.set(student.id, student);
        }
      }
      const owner = matches.findIndex((match) => match.kind === 'unique');
      const safe = owner >= 0 && candidates.size === 1 && !matches.some((match) => match.kind === 'confirm');
      const key = parents.slice(0, safe ? owner + 1 : parents.length).join('/');
      const existing = directories.get(key);
      if (existing) {
        existing.files.push(entry);
        continue;
      }
      const match: RosterMatch<T> = safe ? matches[owner]
        : candidates.size > 1 ? { kind: 'confirm', candidates: [...candidates.values()], reason: 'ambiguous' }
        : matches.find((candidate) => candidate.kind === 'confirm') ?? { kind: 'none' };
      directories.set(key, {
        sourceName: safe ? parents[owner] : parents.join(' · '),
        sourceKind: 'directory',
        files: [entry],
        match,
      });
    }
    return [
      ...directories.values(),
      ...groupFlatFiles(flatFiles, students).map((group) => ({ ...group, sourceKind: 'file' as const })),
    ];
  });

  const groups: ClassAnswerImportGroup<T>[] = rawGroups.map((group, index) => {
      const files = [...group.files].sort((left, right) =>
        collator.compare(left.path, right.path),
      );
      const bytes = files.reduce((total, entry) => total + entry.file.size, 0);
      const blockedReasons: string[] = [];
      if (files.length > maxFilesPerGroup) {
        blockedReasons.push(
          `该组共 ${files.length} 页，超过单份答卷 ${maxFilesPerGroup} 页上限；文件已完整保留，未截断`,
        );
      }
      if (bytes > maxGroupBytes) {
        blockedReasons.push(
          `该组共 ${formatLimitMb(bytes)} MB，超过单份答卷 ${formatLimitMb(maxGroupBytes)} MB 上限；请拆分后再提交`,
        );
      }
      for (const entry of files) {
        const validation = validateUploadFile(entry.file);
        if (!validation.ok) {
          blockedReasons.push(validation.error);
          break;
        }
      }
      return {
        id: `g_${index}_${group.sourceKind}_${group.sourceName}_${files[0]?.path ?? ''}`,
        sourceName: group.sourceName,
        sourceKind: group.sourceKind,
        files,
        bytes,
        match: group.match,
        blockedReasons,
      };
    });
  if (groups.some((group) => group.sourceKind === 'directory')) {
    groups.sort((left, right) => collator.compare(left.sourceName, right.sourceName));
  }

  const blockedFileCount = groups.reduce(
    (total, group) => total + (group.blockedReasons.length ? group.files.length : 0),
    0,
  );
  const matchedCount = groups.filter((group) => group.match.kind === 'unique').length;
  return {
    groups,
    summary: {
      inputFiles: supported.length + skipped,
      pageCount: groups.reduce((total, group) => total + group.files.length, 0),
      groupCount: groups.length,
      matchedCount,
      needsConfirmationCount: groups.length - matchedCount,
      blockedFileCount,
      skippedFileCount: skipped,
    },
  };
}
