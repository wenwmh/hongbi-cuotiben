import type {
  AnswerRegion,
  AssignmentSubmissionState,
  MistakeHistoryQuery,
  RegisterStudentInput,
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentClassView,
  StudentCorrectionInput,
  StudentMistakePatch,
  StudentMistakeView,
  StudentSubmitAssignmentInput,
  User,
} from '@hongbi/schema';

export type EnrichedStudentMistakeView = StudentMistakeView;

export type EnrichedStudentAssignmentFeedbackResult =
  NonNullable<StudentAssignmentDetailView['feedback']>['results'][number] & {
    answerRegions?: AnswerRegion[];
    answerSliceKey?: string | null;
  };
import {
  ApiError, clearUndoTokens, downloadEndpoint, isWeChatBrowser, notifyUnauthorized,
  parseContentDispositionFilename, triggerBlobDownload, WECHAT_DOWNLOAD_GUIDE,
} from './api';
import { buildMultipartFormData, uploadMultipartJson } from './multipartUpload';
import type { MultipartUploadItem } from './multipartUpload';
import {
  announceSessionChange,
  bumpSessionEpoch,
  getSessionAbortSignal,
  getSessionEpoch,
  StaleSessionError,
} from './sessionChanges';

export type StudentPdfMode = 'compact' | 'detailed';

export type RegisterStudentPayload = RegisterStudentInput;

export interface ActivateStudentPayload {
  username: string;
  activationCode: string;
  password: string;
}

export interface ActivateStudentResponse {
  user: User;
}

export interface StudentMistakeHintRequest {
  step?: number;
  studentDraft?: string;
  draftImageBase64?: string;
  draftImageMime?: string;
}

export interface StudentMistakeHintResponse {
  hint: string;
  nextStepHint?: string | null;
  step: number;
  remainingQuota?: number | null;
}

export interface RegisterStudentResponse {
  user: User;
  joinedClass: JoinClassResponse['class'] | null;
}

export interface JoinClassResponse {
  joined: boolean;
  alreadyMember: boolean;
  class: {
    id: string;
    name: string;
    code: string;
  };
}

export interface StudentSubmitAssignmentResponse {
  id: string;
  assignmentId: string;
  revision: number;
  state: AssignmentSubmissionState;
  note: string;
  submittedAt: string;
  files: Array<{
    index: number;
    name: string;
    mime: string;
    bytes: number;
  }>;
}

export const mistakeSources = ['all', 'daily', 'homework', 'exit_ticket', 'exam'] as const;
export type MistakeSourceFilter = (typeof mistakeSources)[number];

export interface ListMyMistakesParams extends MistakeHistoryQuery {
  favorite?: boolean;
  corrected?: boolean;
  mistakeId?: string;
  questionResultId?: string;
  q?: string;
}

