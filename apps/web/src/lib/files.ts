export const ALLOWED_MIMES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
] as const;

export type AllowedMime = (typeof ALLOWED_MIMES)[number];

export const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SUBMISSION_BYTES = 64 * 1024 * 1024;
export const MAX_SUBMISSION_FILES = 40;
export const UPLOAD_LIMIT_HINT = 'PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB';

export function getSingleFileLimitBytes(mime: AllowedMime | null | undefined): number {
  return mime === 'application/pdf' ? MAX_PDF_SINGLE_FILE_BYTES : MAX_SINGLE_FILE_BYTES;
}

export function formatLimitMb(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}
export const MAX_UPLOAD_FILENAME_LENGTH = 200;
export const UPLOAD_COMPRESS_THRESHOLD_BYTES = Math.round(1.5 * 1024 * 1024);
export const UPLOAD_COMPRESS_MAX_EDGE = 2400;
export const UPLOAD_COMPRESS_QUALITY = 0.86;
export const SORT_IMAGE_FALLBACK_MAX_BYTES = Math.round(2.2 * 1024 * 1024);

const EXT_TO_MIME: Record<string, AllowedMime> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heic',
};

const MIME_TO_DEFAULT_EXT: Record<AllowedMime, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

const MIME_ALIASES: Record<string, AllowedMime> = {
  'application/pdf': 'application/pdf',
  'application/x-pdf': 'application/pdf',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/jfif': 'image/jpeg',
  'image/png': 'image/png',
  'image/x-png': 'image/png',
  'image/webp': 'image/webp',
  'image/heic': 'image/heic',
  'image/heif': 'image/heic',
  'image/heic-sequence': 'image/heic',
  'image/heif-sequence': 'image/heic',
};

function normalizeRawMime(raw: string): AllowedMime | null {
  const clean = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!clean) return null;
  if (MIME_ALIASES[clean]) return MIME_ALIASES[clean];
  if (clean.startsWith('image/heif') || clean.startsWith('image/heic')) {
    return 'image/heic';
  }
  return null;
}

function isGenericBinaryMime(raw: string): boolean {
  const clean = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    !clean ||
    clean === 'application/octet-stream' ||
    clean === 'binary/octet-stream' ||
    clean === 'image/*'
  );
}

/** 根据文件头魔数兜底识别真实格式（兼容微信/安卓相册无扩展名或空 MIME 文件） */
export function detectMimeFromHeaderBytes(bytes: Uint8Array): AllowedMime | null {
  if (bytes.length < 4) return null;
  // PDF: %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // HEIC/HEIF: ISO BMFF ....ftyp(heic|heix|hevc|hevx|mif1|msf1|heif)
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heif'].includes(brand)) {
      return 'image/heic';
    }
  }
  return null;
}

export function resolveAllowedMime(file: Pick<File, 'name' | 'type'>): AllowedMime | null {
  const raw = (file.type || '').trim().toLowerCase();
  if (raw) {
    const normalized = normalizeRawMime(raw);
    if (normalized) return normalized;
    if (!isGenericBinaryMime(raw)) return null;
  }
  const dotIdx = file.name.lastIndexOf('.');
  if (dotIdx < 0) return null;
  const ext = file.name.slice(dotIdx + 1).toLowerCase();
  return EXT_TO_MIME[ext] ?? null;
}

/** 异步 MIME 解析：先按规范化 MIME 与扩展名识别，未知/无扩展名时读前 1024 字节魔数兜底 */
export async function resolveAllowedMimeAsync(file: File): Promise<AllowedMime | null> {
  const syncMime = resolveAllowedMime(file);
  if (syncMime) return syncMime;
  const raw = (file.type || '').trim().toLowerCase();
  // 显式非二进制安全拒绝（如 text/html、application/javascript），避免绕过校验
  if (raw && !isGenericBinaryMime(raw)) {
    return null;
  }
  if (file.size === 0 || typeof file.slice !== 'function') return null;
  try {
    const headerSlice = file.slice(0, 1024);
    let buf: ArrayBuffer;
    if (typeof headerSlice.arrayBuffer === 'function') {
      buf = await headerSlice.arrayBuffer();
    } else {
      buf = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(new Error('read header failed'));
        reader.readAsArrayBuffer(headerSlice);
      });
    }
    return detectMimeFromHeaderBytes(new Uint8Array(buf));
  } catch {
    return null;
  }
}

