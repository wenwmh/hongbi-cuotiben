import type { Submission } from '@hongbi/schema';
import type { CreateSubmissionUploadInput } from '@/lib/api';
import { getClassAnswerImportPath, matchRosterStudent } from '@/lib/classAnswerImport';
import type { PreparedMultipartFile } from '@/lib/multipartUpload';

type Student = { id: string; username: string };
const unbound = { id: '', username: '不绑定学生' };
export const MAX_ANSWER_UPLOAD_CONCURRENCY = 3;

interface PendingAnswer {
  status: 'pending_ack';
  student: Student;
  request: Readonly<Required<CreateSubmissionUploadInput>>;
}

interface ConfirmedAnswer {
  status: 'confirmed';
  student: Student;
  submissionId: string;
  needsRun: boolean;
}

export interface AnswerRow {
  key: number;
  files: File[];
  sourceName: string;
  requireConfirmation?: boolean;
  name: string;
  originalName: string;
  extension: string;
  blockedReason?: string;
  state: { status: 'unsent'; studentId?: string } | PendingAnswer | ConfirmedAnswer;
}

function fileNameParts(file: File): { name: string; extension: string } {
  const dot = file.name.lastIndexOf('.');
  const split = dot > 0 ? dot : file.name.length;
  return { name: file.name.slice(0, split), extension: file.name.slice(split) };
}

function parentDirectoryName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

export function createAnswerRow(
  input: File | File[],
  key: number,
  options?: { sourceName?: string; requireConfirmation?: boolean; blockedReason?: string },
): AnswerRow {
  const files = Array.isArray(input) ? input : [input];
  const first = files[0];
  if (!first) throw new Error('答卷至少需要 1 个文件');
  const parts = fileNameParts(first);
  const explicitSourceName = options?.sourceName?.trim();
  const sourceName =
    explicitSourceName ||
    (files.length > 1 ? parentDirectoryName(getClassAnswerImportPath(first)) : '') ||
    parts.name;
  return {
    key,
    files,
    sourceName,
    requireConfirmation: options?.requireConfirmation,
    name: explicitSourceName || parts.name,
    originalName: parts.name,
    extension: parts.extension,
    blockedReason: options?.blockedReason,
    state: { status: 'unsent' },
  };
}

// undefined 表示还需教师选择，空 ID 表示明确选择了不绑定。
export function answerStudent(row: AnswerRow, students: Student[], classId: string): Student | undefined {
  const { state } = row;
  if (state.status !== 'unsent') return state.student;
  if (!classId || state.studentId === '') return unbound;
  if (state.studentId) return students.find((student) => student.id === state.studentId);
  if (row.requireConfirmation) return undefined;
  const match = matchRosterStudent(row.sourceName, students);
  return match.kind === 'unique' ? match.student : undefined;
}

export function pendingAnswer(
  row: AnswerRow, student: Student, files: PreparedMultipartFile[], requestId: string,
): PendingAnswer {
  return {
    status: 'pending_ack',
    student: { id: student.id, username: student.username },
    request: { requestId, label: row.name.trim(), studentId: student.id || null, files },
  };
}

export function confirmAnswer(pending: PendingAnswer, submission: Submission, students: Student[]): ConfirmedAnswer {
  const { studentId = pending.request.studentId } = submission;
  let student = pending.student;
  if (studentId !== pending.request.studentId) {
    student = studentId
      ? students.find((item) => item.id === studentId) ?? { id: studentId, username: studentId }
      : unbound;
  }
  return { status: 'confirmed', student, submissionId: submission.id, needsRun: submission.status === 'failed' };
}

export class UploadQueueController {
  private paused = false;
  private readonly resumeWaiters = new Set<() => void>();

  get isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const wake of this.resumeWaiters) wake();
    this.resumeWaiters.clear();
  }

  async waitUntilRunnable(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new DOMException('队列已停止', 'AbortError');
    if (!this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        this.resumeWaiters.delete(wake);
        resolve();
      };
      const onAbort = () => {
        this.resumeWaiters.delete(wake);
        reject(new DOMException('队列已停止', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.resumeWaiters.add(wake);
    });
  }
}

