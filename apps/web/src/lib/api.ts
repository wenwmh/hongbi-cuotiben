import type {
  Batch,
  BatchDetail,
  BatchSummary,
  ClassRoom,
  CreateBatch,
  CreatePaper,
  CreateSubmission,
  LinkPaperResult,
  Mistake,
  MistakeIndexResult,
  Paper,
  PaperDetail,
  PaperQuestion,
  Provider,
  QuestionResult,
  ResultPatch,
  Submission,
  SubmissionDetail,
  Topic,
  User,
} from '@hongbi/schema';
import type { z } from 'zod';
import type { providerInput, providerPatch, questionFields, questionInput, mistakeFields } from '@hongbi/schema';

export type ProviderCreateInput = z.input<typeof providerInput>;
export type ProviderPatchInput = z.input<typeof providerPatch>;
export type QuestionCreateInput = z.input<typeof questionInput>;
export type QuestionPatchInput = Partial<z.input<typeof questionFields>>;
export type MistakePatchInput = Partial<z.input<typeof mistakeFields>>;

export interface BatchQuestionStat {
  questionNo: string;
  paperQuestionId: string | null;
  count: number;
  averageScore: number | null;
  errorRate: number;
}

export type MistakeIndexResponse = MistakeIndexResult;
export type LinkPaperResponse = LinkPaperResult;

export interface SimilarPracticeResponse {
  stemLatex: string;
  answerLatex: string;
  analysisLatex: string;
}

/** 严格校验登录后回跳地址：只允许站内相对路径，且对归一化后的最终路径复验 */
export function safeRedirectTarget(raw: string | null | undefined, fallback = '/batches'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || !raw.startsWith('/') || raw.startsWith('//')) {
    return fallback;
  }
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const parsed = new URL(raw, base);
    if (parsed.origin !== base) return fallback;
    const normalizedPath = parsed.pathname;
    if (
      !normalizedPath.startsWith('/') ||
      normalizedPath.startsWith('//') ||
      /^\/login(?:\/|$)/i.test(normalizedPath)
    ) {
      return fallback;
    }
    const finalTarget = normalizedPath + parsed.search + parsed.hash;
    if (finalTarget.startsWith('//')) return fallback;
    return finalTarget;
  } catch {
    return fallback;
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly isAuthAttempt = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

export async function requestJson<T>(
  path: string,
  init: RequestInit & { skipUnauthorizedRedirect?: boolean; isAuthAttempt?: boolean } = {},
): Promise<T> {
  const { skipUnauthorizedRedirect, isAuthAttempt = false, headers, ...rest } = init;
  const mergedHeaders = new Headers(headers);
  if (rest.body !== undefined && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch('/api/v2' + path, {
      credentials: 'include',
      headers: mergedHeaders,
      ...rest,
    });
  } catch {
    throw new ApiError(0, '无法连接到服务器，请确认后端服务已启动', isAuthAttempt);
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

  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null) || `请求失败（HTTP ${response.status}）`;
    if (response.status === 401 && !skipUnauthorizedRedirect && !isAuthAttempt) {
      unauthorizedHandler?.();
    }
    throw new ApiError(response.status, message, isAuthAttempt);
  }

  return payload as T;
}

export async function downloadEndpoint(path: string, fallbackName: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch('/api/v2' + path, { credentials: 'include' });
  } catch {
    throw new ApiError(0, '下载失败，请检查网络连接');
  }
  if (!response.ok) {
    let message = `导出失败（HTTP ${response.status}）`;
    try {
      const json = (await response.json()) as { error?: string };
      if (json?.error) message = json.error;
    } catch {
      // ignore
    }
    if (response.status === 401) unauthorizedHandler?.();
    throw new ApiError(response.status, message);
  }
  const blob = await response.blob();
  const cd = response.headers.get('content-disposition') ?? '';
  const match = cd.match(/filename="?([^"]+)"?/i);
  const filename = match?.[1] || fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1500);
}