/** 规范化上传文件名：空文件名补默认名，超过 200 字符截断并保留扩展名 */
export function sanitizeUploadFilename(
  rawName: string | undefined | null,
  mime: AllowedMime,
  fallbackIndex = 1,
): string {
  const cleaned = (rawName ?? '')
    .replace(/[\u0000-\u001f\u007f/\\]+/g, '_')
    .trim();
  const defaultExt = MIME_TO_DEFAULT_EXT[mime];
  if (!cleaned) {
    return `file_${fallbackIndex}.${defaultExt}`;
  }
  if (cleaned.length <= MAX_UPLOAD_FILENAME_LENGTH) {
    return cleaned;
  }
  const dotIdx = cleaned.lastIndexOf('.');
  const rawExt = dotIdx > 0 ? cleaned.slice(dotIdx) : '';
  const ext = rawExt.length >= 2 && rawExt.length <= 16 ? rawExt : `.${defaultExt}`;
  const maxStemLen = Math.max(1, MAX_UPLOAD_FILENAME_LENGTH - ext.length);
  return `${cleaned.slice(0, maxStemLen)}${ext}`;
}

export function validateUploadFile(
  file: File,
): { ok: true; mime: AllowedMime } | { ok: false; error: string } {
  const mime = resolveAllowedMime(file);
  if (!mime) {
    return {
      ok: false,
      error: `不支持的文件格式「${file.name || '未命名文件'}」，仅支持 PDF、JPG、PNG、WebP、HEIC`,
    };
  }
  if (file.size === 0) {
    return { ok: false, error: `文件「${file.name || '未命名文件'}」为空` };
  }
  const limitBytes = getSingleFileLimitBytes(mime);
  if (file.size > limitBytes) {
    return {
      ok: false,
      error: `文件「${file.name || '未命名文件'}」超过 ${formatLimitMb(limitBytes)} MB 单文件限制`,
    };
  }
  return { ok: true, mime };
}

export function validateFileGroup(
  files: File[],
  options?: { maxTotalBytes?: number; maxFiles?: number },
): { ok: true; items: Array<{ file: File; mime: AllowedMime }> } | { ok: false; error: string } {
  const maxFiles = options?.maxFiles ?? MAX_SUBMISSION_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SUBMISSION_BYTES;
  if (!files.length) return { ok: false, error: '请至少选择一个文件' };
  if (files.length > maxFiles) {
    return { ok: false, error: `单次上传最多包含 ${maxFiles} 个文件` };
  }
  const items: Array<{ file: File; mime: AllowedMime }> = [];
  let totalBytes = 0;
  for (const f of files) {
    const check = validateUploadFile(f);
    if (!check.ok) return check;
    totalBytes += f.size;
    items.push({ file: f, mime: check.mime });
  }
  if (totalBytes > maxTotalBytes) {
    return {
      ok: false,
      error: `所选文件总大小超过 ${formatLimitMb(maxTotalBytes)} MB 限制，请压缩或拆分后上传`,
    };
  }
  return { ok: true, items };
}

/**
 * 增量预检新选/拖入/粘贴的文件：即时校验单文件上限（PDF ≤ 50 MB / 图片 ≤ 20 MB）、
 * 累计文件数量上限（默认 40）与累计总大小上限（默认 64 MB）。
 */
