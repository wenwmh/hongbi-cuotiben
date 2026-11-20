export const ALLOWED_MIMES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
] as const;

export type AllowedMime = (typeof ALLOWED_MIMES)[number];

export const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_SUBMISSION_BYTES = 32 * 1024 * 1024;
export const MAX_SUBMISSION_FILES = 40;

const EXT_TO_MIME: Record<string, AllowedMime> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heic',
};

export function resolveAllowedMime(file: Pick<File, 'name' | 'type'>): AllowedMime | null {
  const raw = (file.type || '').trim().toLowerCase();
  if (raw) {
    if ((ALLOWED_MIMES as readonly string[]).includes(raw)) return raw as AllowedMime;
    if (raw === 'image/heif') return 'image/heic';
    if (raw !== 'application/octet-stream') return null;
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_TO_MIME[ext] ?? null;
}

export function validateUploadFile(
  file: File,
): { ok: true; mime: AllowedMime } | { ok: false; error: string } {
  const mime = resolveAllowedMime(file);
  if (!mime) {
    return {
      ok: false,
      error: `不支持的文件格式「${file.name}」，仅支持 PDF、JPG、PNG、WebP、HEIC`,
    };
  }
  if (file.size === 0) {
    return { ok: false, error: `文件「${file.name}」为空` };
  }
  if (file.size > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `文件「${file.name}」超过 20 MB 单文件限制` };
  }
  return { ok: true, mime };
}

export function validateFileGroup(
  files: File[],
): { ok: true; items: Array<{ file: File; mime: AllowedMime }> } | { ok: false; error: string } {
  if (!files.length) return { ok: false, error: '请至少选择一个文件' };
  if (files.length > MAX_SUBMISSION_FILES) {
    return { ok: false, error: `单次上传最多包含 ${MAX_SUBMISSION_FILES} 个文件` };
  }
  const items: Array<{ file: File; mime: AllowedMime }> = [];
  let totalBytes = 0;
  for (const f of files) {
    const check = validateUploadFile(f);
    if (!check.ok) return check;
    totalBytes += f.size;
    items.push({ file: f, mime: check.mime });
  }
  if (totalBytes > MAX_SUBMISSION_BYTES) {
    return { ok: false, error: '所选文件总大小超过 32 MB 限制，请压缩或拆分后上传' };
  }
  return { ok: true, items };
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

export async function prepareUploadPayloads(
  files: File[],
): Promise<Array<{ mime: AllowedMime; name: string; data: string }>> {
  const checked = validateFileGroup(files);
  if (!checked.ok) throw new Error(checked.error);
  const out: Array<{ mime: AllowedMime; name: string; data: string }> = [];
  for (const { file, mime } of checked.items) {
    out.push({ mime, name: file.name, data: await fileToBase64(file) });
  }
  return out;
}
