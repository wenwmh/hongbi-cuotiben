import type {
  AssignmentCounts,
  AssignmentDetailView,
  AssignmentRosterRow,
  AssignmentRosterState,
  AssignmentStatus,
  AssignmentSummaryView,
  CreateAssignmentInput as SchemaCreateAssignmentInput,
  GradeAssignmentInput,
  GradeAssignmentResult,
  ReturnAssignmentInput,
  ReturnAssignmentResult,
  UpdateAssignmentInput,
} from '@hongbi/schema';
import { ApiError, notifyUnauthorized } from './api';
import { buildMultipartFormData, uploadMultipartJson } from './multipartUpload';
import type { MultipartUploadItem, MultipartUploadOptions } from './multipartUpload';
import { getSessionAbortSignal, getSessionEpoch, StaleSessionError } from './sessionChanges';

type CreateAssignmentInput = SchemaCreateAssignmentInput & { includePaperQuestions?: boolean };

export type CreateAssignmentUploadInput = Omit<CreateAssignmentInput, 'attachments'> & {
  attachments?: readonly MultipartUploadItem[];
};

export type {
  AssignmentCounts,
  AssignmentDetailView,
  AssignmentRosterRow,
  AssignmentRosterState,
  AssignmentStatus,
  AssignmentSummaryView,
  CreateAssignmentInput,
  GradeAssignmentInput,
  GradeAssignmentResult,
  ReturnAssignmentInput,
  ReturnAssignmentResult,
  UpdateAssignmentInput,
};

async function requestAssignmentsJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { headers, signal, ...rest } = init;
  const startedEpoch = getSessionEpoch();
  const sessionSignal = getSessionAbortSignal();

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
    if (getSessionEpoch() !== startedEpoch) {
      throw new StaleSessionError();
    }
    if (signal?.aborted) {
      throw err instanceof Error ? err : new ApiError(0, '请求已取消');
    }
    throw new ApiError(0, '无法连接到服务器，请确认后端服务已启动');
  } finally {
    cleanupCombined?.();
  }

  if (getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (response.status === 204) {
    return undefined as T;
  }

  let payload: unknown = null;
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null) || `请求失败（HTTP ${response.status}）`;
    if (response.status === 401) {
      notifyUnauthorized();
    }
    throw new ApiError(response.status, message, false, payload);
  }

  return payload as T;
}

export const assignmentsApi = {
  listAssignments: (classId?: string, batchId?: string) => {
    const params = new URLSearchParams();
    if (classId) params.set('classId', classId);
    if (batchId) params.set('batchId', batchId);
    return requestAssignmentsJson<AssignmentSummaryView[]>(params.size ? `/assignments?${params}` : '/assignments');
  },

  getAssignment: (id: string) =>
    requestAssignmentsJson<AssignmentDetailView>(`/assignments/${encodeURIComponent(id)}`),

  createAssignment: (body: CreateAssignmentUploadInput, options?: MultipartUploadOptions) => {
    const { attachments = [], ...metadata } = body;
    const form = buildMultipartFormData(metadata, { attachments });
    return uploadMultipartJson<AssignmentDetailView>('/assignments', form, options);
  },

  updateAssignment: (id: string, body: UpdateAssignmentInput) =>
    requestAssignmentsJson<AssignmentDetailView>(`/assignments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteAssignment: (id: string) =>
    requestAssignmentsJson<void>(`/assignments/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  gradeAssignment: (id: string, body?: GradeAssignmentInput) => {
    const hasBody = Boolean(body && body.studentIds !== undefined);
    return requestAssignmentsJson<GradeAssignmentResult>(`/assignments/${encodeURIComponent(id)}/grade`, {
      method: 'POST',
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
  },

  returnAssignment: (id: string, body?: ReturnAssignmentInput) => {
    const hasBody = Boolean(body && (body.studentIds !== undefined || body.teacherNote !== undefined));
    return requestAssignmentsJson<ReturnAssignmentResult>(`/assignments/${encodeURIComponent(id)}/return`, {
      method: 'POST',
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
  },

  removeClassStudent: (classId: string, studentId: string) =>
    requestAssignmentsJson<void>(
      `/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(studentId)}`,
      { method: 'DELETE' },
    ),

  assignmentAttachmentUrl: (assignmentId: string, index: number) =>
    `/api/assignments/${encodeURIComponent(assignmentId)}/attachments/${index}`,
};

export const listAssignments = (classId?: string) => assignmentsApi.listAssignments(classId);
export const getAssignment = (id: string) => assignmentsApi.getAssignment(id);
export const createAssignment = (body: CreateAssignmentUploadInput, options?: MultipartUploadOptions) =>
  assignmentsApi.createAssignment(body, options);
export const updateAssignment = (id: string, body: UpdateAssignmentInput) =>
  assignmentsApi.updateAssignment(id, body);
export const deleteAssignment = (id: string) => assignmentsApi.deleteAssignment(id);
export const gradeAssignment = (id: string, body?: GradeAssignmentInput) =>
  assignmentsApi.gradeAssignment(id, body);
export const returnAssignment = (id: string, body?: ReturnAssignmentInput) =>
  assignmentsApi.returnAssignment(id, body);
export const removeClassStudent = (classId: string, studentId: string) =>
  assignmentsApi.removeClassStudent(classId, studentId);
export const assignmentAttachmentUrl = (assignmentId: string, index: number) =>
  assignmentsApi.assignmentAttachmentUrl(assignmentId, index);