export function validateIncomingFiles(
  incoming: readonly File[],
  existing: readonly File[] = [],
  options?: { maxTotalBytes?: number; maxFiles?: number },
): { valid: File[]; error?: string } {
  const maxFiles = options?.maxFiles ?? MAX_SUBMISSION_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SUBMISSION_BYTES;
  const valid: File[] = [];
  let firstError: string | undefined;
  let totalBytes = existing.reduce((sum, f) => sum + f.size, 0);
  let totalCount = existing.length;

  for (const file of incoming) {
    const check = validateUploadFile(file);
    if (!check.ok) {
      firstError ??= check.error;
      continue;
    }
    if (totalCount + 1 > maxFiles) {
      firstError ??= `单次上传最多包含 ${maxFiles} 个文件`;
      break;
    }
    if (totalBytes + file.size > maxTotalBytes) {
      firstError ??= `所选文件总大小超过 ${formatLimitMb(maxTotalBytes)} MB 限制，请压缩或拆分后上传`;
      continue;
    }
    totalBytes += file.size;
    totalCount += 1;
    valid.push(file);
  }

  return { valid, error: firstError };
}

export function stripExtension(filename: string): string {
  return filename.replace(/\.[^.]+$/, '').trim() || filename;
}

export type StudentMatchResult<T extends { id: string; username: string }> =
  | { kind: 'unique'; student: T }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[a-z0-9]/i.test(ch);
}

/**
 * 严格两阶段匹配（保留用户名里的 _ / . / -）：
 * 1. 去扩展名整串精确匹配优先；
 * 2. 在非字母数字边界处查找完整用户名出现区间，剔除被更长命中区间完全包含的短子串；
 *    仅剩 1 名唯一学生才返回 unique，多候选返回 ambiguous 交给教师确认。
 */
export function matchStudentFromFilename<T extends { id: string; username: string }>(
  filename: string,
  students: T[],
): StudentMatchResult<T> {
  const stem = stripExtension(filename).toLowerCase();
  const exact = students.filter((s) => s.username.toLowerCase() === stem);
  if (exact.length === 1) return { kind: 'unique', student: exact[0] };
  if (exact.length > 1) return { kind: 'ambiguous', candidates: exact };

  interface Hit {
    student: T;
    start: number;
    end: number;
  }
  const hits: Hit[] = [];
  for (const s of students) {
    const u = s.username.toLowerCase();
    if (!u) continue;
    let from = 0;
    while (from <= stem.length - u.length) {
      const idx = stem.indexOf(u, from);
      if (idx < 0) break;
      const before = stem[idx - 1];
      const after = stem[idx + u.length];
      if (isWordBoundaryChar(before) && isWordBoundaryChar(after)) {
        hits.push({ student: s, start: idx, end: idx + u.length });
      }
      from = idx + 1;
    }
  }

  if (!hits.length) return { kind: 'none' };

  // 剔除被同一文本中更长命中区间严格覆盖的短用户名（如期中_zhang_san.pdf 中的 zhang 被 zhang_san 覆盖）
  const maximal = hits.filter(
    (h) =>
      !hits.some(
        (other) =>
          other.student.id !== h.student.id &&
          other.start <= h.start &&
          other.end >= h.end &&
          other.end - other.start > h.end - h.start,
      ),
  );

  const uniqueMap = new Map<string, T>();
  for (const h of maximal) uniqueMap.set(h.student.id, h.student);
  const candidates = [...uniqueMap.values()];
  if (candidates.length === 1) return { kind: 'unique', student: candidates[0] };
  return { kind: 'ambiguous', candidates };
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`无法读取文件「${file.name}」`));
    reader.readAsDataURL(file);
  });
}

