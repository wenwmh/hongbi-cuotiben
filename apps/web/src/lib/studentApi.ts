import type {
  AnswerRegion,
  AssignmentSubmissionState,
  FigureKind,
  OptionLayout,
  PartResult,
  QuestionPart,
  RegisterStudentInput,
  StructuredOption,
  StudentAssignmentDetailView,
  StudentAssignmentListItem,
  StudentClassView,
  StudentCorrectionInput,
  StudentMistakePatch,
  StudentMistakeView,
  StudentSubmitAssignmentInput,
  User,
} from '@hongbi/schema';

export type EnrichedStudentMistakeView = StudentMistakeView & {
  attemptCount?: number;
  answerSliceUrl?: string | null;
  parts?: QuestionPart[];
  structuredOptions?: StructuredOption[];
  optionLayout?: OptionLayout;
  figureKind?: FigureKind;
  optionsJson?: string[];
};

export type EnrichedStudentAssignmentFeedbackResult =
  NonNullable<StudentAssignmentDetailView['feedback']>['results'][number] & {
    answerSliceUrl?: string | null;
    answerRegions?: AnswerRegion[];
    answerSliceKey?: string | null;
    parts?: QuestionPart[];
    partResults?: PartResult[];
    structuredOptions?: StructuredOption[];
    optionLayout?: OptionLayout;
    figureKind?: FigureKind;
    selectedOption?: string | null;
  };
import { ApiError, clearUndoTokens, downloadEndpoint } from './api';
import {
  announceSessionChange,
  bumpSessionEpoch,
  getSessionAbortSignal,
  getSessionEpoch,
  StaleSessionError,
} from './sessionChanges';

export type StudentPdfMode = 'compact' | 'detailed';

export type RegisterStudentPayload = RegisterStudentInput;

export interface RegisterStudentResponse {
  user: User;
  joinedClass: {
    id: string;
    name: string;
    code: string;
  } | null;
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

export interface ListMyMistakesParams {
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
  } = {},
): Promise<T> {
  const {
    isAuthAttempt = false,
    ignoreSessionEpoch = false,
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
  } finally {
    cleanupCombined?.();
  }

  if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (response.status === 204) return undefined as T;

  let payload: unknown = null;
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null) || `请求失败（HTTP ${response.status}）`;
    throw new ApiError(response.status, message, isAuthAttempt);
  }

  return payload as T;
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

function submitJsonWithProgress<T>(
  path: string,
  body: string,
  options: SubmitAssignmentRequestOptions,
): Promise<T> {
  const startedEpoch = getSessionEpoch();
  const sessionSignal = getSessionAbortSignal();

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
      sessionSignal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      xhr.abort();
      if (getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '上传已取消'));
      }
    };

    if (options.signal?.aborted || sessionSignal?.aborted) {
      onAbort();
      return;
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    sessionSignal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('POST', '/api' + path, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/json');

    xhr.upload.onprogress = (ev) => {
      if (settled) return;
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(100, Math.max(0, Math.round((ev.loaded / ev.total) * 100)));
        options.onUploadProgress?.(pct);
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (getSessionEpoch() !== startedEpoch) {
        reject(new StaleSessionError());
        return;
      }
      let payload: unknown = null;
      const ct = xhr.getResponseHeader('content-type') || '';
      if (ct.includes('application/json') && xhr.responseText) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          payload = null;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        options.onUploadProgress?.(100);
        resolve(payload as T);
        return;
      }
      const message =
        (payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof payload.error === 'string'
          ? payload.error
          : null) || `请求失败（HTTP ${xhr.status}）`;
      reject(new ApiError(xhr.status, message));
    };

    xhr.onerror = () => {
      if (getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '无法连接到服务器，请检查网络连接'));
      }
    };

    xhr.onabort = () => {
      if (getSessionEpoch() !== startedEpoch) {
        fail(new StaleSessionError());
      } else {
        fail(new ApiError(0, '上传已取消'));
      }
    };

    xhr.send(body);
  });
}

export function submitMyAssignment(
  id: string,
  body: StudentSubmitAssignmentInput,
  options?: SubmitAssignmentRequestOptions,
): Promise<StudentSubmitAssignmentResponse> {
  const path = `/student/assignments/${encodeURIComponent(id)}/submit`;
  const serialized = JSON.stringify(body);
  if (options?.onUploadProgress && typeof XMLHttpRequest !== 'undefined') {
    return submitJsonWithProgress<StudentSubmitAssignmentResponse>(path, serialized, options);
  }
  return studentRequestJson<StudentSubmitAssignmentResponse>(path, {
    method: 'POST',
    body: serialized,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

export function listMyMistakes(params: ListMyMistakesParams = {}): Promise<StudentMistakeView[]> {
  const sp = new URLSearchParams();
  if (params.favorite !== undefined) sp.set('favorite', String(params.favorite));
  if (params.corrected !== undefined) sp.set('corrected', String(params.corrected));
  if (params.mistakeId?.trim()) sp.set('mistakeId', params.mistakeId.trim());
  if (params.questionResultId?.trim()) sp.set('questionResultId', params.questionResultId.trim());
  if (params.q?.trim()) sp.set('q', params.q.trim());
  const qs = sp.toString();
  return studentRequestJson<StudentMistakeView[]>(`/student/mistakes${qs ? `?${qs}` : ''}`);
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

export function addMyMistakeCorrection(
  id: string,
  body: StudentCorrectionInput,
): Promise<StudentMistakeView> {
  return studentRequestJson<StudentMistakeView>(
    `/student/mistakes/${encodeURIComponent(id)}/corrections`,
    {
      method: 'POST',
      body: JSON.stringify(body),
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

export const studentApi = {
  registerStudent,
  listMyClasses,
  joinClass,
  leaveClass,
  listMyAssignments,
  getMyAssignment,
  submitMyAssignment,
  listMyMistakes,
  getMyMistake,
  patchMyMistake,
  addMyMistakeCorrection,
  assignmentAttachmentUrl,
  myAssignmentFileUrl,
  myAssignmentPageUrl,
  myAssignmentPdfUrl,
  myCorrectionImageUrl,
  myMistakeFigureUrl,
  downloadMyAssignmentPdf,
};