async function studentRequestJson<T>(
  path: string,
  init: RequestInit & {
    isAuthAttempt?: boolean;
    ignoreSessionEpoch?: boolean;
    downloadName?: string;
    preview?: boolean;
  } = {},
): Promise<T> {
  const {
    isAuthAttempt = false,
    ignoreSessionEpoch = false,
    downloadName, preview,
    headers,
    signal,
    ...rest
  } = init;

  const startedEpoch = getSessionEpoch();
  const sessionSignal = ignoreSessionEpoch ? undefined : getSessionAbortSignal();
  let effectiveSignal: AbortSignal | undefined = signal ?? sessionSignal;
  let cleanupCombined: (() => void) | undefined;

  if (signal && sessionSignal && signal !== sessionSignal) {
    const combined = new AbortController();
    const abortCombined = () => combined.abort();
    if (signal.aborted || sessionSignal.aborted) {
      combined.abort();
    } else {
      signal.addEventListener('abort', abortCombined, { once: true });
      sessionSignal.addEventListener('abort', abortCombined, { once: true });
      cleanupCombined = () => {
        signal.removeEventListener('abort', abortCombined);
        sessionSignal.removeEventListener('abort', abortCombined);
      };
    }
    effectiveSignal = combined.signal;
  }

  const mergedHeaders = new Headers(headers);
  if (rest.body !== undefined && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }

  try {
    let response: Response;
    try {
      response = await fetch('/api' + path, {
        credentials: 'include',
        headers: mergedHeaders,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        ...rest,
      });
    } catch (err) {
      if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
        throw new StaleSessionError();
      }
      if (signal?.aborted) {
        throw err instanceof Error ? err : new ApiError(0, '请求已取消', isAuthAttempt);
      }
      throw new ApiError(0, '无法连接到服务器，请检查网络连接', isAuthAttempt);
    }

    if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
      throw new StaleSessionError();
    }

    // downloadEndpoint 直接触发下载。学生归档要在读取完文件后再次校验会话。
    if (downloadName && response.ok) {
      effectiveSignal?.throwIfAborted();
      // Even against an older server that ignores part=start, avoid loading
      // a full history into browser memory. Allow one 90 MiB PDF plus metadata.
      const size = Number(response.headers.get('content-length'));
      if (size > 91 * 1024 * 1024) {
        await response.body?.cancel();
        throw new ApiError(413, path.endsWith('/mistakes/export') ? '二刷卷过大，请缩小范围' : '压缩包过大，请前往对应作业单独下载');
      }
      const blob = await response.blob().catch(() => {
        if (getSessionEpoch() !== startedEpoch) throw new StaleSessionError();
        effectiveSignal?.throwIfAborted();
        throw new ApiError(0, '下载中断，请检查网络连接');
      });
      if (getSessionEpoch() !== startedEpoch) throw new StaleSessionError();
      effectiveSignal?.throwIfAborted();
      if (!blob.size) throw new ApiError(0, '下载文件为空');
      if (size > 0 && size !== blob.size) throw new ApiError(0, '下载中断，请检查网络连接');
      if (preview) return blob as T;
      const filename = parseContentDispositionFilename(response.headers.get('content-disposition'), downloadName);
      triggerBlobDownload(blob, filename);
      const count = Number(response.headers.get('x-archive-count')) || undefined;
      const next = response.headers.get('x-archive-next') || undefined;
      return { filename, count, next } as T;
    }

    if (response.status === 204) return undefined as T;

    let payload: unknown = null;
    const ct = response.headers.get('content-type') || '';
    if (downloadName || ct.includes('application/json')) {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    }

    if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
      throw new StaleSessionError();
    }

    if (downloadName) effectiveSignal?.throwIfAborted();
    if (!response.ok) {
      const message =
        (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
          ? payload.error
          : null) || (downloadName ? '文件导出失败' : `请求失败（HTTP ${response.status}）`);
      if (response.status === 401 && !isAuthAttempt) {
        notifyUnauthorized();
      }
      throw new ApiError(response.status, message, isAuthAttempt, payload);
    }

    return payload as T;
  } finally {
    cleanupCombined?.();
  }
}

export async function registerStudent(body: RegisterStudentPayload): Promise<RegisterStudentResponse> {
  const trimmedCode = body.classCode?.trim() ?? '';
  const payload: RegisterStudentPayload = {
    username: body.username,
    password: body.password,
    ...(trimmedCode ? { classCode: trimmedCode } : {}),
  };
  const result = await studentRequestJson<RegisterStudentResponse>('/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
    isAuthAttempt: true,
    ignoreSessionEpoch: true,
  });
  clearUndoTokens();
  bumpSessionEpoch();
  announceSessionChange();
  return result;
}