function encodeImageWithCanvas(
  img: HTMLImageElement,
  width: number,
  height: number,
  quality: number,
): string | null {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg;base64,')) return null;
    const base64 = dataUrl.slice('data:image/jpeg;base64,'.length);
    return base64 || null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function compressUploadImageIfNeeded(
  file: File,
  mime: 'image/jpeg' | 'image/png' | 'image/webp',
): Promise<{ mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string; bytes: number }> {
  const fallbackOriginal = async () => {
    const data = await fileToBase64(file);
    return { mime, data, bytes: file.size };
  };

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return fallbackOriginal();
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return fallbackOriginal();

    const needCompress =
      file.size > UPLOAD_COMPRESS_THRESHOLD_BYTES || Math.max(w, h) > UPLOAD_COMPRESS_MAX_EDGE;
    if (!needCompress) {
      return fallbackOriginal();
    }

    const target = computeSafePhotoTargetSize(
      w,
      h,
      UPLOAD_COMPRESS_MAX_EDGE,
      IOS_SAFARI_CANVAS_MAX_PIXELS,
    );
    const compressed = encodeImageWithCanvas(img, target.width, target.height, UPLOAD_COMPRESS_QUALITY);
    if (!compressed) return fallbackOriginal();
    const compressedBytes = estimateBase64Bytes(compressed);
    // 仅在压缩确实缩小体积或原图超尺寸时采用压缩结果
    if (compressedBytes < file.size || Math.max(w, h) > UPLOAD_COMPRESS_MAX_EDGE) {
      return { mime: 'image/jpeg', data: compressed, bytes: compressedBytes };
    }
    return fallbackOriginal();
  } catch {
    return fallbackOriginal();
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function encodeImageToBlobWithCanvas(
  img: HTMLImageElement,
  width: number,
  height: number,
  quality: number,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    if (typeof canvas.toBlob === 'function') {
      return await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
      });
    }
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function compressImageFileToBinary(
  file: File,
  mime: 'image/jpeg' | 'image/png' | 'image/webp',
  sanitizedName: string,
): Promise<{ file: File; mime: 'image/jpeg' | 'image/png' | 'image/webp'; name: string; bytes: number }> {
  const fallbackOriginal = () => ({
    file,
    mime,
    name: sanitizedName,
    bytes: file.size,
  });

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return fallbackOriginal();
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return fallbackOriginal();

    const needCompress =
      file.size > UPLOAD_COMPRESS_THRESHOLD_BYTES || Math.max(w, h) > UPLOAD_COMPRESS_MAX_EDGE;
    if (!needCompress) {
      return fallbackOriginal();
    }

    const target = computeSafePhotoTargetSize(
      w,
      h,
      UPLOAD_COMPRESS_MAX_EDGE,
      IOS_SAFARI_CANVAS_MAX_PIXELS,
    );
    const blob = await encodeImageToBlobWithCanvas(img, target.width, target.height, UPLOAD_COMPRESS_QUALITY);
    if (!blob || blob.size === 0) return fallbackOriginal();
    if (blob.size < file.size || Math.max(w, h) > UPLOAD_COMPRESS_MAX_EDGE) {
      const jpegName = sanitizeUploadFilename(
        sanitizedName.replace(/\.[^.]+$/, '.jpg'),
        'image/jpeg',
      );
      const compressedFile = new File([blob], jpegName, {
        type: 'image/jpeg',
        lastModified: file.lastModified || Date.now(),
      });
      return {
        file: compressedFile,
        mime: 'image/jpeg',
        name: jpegName,
        bytes: compressedFile.size,
      };
    }
    return fallbackOriginal();
  } catch {
    return fallbackOriginal();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareUploadPayloads(
  files: File[],
  options?: {
    onProgress?: (processed: number, total: number) => void;
    maxTotalBytes?: number;
    maxFiles?: number;
  },
): Promise<Array<{ mime: AllowedMime; name: string; data: string }>> {
  const maxFiles = options?.maxFiles ?? MAX_SUBMISSION_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SUBMISSION_BYTES;
  if (!files.length) throw new Error('请至少选择一个文件');
  if (files.length > maxFiles) {
    throw new Error(`单次上传最多包含 ${maxFiles} 个文件`);
  }

  const out: Array<{ mime: AllowedMime; name: string; data: string }> = [];
  let totalBytes = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const displayName = file.name || `文件 ${i + 1}`;
    const mime = await resolveAllowedMimeAsync(file);
    if (!mime) {
      throw new Error(`不支持的文件格式「${displayName}」，仅支持 PDF、JPG、PNG、WebP、HEIC`);
    }
    if (file.size === 0) {
      throw new Error(`文件「${displayName}」为空`);
    }

    const isCompressibleImage = mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
    const singleLimit = getSingleFileLimitBytes(mime);
    const rawLimit = isCompressibleImage ? SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES : singleLimit;
    if (file.size > rawLimit) {
      throw new Error(`文件「${displayName}」超过 ${formatLimitMb(rawLimit)} MB 单文件限制`);
    }

    let finalMime: AllowedMime = mime;
    let data: string;
    let finalBytes: number;

    if (isCompressibleImage) {
      const prepared = await compressUploadImageIfNeeded(file, mime);
      finalMime = prepared.mime;
      data = prepared.data;
      finalBytes = prepared.bytes;
    } else {
      data = await fileToBase64(file);
      finalBytes = file.size;
    }

    const finalSingleLimit = getSingleFileLimitBytes(finalMime);
    if (finalBytes > finalSingleLimit) {
      throw new Error(`文件「${displayName}」超过 ${formatLimitMb(finalSingleLimit)} MB 单文件限制`);
    }
    totalBytes += finalBytes;
    if (totalBytes > maxTotalBytes) {
      throw new Error(
        `所选文件总大小超过 ${formatLimitMb(maxTotalBytes)} MB 限制，请压缩或拆分后上传`,
      );
    }

    out.push({
      mime: finalMime,
      name: sanitizeUploadFilename(file.name, finalMime, i + 1),
      data,
    });
    options?.onProgress?.(i + 1, files.length);
  }
  return out;
}

export function isDocxFile(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = (file.type || '').toLowerCase();
  return (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    /\.docx$/i.test(file.name)
  );
}

/** 从粘贴事件提取剪贴板图片文件（支持微信/系统截图 Ctrl+V 直接粘入上传区） */
export function extractClipboardImageFiles(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  const items = Array.from(clipboardData.items ?? []);
  let seq = 1;
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (!f) continue;
    const mime = resolveAllowedMime(f);
    if (!mime) continue;
    if (!f.name || f.name === 'image.png' || f.name === 'blob') {
      const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
      const stamped = new File([f], `粘贴页面_${String(Date.now()).slice(-4)}_${seq++}.${ext}`, {
        type: mime,
        lastModified: Date.now(),
      });
      files.push(stamped);
    } else {
      files.push(f);
    }
  }
  return files;
}