export const api = {
  health: () => requestJson<{ ok: boolean }>('/health', { skipUnauthorizedRedirect: true }),

  // Auth & Profile
  me: () => requestJson<User>('/me', { skipUnauthorizedRedirect: true }),
  login: (body: { username: string; password: string }) =>
    requestJson<User>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
      skipUnauthorizedRedirect: true,
      isAuthAttempt: true,
    }),
  logout: () => requestJson<void>('/auth/logout', { method: 'POST', skipUnauthorizedRedirect: true }),
  updatePrefs: (body: { locale?: string; providerId?: string | null }) =>
    requestJson<User>('/me/prefs', { method: 'PATCH', body: JSON.stringify(body) }),

  // Admin Users
  listUsers: () => requestJson<User[]>('/admin/users'),
  createUser: (body: { username: string; password: string; role: User['role'] }) =>
    requestJson<User>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  updateUser: (id: string, body: { role?: User['role']; disabled?: boolean; password?: string }) =>
    requestJson<User>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // Providers
  listProviders: () => requestJson<Provider[]>('/providers'),
  createProvider: (body: ProviderCreateInput) =>
    requestJson<Provider>('/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateProvider: (id: string, body: ProviderPatchInput) =>
    requestJson<Provider>(`/providers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteProvider: (id: string) =>
    requestJson<void>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testProvider: (id: string) =>
    requestJson<{ ok: boolean }>(`/providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  // Classes
  listClasses: () => requestJson<ClassRoom[]>('/classes'),
  createClass: (body: { name: string }) =>
    requestJson<ClassRoom>('/classes', { method: 'POST', body: JSON.stringify(body) }),
  listClassStudents: (classId: string) =>
    requestJson<User[]>(`/classes/${encodeURIComponent(classId)}/students`),
  addClassStudents: (
    classId: string,
    body: { students: Array<{ username: string; password?: string }> },
  ) =>
    requestJson<User[]>(`/classes/${encodeURIComponent(classId)}/students`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Papers (独立试卷 LaTeX 结构化提取 & 题库)
  listPapers: () => requestJson<Paper[]>('/papers'),
  createPaper: (body: CreatePaper) =>
    requestJson<Paper>('/papers', { method: 'POST', body: JSON.stringify(body) }),
  getPaper: (id: string) => requestJson<PaperDetail>(`/papers/${encodeURIComponent(id)}`),
  runPaper: (id: string) =>
    requestJson<Paper>(`/papers/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  updatePaper: (id: string, body: { title?: string; subject?: string }) =>
    requestJson<Paper>(`/papers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePaper: (id: string) =>
    requestJson<void>(`/papers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  addPaperQuestion: (paperId: string, body: QuestionCreateInput) =>
    requestJson<PaperQuestion>(`/papers/${encodeURIComponent(paperId)}/questions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePaperQuestion: (qid: string, body: QuestionPatchInput) =>
    requestJson<PaperQuestion>(`/paper-questions/${encodeURIComponent(qid)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePaperQuestion: (qid: string) =>
    requestJson<void>(`/paper-questions/${encodeURIComponent(qid)}`, { method: 'DELETE' }),
  indexPaper: (id: string, all = false) =>
    requestJson<{ queued: boolean }>(`/papers/${encodeURIComponent(id)}/index`, {
      method: 'POST',
      body: JSON.stringify({ all }),
    }),
  paperPageUrl: (paperId: string, pageNum: number, resolution: 'preview' | 'full' = 'full') =>
    `/api/v2/papers/${encodeURIComponent(paperId)}/pages/${pageNum}?resolution=${resolution}`,
  downloadPaperExport: (paperId: string, format: 'tex' | 'md' | 'json', title?: string) =>
    downloadEndpoint(
      `/papers/${encodeURIComponent(paperId)}/export?format=${format}`,
      `${title || paperId}.${format}`,
    ),
  searchQuestions: (body: { q: string; mode: 'keyword' | 'hybrid'; paperId?: string; limit?: number }) =>
    requestJson<PaperQuestion[]>('/questions/search', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Batches, Submissions & QuestionResults
  listBatches: () => requestJson<BatchSummary[]>('/batches'),
  createBatch: (body: CreateBatch) =>
    requestJson<Batch>('/batches', { method: 'POST', body: JSON.stringify(body) }),
  getBatch: (id: string) => requestJson<BatchDetail>(`/batches/${encodeURIComponent(id)}`),
  deleteBatch: (id: string) =>
    requestJson<void>(`/batches/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  publishBatch: (id: string, body: { published?: boolean; showAnswers?: boolean }) =>
    requestJson<Batch>(`/batches/${encodeURIComponent(id)}/publish`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  linkBatchPaper: (batchId: string, paperId: string) =>
    requestJson<LinkPaperResponse>(`/batches/${encodeURIComponent(batchId)}/link-paper`, {
      method: 'POST',
      body: JSON.stringify({ paperId }),
    }),
  createSubmission: (batchId: string, body: CreateSubmission) =>
    requestJson<Submission>(`/batches/${encodeURIComponent(batchId)}/submissions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runBatchFailed: (batchId: string) =>
    requestJson<{ queued: number }>(`/batches/${encodeURIComponent(batchId)}/run`, { method: 'POST' }),
  getBatchStats: (batchId: string) =>
    requestJson<BatchQuestionStat[]>(`/batches/${encodeURIComponent(batchId)}/stats`),
  downloadBatchExport: (batchId: string, format: 'csv' | 'zip', title?: string) =>
    downloadEndpoint(
      `/batches/${encodeURIComponent(batchId)}/export/${format}`,
      `${title || batchId}-成绩.${format}`,
    ),

  getSubmission: (id: string) => requestJson<SubmissionDetail>(`/submissions/${encodeURIComponent(id)}`),
  runSubmission: (id: string) =>
    requestJson<Submission>(`/submissions/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  deleteSubmission: (id: string) =>
    requestJson<void>(`/submissions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  submissionPageUrl: (submissionId: string, pageNum: number, resolution: 'preview' | 'full' = 'full') =>
    `/api/v2/submissions/${encodeURIComponent(submissionId)}/pages/${pageNum}?resolution=${resolution}`,
  downloadSubmissionPdf: (submissionId: string, label?: string) =>
    downloadEndpoint(
      `/submissions/${encodeURIComponent(submissionId)}/export.pdf`,
      `${label || submissionId}-批改原卷.pdf`,
    ),

  patchResult: (resultId: string, body: ResultPatch) =>
    requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  regradeResult: (resultId: string) =>
    requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}/regrade`, { method: 'POST' }),

  // Mistakes & Topics
  listTopics: () => requestJson<Topic[]>('/topics'),
  createTopic: (title: string) =>
    requestJson<Topic>('/topics', { method: 'POST', body: JSON.stringify({ title }) }),
  updateTopic: (id: string, title: string) =>
    requestJson<Topic>(`/topics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  deleteTopic: (id: string) =>
    requestJson<void>(`/topics/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listMistakes: (params: { topicId?: string; favorite?: boolean; q?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.topicId) sp.set('topicId', params.topicId);
    if (params.favorite !== undefined) sp.set('favorite', String(params.favorite));
    if (params.q) sp.set('q', params.q);
    const qs = sp.toString();
    return requestJson<Mistake[]>(`/mistakes${qs ? `?${qs}` : ''}`);
  },
  searchMistakes: (body: {
    q: string;
    mode: 'keyword' | 'hybrid';
    topicId?: string;
    favorite?: boolean;
    limit?: number;
  }) =>
    requestJson<Mistake[]>('/mistakes/search', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createMistake: (body: MistakePatchInput & { title: string; stemLatex: string }) =>
    requestJson<Mistake>('/mistakes', { method: 'POST', body: JSON.stringify(body) }),
  updateMistake: (id: string, body: MistakePatchInput) =>
    requestJson<Mistake>(`/mistakes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteMistake: (id: string) =>
    requestJson<void>(`/mistakes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  indexMistake: (id: string) =>
    requestJson<MistakeIndexResponse>(`/mistakes/${encodeURIComponent(id)}/index`, { method: 'POST' }),
  addMistakeCorrection: (id: string, body: { answer: string; note?: string }) =>
    requestJson<Mistake['corrections'][number]>(`/mistakes/${encodeURIComponent(id)}/corrections`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getMistakeHint: (id: string) =>
    requestJson<{ hint: string }>(`/mistakes/${encodeURIComponent(id)}/hint`, { method: 'POST' }),
  generateSimilarPractice: (id: string) =>
    requestJson<SimilarPracticeResponse>(`/mistakes/${encodeURIComponent(id)}/similar`, { method: 'POST' }),
};