export async function activateStudent(body: ActivateStudentPayload): Promise<ActivateStudentResponse> {
  const payload = {
    username: body.username.trim().toLowerCase(),
    activationCode: body.activationCode.trim(),
    password: body.password,
  };
  const raw = await studentRequestJson<{ user: User } | User>('/auth/activate-student', {
    method: 'POST',
    body: JSON.stringify(payload),
    isAuthAttempt: true,
    ignoreSessionEpoch: true,
  });
  clearUndoTokens();
  bumpSessionEpoch();
  announceSessionChange();
  const user =
    raw && typeof raw === 'object' && 'user' in raw && raw.user
      ? raw.user
      : (raw as User);
  return { user };
}

export function listMyClasses(): Promise<StudentClassView[]> {
  return studentRequestJson<StudentClassView[]>('/student/classes');
}

export function joinClass(classCode: string): Promise<JoinClassResponse> {
  return studentRequestJson<JoinClassResponse>('/student/classes/join', {
    method: 'POST',
    body: JSON.stringify({ classCode }),
  });
}

export function leaveClass(classId: string): Promise<{ ok: true }> {
  return studentRequestJson<{ ok: true }>(`/student/classes/${encodeURIComponent(classId)}`, {
    method: 'DELETE',
  });
}

export function listMyAssignments(): Promise<StudentAssignmentListItem[]> {
  return studentRequestJson<StudentAssignmentListItem[]>('/student/assignments');
}

export function getMyAssignment(id: string): Promise<StudentAssignmentDetailView> {
  return studentRequestJson<StudentAssignmentDetailView>(`/student/assignments/${encodeURIComponent(id)}`);
}