const CN_PAGE_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function pageOrderKey(name: string): { explicitPage: number | null; norm: string } {
  const stem = stripExtension(name).normalize('NFKC');
  const mExplicit =
    stem.match(/(?:第\s*(\d+)\s*页|page[\s._-]*(\d+)|(?:^|[\s._-])p(\d+)(?:$|[\s._-]))/i) ??
    stem.match(/第([一二三四五六七八九十])页/);
  if (mExplicit) {
    const raw = mExplicit[1] ?? mExplicit[2] ?? mExplicit[3];
    if (raw) {
      const num = /^\d+$/.test(raw) ? Number(raw) : (CN_PAGE_NUM[raw] ?? null);
      if (num !== null) return { explicitPage: num, norm: stem };
    }
  }
  return { explicitPage: null, norm: stem };
}

/**
 * 本地零延迟自然页序整理：
 * 1) 优先识别显式页码（第1页 / page2 / p3）；
 * 2) 其次按文件名自然数字序（IMG_2 < IMG_10）；
 * 返回新的索引排列 order[]（对应原数组下标）。
 */
export function computeNaturalFileOrder(files: ReadonlyArray<Pick<File, 'name'>>): number[] {
  return files
    .map((f, index) => ({ index, ...pageOrderKey(f.name) }))
    .sort((a, b) => {
      if (a.explicitPage !== null && b.explicitPage !== null && a.explicitPage !== b.explicitPage) {
        return a.explicitPage - b.explicitPage;
      }
      if (a.explicitPage !== null && b.explicitPage === null) return -1;
      if (a.explicitPage === null && b.explicitPage !== null) return 1;
      const cmp = a.norm.localeCompare(b.norm, 'zh-CN', { numeric: true, sensitivity: 'base' });
      return cmp !== 0 ? cmp : a.index - b.index;
    })
    .map((x) => x.index);
}

const RANDOM_OR_OPAQUE_FILENAME_RE =
  /(?:^|[\s._-])(?:mmexport|wx_camera|wechat|screenshot|粘贴页面|image|blob)\d*/i;