export interface QueueRetry429Options {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

export interface ClassAnswerQueueOptions<T> {
  concurrency?: number;
  signal?: AbortSignal;
  controller?: UploadQueueController;
  retry429?: QueueRetry429Options;
  onStart?: (item: T, index: number) => void;
  onSuccess?: (item: T, index: number) => void;
  onFailure?: (item: T, index: number, error: unknown) => void;
  onRetry?: (
    item: T,
    index: number,
    retry: number,
    delayMs: number,
    error: unknown,
  ) => void;
}

export interface ClassAnswerQueueResult<T> {
  succeeded: T[];
  failed: Array<{ item: T; error: unknown }>;
  cancelled: T[];
}

function httpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function retryDelayMs(error: unknown, retryIndex: number, options: QueueRetry429Options = {}): number {
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(0, options.maxDelayMs ?? 5_000);
  const hint = error && typeof error === 'object' && 'retryAfterMs' in error ? error.retryAfterMs : undefined;
  const retryAfterMs = typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? hint : 0;
  return Math.min(maxDelayMs, Math.max(baseDelayMs * 2 ** retryIndex, retryAfterMs));
}

function abortableSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!delayMs) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('队列已停止', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('队列已停止', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retryRequestOn429<T>(
  request: () => Promise<T>,
  options: QueueRetry429Options & {
    signal?: AbortSignal;
    onRetry?: (retry: number, delayMs: number) => void;
  } = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const sleep = options.sleep ?? abortableSleep;
  for (let retry = 0; ; retry++) {
    try {
      return await request();
    } catch (error) {
      if (httpStatus(error) !== 429 || retry >= maxRetries) throw error;
      const delayMs = retryDelayMs(error, retry, options);
      options.onRetry?.(retry + 1, delayMs);
      await sleep(delayMs, options.signal);
    }
  }
}

/**
 * 受控并发上传队列：
 * - 任意时刻最多执行 1–3 份；
 * - controller.pause() 只阻止新任务，不取消已发送请求；
 * - 单行失败不阻塞其余行，失败项交由调用方按原 requestId/原载荷逐组重放；
 * - HTTP 429 按指数退避自动重试，其余错误立即记为该行失败。
 */
export async function runClassAnswerUploadQueue<T>(
  items: readonly T[],
  worker: (item: T, index: number, signal?: AbortSignal) => Promise<void>,
  options: ClassAnswerQueueOptions<T> = {},
): Promise<ClassAnswerQueueResult<T>> {
  const concurrency = Math.min(
    MAX_ANSWER_UPLOAD_CONCURRENCY,
    Math.max(1, Math.floor(options.concurrency ?? MAX_ANSWER_UPLOAD_CONCURRENCY)),
  );
  const controller = options.controller ?? new UploadQueueController();
  const signal = options.signal;
  const maxRetries = Math.max(0, options.retry429?.maxRetries ?? 3);
  const sleep = options.retry429?.sleep ?? abortableSleep;
  const statuses: Array<'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'> =
    items.map(() => 'pending');
  const result: ClassAnswerQueueResult<T> = { succeeded: [], failed: [], cancelled: [] };
  let nextIndex = 0;

  const runOne = async (index: number) => {
    const item = items[index];
    statuses[index] = 'running';
    options.onStart?.(item, index);
    let retry = 0;
    for (;;) {
      try {
        await controller.waitUntilRunnable(signal);
        await worker(item, index, signal);
        statuses[index] = 'succeeded';
        result.succeeded.push(item);
        options.onSuccess?.(item, index);
        return;
      } catch (error) {
        if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
          statuses[index] = 'cancelled';
          result.cancelled.push(item);
          return;
        }
        if (httpStatus(error) === 429 && retry < maxRetries) {
          retry += 1;
          const delayMs = retryDelayMs(error, retry - 1, options.retry429);
          options.onRetry?.(item, index, retry, delayMs, error);
          try {
            await controller.waitUntilRunnable(signal);
            await sleep(delayMs, signal);
          } catch {
            statuses[index] = 'cancelled';
            result.cancelled.push(item);
            return;
          }
          continue;
        }
        statuses[index] = 'failed';
        result.failed.push({ item, error });
        options.onFailure?.(item, index, error);
        return;
      }
    }
  };

  const workerLoop = async () => {
    for (;;) {
      if (signal?.aborted) return;
      if (nextIndex >= items.length) return;
      try {
        await controller.waitUntilRunnable(signal);
      } catch {
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await runOne(index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => workerLoop()));
  for (let index = 0; index < statuses.length; index++) {
    if (statuses[index] === 'pending' || statuses[index] === 'running') {
      statuses[index] = 'cancelled';
      result.cancelled.push(items[index]);
    }
  }
  return result;
}