export interface SubmitAssignmentRequestOptions {
  onUploadProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

export type StudentSubmitUploadInput = Omit<StudentSubmitAssignmentInput, 'files'> & {
  files: readonly MultipartUploadItem[];
};

export function submitMyAssignment(
  id: string,
  body: StudentSubmitUploadInput,
  options?: SubmitAssignmentRequestOptions,
): Promise<StudentSubmitAssignmentResponse> {
  const path = `/student/assignments/${encodeURIComponent(id)}/submit`;
  const { files, ...metadata } = body;
  const form = buildMultipartFormData(metadata, { files });
  return uploadMultipartJson<StudentSubmitAssignmentResponse>(path, form, {
    onUploadProgress: options?.onUploadProgress,
    signal: options?.signal,
  });
}

export function listMyMistakes(params: ListMyMistakesParams = {}): Promise<StudentMistakeView[]> {
  const sp = new URLSearchParams();
  if (params.source && mistakeSources.includes(params.source)) sp.set('source', params.source);
  for (const field of ['window', 'from', 'to', 'topic', 'mastery'] as const) {
    if (params[field]) sp.set(field, params[field]);
  }
  if (params.includeUndated === true || params.includeUndated === 'true') sp.set('includeUndated', 'true');
  if (params.favorite !== undefined) sp.set('favorite', String(params.favorite));
  if (params.corrected !== undefined) sp.set('corrected', String(params.corrected));
  if (params.mistakeId?.trim()) sp.set('mistakeId', params.mistakeId.trim());
  if (params.questionResultId?.trim()) sp.set('questionResultId', params.questionResultId.trim());
  if (params.q?.trim()) sp.set('q', params.q.trim());
  const qs = sp.toString();
  return studentRequestJson<StudentMistakeView[]>(`/student/mistakes${qs ? `?${qs}` : ''}`);
}

export function downloadMistakeWorksheet(mistakeIds: string[], scope: MistakeHistoryQuery, includeAnswers: boolean, preview = false) {
  if (!preview && isWeChatBrowser()) throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  if (!mistakeIds.length || mistakeIds.length > 200) throw new ApiError(400, '请选择 1 至 200 道错题');
  const { includeUndated: raw, ...rest } = scope;
  const body = { ...rest, ...(raw === true || raw === 'true' ? { includeUndated: true } : {}), mistakeIds, format: 'html', includeAnswers, includeAnalysis: includeAnswers, includeStudentWrong: false };
  return studentRequestJson<Blob | { filename: string }>('/student/mistakes/export', { method: 'POST', preview, downloadName: '错题二刷卷.html', body: JSON.stringify(body) });
}

export function getMyMistake(id: string): Promise<StudentMistakeView> {
  return studentRequestJson<StudentMistakeView>(`/student/mistakes/${encodeURIComponent(id)}`);
}

export function patchMyMistake(id: string, body: StudentMistakePatch): Promise<StudentMistakeView> {
  return studentRequestJson<StudentMistakeView>(`/student/mistakes/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function addMyMistakeCorrection(id: string, body: StudentCorrectionInput): Promise<StudentMistakeView> {
  return studentRequestJson<StudentMistakeView>(`/student/mistakes/${encodeURIComponent(id)}/corrections`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function getMyMistakeHint(
  id: string,
  body: StudentMistakeHintRequest,
  options?: { signal?: AbortSignal },
): Promise<StudentMistakeHintResponse> {
  return studentRequestJson<StudentMistakeHintResponse>(
    `/student/mistakes/${encodeURIComponent(id)}/hint`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
}

export function assignmentAttachmentUrl(assignmentId: string, index: number): string {
  return `/api/assignments/${encodeURIComponent(assignmentId)}/attachments/${index}`;
}

export function myAssignmentFileUrl(assignmentId: string, index: number): string {
  return `/api/student/assignments/${encodeURIComponent(assignmentId)}/files/${index}`;
}

export function myAssignmentPageUrl(
  assignmentId: string,
  page: number,
  resolution: 'preview' | 'full' = 'preview',
): string {
  return `/api/student/assignments/${encodeURIComponent(assignmentId)}/pages/${page}?resolution=${resolution}`;
}

export function myAssignmentPdfUrl(assignmentId: string, mode: StudentPdfMode = 'compact'): string {
  return `/api/student/assignments/${encodeURIComponent(assignmentId)}/export.pdf?mode=${mode}`;
}

export function myCorrectionImageUrl(mistakeId: string, index: number): string {
  return `/api/student/mistakes/${encodeURIComponent(mistakeId)}/corrections/${index}/image`;
}

export function myMistakeFigureUrl(mistakeId: string, cacheBust?: string | null): string {
  return `/api/student/mistakes/${encodeURIComponent(mistakeId)}/figure${
    cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''
  }`;
}

export function downloadMyAssignmentPdf(
  assignmentId: string,
  title?: string,
  mode: StudentPdfMode = 'compact',
): Promise<void> {
  const suffix = mode === 'detailed' ? '讲评批注卷' : '红笔批注卷';
  return downloadEndpoint(
    `/student/assignments/${encodeURIComponent(assignmentId)}/export.pdf?mode=${mode}`,
    `${title || assignmentId}-${suffix}.pdf`,
  );
}

export async function downloadClassFeedbackArchive(
  classId: string,
  options?: { mode?: 'compact'; signal?: AbortSignal; part?: string },
): Promise<{ filename: string; count?: number; next?: string }> {
  if (isWeChatBrowser()) throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  const query = new URLSearchParams({ part: options?.part ?? 'start' });
  if (options?.mode === 'compact') query.set('mode', options.mode);
  return studentRequestJson(
    `/student/classes/${encodeURIComponent(classId)}/feedback-archive.zip?${query}`,
    { downloadName: '班级成绩单.zip', signal: options?.signal },
  );
}

export const studentApi = {
  downloadClassFeedbackArchive,
  registerStudent,
  activateStudent,
  listMyClasses,
  joinClass,
  leaveClass,
  listMyAssignments,
  getMyAssignment,
  submitMyAssignment,
  listMyMistakes,
  downloadMistakeWorksheet,
  getMyMistake,
  patchMyMistake,
  addMyMistakeCorrection,
  getMyMistakeHint,
  assignmentAttachmentUrl,
  myAssignmentFileUrl,
  myAssignmentPageUrl,
  myAssignmentPdfUrl,
  myCorrectionImageUrl,
  myMistakeFigureUrl,
  downloadMyAssignmentPdf,
};