const LONG_HASH_OR_TIMESTAMP_RE = /(?:[0-9a-f]{8,}|\d{9,})/i;

/**
 * 判断一组文件名是否包含可区分的自然页码特征（例如「第1页/第2页」「page1/page2」「scan_01/scan_02」）。
 * 微信导出随机名（mmexport171...）、纯十六进制哈希、粘贴截图或无序号照片返回 false，
 * 交由后台静默缩略图智能排页处理。
 */
export function hasDistinguishableNaturalOrder(
  files: ReadonlyArray<Pick<File, 'name'>>,
): boolean {
  if (files.length < 2) return true;
  const parsed = files.map((f) => pageOrderKey(f.name));
  const explicitPages = parsed
    .map((p) => p.explicitPage)
    .filter((n): n is number => n !== null);
  if (explicitPages.length === files.length && new Set(explicitPages).size >= 2) {
    return true;
  }

  const smallSeqNumbers: number[] = [];
  for (const item of parsed) {
    if (item.explicitPage !== null) {
      smallSeqNumbers.push(item.explicitPage);
      continue;
    }
    if (
      RANDOM_OR_OPAQUE_FILENAME_RE.test(item.norm) ||
      LONG_HASH_OR_TIMESTAMP_RE.test(item.norm)
    ) {
      return false;
    }
    const nums = item.norm.match(/\d+/g);
    if (!nums || nums.length === 0) continue;
    const lastNum = Number(nums[nums.length - 1]);
    if (Number.isInteger(lastNum) && lastNum >= 0 && lastNum <= 99) {
      smallSeqNumbers.push(lastNum);
    }
  }

  return smallSeqNumbers.length === files.length && new Set(smallSeqNumbers).size >= 2;
}

/** 立即返回按自然页序排列后的文件数组、映射下标及是否发生重排 */
export function sortFilesNaturally<T extends Pick<File, 'name'>>(
  files: readonly T[],
): { ordered: T[]; order: number[]; changed: boolean } {
  const order = computeNaturalFileOrder(files);
  const changed = !order.every((origIdx, pos) => origIdx === pos);
  const ordered = order.map((idx) => files[idx]).filter((f): f is T => Boolean(f));
  return { ordered, order, changed };
}

/**
 * 按稳定对象/ID 合并异步排序结果到最新列表：
 * - 仅重排仍存在于 current 中的目标子集；
 * - 异步排序期间新追加的文件顺延保留在末尾，已删除的文件不会被复活，彻底杜绝丢页或死灰复燃。
 */
export function mergeReorderedItems<T>(
  current: readonly T[],
  orderedSnapshot: readonly T[],
  keyOf: (item: T) => unknown = (x) => x,
): T[] {
  const currentMap = new Map<unknown, T>();
  for (const item of current) currentMap.set(keyOf(item), item);
  const placed = new Set<unknown>();
  const out: T[] = [];
  for (const snap of orderedSnapshot) {
    const k = keyOf(snap);
    const live = currentMap.get(k);
    if (live !== undefined && !placed.has(k)) {
      out.push(live);
      placed.add(k);
    }
  }
  for (const item of current) {
    const k = keyOf(item);
    if (!placed.has(k)) {
      out.push(item);
      placed.add(k);
    }
  }
  return out;
}

/** 将待排页序的图片压为轻缩略图（<= 768px JPEG）供 AI 智能排页序低成本秒判 */
export async function compressImageForSort(
  file: File,
  maxDim = 768,
): Promise<{ mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string } | null> {
  const mime = await resolveAllowedMimeAsync(file);
  if (!mime || mime === 'application/pdf' || mime === 'image/heic') return null;
  const safeFallback = async (): Promise<{
    mime: 'image/jpeg' | 'image/png' | 'image/webp';
    data: string;
  } | null> => {
    if (file.size > SORT_IMAGE_FALLBACK_MAX_BYTES) return null;
    return { mime, data: await fileToBase64(file) };
  };
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return safeFallback();
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return safeFallback();
    const target = computeSafePhotoTargetSize(w, h, maxDim, IOS_SAFARI_CANVAS_MAX_PIXELS);
    const b64 = encodeImageWithCanvas(img, target.width, target.height, 0.72);
    if (!b64) return safeFallback();
    return { mime: 'image/jpeg', data: b64 };
  } catch {
    return safeFallback();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export type SingleQuestionPhotoMime = 'image/jpeg' | 'image/png' | 'image/webp';
export const SINGLE_QUESTION_PHOTO_MAX_BYTES = 6 * 1024 * 1024;
export const SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES = 30 * 1024 * 1024;
export const SINGLE_QUESTION_PHOTO_COMPRESS_THRESHOLD = 4 * 1024 * 1024;
export const SINGLE_QUESTION_PHOTO_MAX_EDGE = 2400;
export const IOS_SAFARI_CANVAS_MAX_PIXELS = 16_000_000;

/** 计算兼顾清晰度与 iOS Safari 16.7MP Canvas 像素上限的安全目标尺寸 */
export function computeSafePhotoTargetSize(
  width: number,
  height: number,
  maxEdge = SINGLE_QUESTION_PHOTO_MAX_EDGE,
  maxPixels = IOS_SAFARI_CANVAS_MAX_PIXELS,
): { width: number; height: number; resized: boolean } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const scale = Math.min(1, maxEdge / Math.max(safeW, safeH));
  let targetW = Math.max(1, Math.round(safeW * scale));
  let targetH = Math.max(1, Math.round(safeH * scale));
  if (targetW * targetH > maxPixels) {
    const pixelScale = Math.sqrt(maxPixels / (targetW * targetH));
    targetW = Math.max(1, Math.floor(targetW * pixelScale));
    targetH = Math.max(1, Math.floor(targetH * pixelScale));
  }
  return { width: targetW, height: targetH, resized: targetW < safeW || targetH < safeH };
}

function estimateBase64Bytes(b64: string): number {
  const trimmed = b64.trim();
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

/**
 * 预处理单题拍照原图：
 * - 当体积 > 4 MB 或最长边 > 2400px 时，按安全 Canvas 尺寸（<= 2400px 且 <= 16MP）压缩为 JPEG(0.88)；
 * - 压缩失败时自动回退原图并执行最终 <= 6 MB 校验，兼容现代手机 6–12 MB 直拍原图。
 */
export async function prepareSingleQuestionPhoto(
  file: File,
  options?: {
    maxBytes?: number;
    compressOverBytes?: number;
    maxEdge?: number;
    quality?: number;
  },
): Promise<{ mime: SingleQuestionPhotoMime; data: string }> {
  const maxBytes = options?.maxBytes ?? SINGLE_QUESTION_PHOTO_MAX_BYTES;
  const compressOverBytes = options?.compressOverBytes ?? SINGLE_QUESTION_PHOTO_COMPRESS_THRESHOLD;
  const maxEdge = options?.maxEdge ?? SINGLE_QUESTION_PHOTO_MAX_EDGE;
  const quality = options?.quality ?? 0.88;

  const allowed = await resolveAllowedMimeAsync(file);
  if (allowed !== 'image/jpeg' && allowed !== 'image/png' && allowed !== 'image/webp') {
    throw new Error('仅支持 JPEG、PNG 或 WebP 格式图片');
  }
  if (file.size === 0) {
    throw new Error('单题照片不能为空，请重新选择');
  }
  if (file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
    throw new Error('图片文件超过 30 MB 上限，请先裁剪后再上传');
  }

  const fallbackOriginal = async (): Promise<{ mime: SingleQuestionPhotoMime; data: string }> => {
    if (file.size > maxBytes) {
      throw new Error(`单题图片超过 ${Math.round(maxBytes / (1024 * 1024))} MB 限制，请适当裁剪后重试`);
    }
    return { mime: allowed, data: await fileToBase64(file) };
  };

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return fallbackOriginal();
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) {
      return fallbackOriginal();
    }

    const needCompress = file.size > compressOverBytes || Math.max(w, h) > maxEdge;
    if (!needCompress && file.size <= maxBytes) {
      return { mime: allowed, data: await fileToBase64(file) };
    }

    const encodeAt = (edge: number, q: number): string | null => {
      const target = computeSafePhotoTargetSize(w, h, edge);
      return encodeImageWithCanvas(img, target.width, target.height, q);
    };

    const firstPass = encodeAt(maxEdge, quality);
    if (firstPass && estimateBase64Bytes(firstPass) <= maxBytes) {
      return { mime: 'image/jpeg', data: firstPass };
    }

    const secondPass = encodeAt(Math.min(maxEdge, 1920), Math.min(quality, 0.8));
    if (secondPass && estimateBase64Bytes(secondPass) <= maxBytes) {
      return { mime: 'image/jpeg', data: secondPass };
    }

    if (firstPass || secondPass) {
      throw new Error(`单题图片压缩后仍超过 ${Math.round(maxBytes / (1024 * 1024))} MB，请适当裁剪后重试`);
    }
    return fallbackOriginal();
  } catch (err) {
    if (err instanceof Error && err.message.includes('压缩后仍超过')) {
      throw err;
    }
    return fallbackOriginal();
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 判断文件是否为可进行前端扫描去阴影/透视裁边的位图照片（自动跳过 PDF、HEIC 与 .docx） */
export function isScannableRasterImage(file: Pick<File, 'name' | 'type'>): boolean {
  if (isDocxFile(file)) return false;
  const mime = resolveAllowedMime(file);
  return mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp';
}

const SCAN_SOURCE_MAX_BYTES = 14 * 1024 * 1024;
const SCAN_SOURCE_COMPRESS_THRESHOLD = 4 * 1024 * 1024;
const SCAN_SOURCE_MAX_EDGE = 2800;

/** 读取用于扫描接口的 base64 图片；仅对 > 4 MB 超大原图走 Canvas 压缩至安全尺寸，普通照片直传免重复解码 */
export async function prepareImageForScan(file: File): Promise<string> {
  if (!isScannableRasterImage(file)) {
    throw new Error('仅支持对 JPG / PNG / WebP 照片进行扫描增强');
  }
  if (file.size <= SCAN_SOURCE_COMPRESS_THRESHOLD) {
    return fileToBase64(file);
  }
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    if (file.size <= SCAN_SOURCE_MAX_BYTES) return fileToBase64(file);
    throw new Error('图片体积超过 14 MB，请适当压缩后重试');
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = setTimeout(() => reject(new Error('decode timeout')), 5000);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('decode failed'));
      };
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) {
      if (file.size <= SCAN_SOURCE_MAX_BYTES) return fileToBase64(file);
      throw new Error('无法解码该图片进行压缩');
    }
    if (file.size <= SCAN_SOURCE_MAX_BYTES && Math.max(w, h) <= SCAN_SOURCE_MAX_EDGE) {
      return fileToBase64(file);
    }
    const target = computeSafePhotoTargetSize(w, h, SCAN_SOURCE_MAX_EDGE, IOS_SAFARI_CANVAS_MAX_PIXELS);
    const encoded = encodeImageWithCanvas(img, target.width, target.height, 0.9);
    if (encoded && estimateBase64Bytes(encoded) <= SCAN_SOURCE_MAX_BYTES) {
      return encoded;
    }
    if (file.size <= SCAN_SOURCE_MAX_BYTES) {
      return fileToBase64(file);
    }
    throw new Error('图片体积过大，请适当裁剪后重试');
  } catch (err) {
    if (file.size <= SCAN_SOURCE_MAX_BYTES) {
      return fileToBase64(file);
    }
    throw err instanceof Error ? err : new Error('无法读取扫描图片');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 将后端扫描返回的 JPEG base64 封装为标准 File 对象，无缝替换上传列表中的原图 */
export function base64JpegToFile(base64Data: string, originalName: string): File {
  const clean = base64Data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim();
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const stem = stripExtension(originalName || 'scan').replace(/_scan$/i, '');
  const nextName = sanitizeUploadFilename(`${stem}_scan.jpg`, 'image/jpeg');
  return new File([bytes], nextName, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  });
}
