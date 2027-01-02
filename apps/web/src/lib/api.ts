import {
  announceSessionChange, bumpSessionEpoch, getSessionAbortSignal, getSessionEpoch, StaleSessionError,
} from './sessionChanges';
import { buildMultipartFormData, uploadMultipartJson } from './multipartUpload';
import type { MultipartUploadItem, MultipartUploadOptions } from './multipartUpload';
import type {
  AnswerRegion,
  AnswerSource,
  AssemblePaperInput,
  AssemblePaperItemInput,
  Batch, BatchAiSummary, BatchDetail, BatchPatch, BatchSummary,
  BrandConfig,
  CalibrateQuestionInput,
  CalibrationExample,
  ClassRoom,
  ClassStudentMistakeItem,
  ClassStudentMistakesResponse,
  CreateBatch,
  CreatePaper,
  CreatePoolQuestionInput,
  CreateSubmission,
  DetectCornersOutput,
  DiagramSpec,
  DiscoveredModel,
  DiscoverModelsInput,
  DiscoverModelsResponse,
  DocumentCorners,
  DraftStandard,
  DraftStandardPatch,
  DraftStandardQuestion,
  ErrorTag,
  FigureBbox,
  FigureKind,
  ImportDocxPaperInput,
  InlineFigureImageInput,
  LinkPaperResult,
  Mistake,
  MistakeFigureMode,
  MistakeHintInput,
  MistakeHintResult,
  MistakeIndexResult,
  MistakeView,
  ModelCatalogEntry,
  ModelCatalogSnapshot,
  OptionLayout,
  Paper,
  PaperDetail,
  PaperPatch,
  PaperQuestion,
  PaperQuestionView,
  PaperSourceKind,
  PartResult,
  PoolQuestion,
  PoolQuestionEditMode,
  RecropPaperQuestionOptionFigureInput,
  PoolQuestionReference,
  PoolQuestionView,
  PoolStatus,
  PricingCatalogSource,
  PromptPreviewInput,
  PromptScope,
  PromptTemplateCloneInput,
  PromptTemplateInput,
  PromptTemplatePatch,
  PromptTemplateView,
  Provider,
  QuestionPart,
  QuestionResult,
  RecheckMode,
  RecognizeQuestionInput,
  RecropPaperQuestionFigureInput,
  RegradeInput,
  ResolveRecheckInput,
  ResultPatch,
  RetrySubmissionInput,
  RubricItem,
  ScanImageInput,
  ScanImageMode,
  ScanImageOutput,
  SimilarItem,
  SolveAnchorInput,
  SortPagesOutput,
  StepScoreItem,
  StructuredOption,
  Submission,
  SubmissionDetail,
  Topic,
  UpdatePoolQuestionInput,
  User,
  createQuestionResult,
  mergePaperQuestionsInput,
  mergeResultsInput,
  mistakeBulkPatch,
  mistakeFields,
  prefsPatch,
  promotePaperInput,
  providerInput,
  providerPatch,
  questionFields,
  questionInput,
  splitPaperQuestionInput,
  splitResultInput,
} from '@hongbi/schema';
import type { z } from 'zod';

export type ProviderCreateInput = z.input<typeof providerInput>;
export interface TestProviderOptions { verifyVision?: boolean }

export interface TestProviderResponse {
  ok: boolean;
  textOk?: boolean;
  visionOk?: boolean;
  visionError?: string | null;
  testedAt?: string;
  probeStale?: boolean;
}

export interface ClassStudentActivation {
  username: string;
  activationCode: string;
  expiresAt: string;
  activateUrlPath: string;
}

export interface BulkAddClassStudentsResponse {
  students?: User[];
  activations?: ClassStudentActivation[];
  addedExisting?: string[];
  alreadyInClass?: string[];
  failed?: Array<{ username: string; reason: string }>;
}

export interface RefreshClassCodeResponse {
  class: ClassRoom;
  joinCode: string;
}

export type ProviderPatchInput = z.input<typeof providerPatch>;
export interface InlineOptionFigureImageInput {
  optionKey: string;
  partId?: string | null;
  mime: InlineFigureImageInput['mime'];
  data: string;
}

export type QuestionCreateInput = z.input<typeof questionInput> & {
  figureImage?: InlineFigureImageInput | null;
  optionFigureImages?: InlineOptionFigureImageInput[];
};
export type QuestionPatchInput = Partial<z.input<typeof questionFields>> & {
  expectedUpdatedAt?: string;
};
export type MistakePatchInput = Partial<z.input<typeof mistakeFields>>;
export type PrefsPatchInput = z.input<typeof prefsPatch>;
export type CreateResultInput = z.input<typeof createQuestionResult>;
export type SplitResultInput = z.input<typeof splitResultInput>;
export type MergeResultsInput = z.input<typeof mergeResultsInput>;
export type SplitPaperQuestionInput = z.input<typeof splitPaperQuestionInput>;
export type MergePaperQuestionsInput = z.input<typeof mergePaperQuestionsInput>;
export type PromotePaperInput = Omit<z.input<typeof promotePaperInput>, 'overrideSourceFiles'> & {
  overrideSourceFiles?: readonly MultipartUploadItem[];
};
export type CreatePaperUploadInput = Omit<CreatePaper, 'sourceFiles' | 'answerFiles'> & {
  sourceFiles: readonly MultipartUploadItem[];
  answerFiles?: readonly MultipartUploadItem[];
};
export type CreateBatchUploadInput = Omit<CreateBatch, 'referenceFiles'> & {
  referenceFiles?: readonly MultipartUploadItem[];
};
export type CreateSubmissionUploadInput = Omit<CreateSubmission, 'files'> & {
  files: readonly MultipartUploadItem[];
};
export type RetrySubmissionUploadInput = Omit<RetrySubmissionInput, 'files'> & {
  files?: readonly MultipartUploadItem[];
};
export type MistakeBulkInput = z.input<typeof mistakeBulkPatch>;
export type {
  AnswerRegion,
  AnswerSource,
  AssemblePaperInput,
  AssemblePaperItemInput,
  BatchPatch,
  CalibrateQuestionInput,
  CalibrationExample,
  ClassStudentMistakeItem,
  ClassStudentMistakesResponse,
  CreatePoolQuestionInput,
  DetectCornersOutput,
  DiscoveredModel,
  DiscoverModelsInput,
  DiscoverModelsResponse,
  DocumentCorners,
  DraftStandard,
  DraftStandardPatch,
  DraftStandardQuestion,
  ErrorTag,
  FigureBbox,
  FigureKind,
  ModelCatalogEntry,
  ModelCatalogSnapshot,
  OptionLayout,
  PartResult,
  PoolQuestion,
  PoolQuestionEditMode,
  RecropPaperQuestionOptionFigureInput,
  PoolQuestionView,
  PoolStatus,
  PricingCatalogSource,
  PromptPreviewInput,
  PromptScope,
  PromptTemplateCloneInput,
  PromptTemplateInput,
  PromptTemplatePatch,
  PromptTemplateView,
  QuestionPart,
  RecropPaperQuestionFigureInput,
  RegradeInput,
  RubricItem,
  ScanImageInput,
  ScanImageMode,
  ScanImageOutput,
  SolveAnchorInput,
  StepScoreItem,
  StructuredOption,
  UpdatePoolQuestionInput,
};

export type RedrawFigureKind = 'geometry' | 'function_plot' | 'chart' | 'circuit';

export interface RedrawFigureInput {
  figureKind?: RedrawFigureKind;
  instructions?: string;
}

export interface PaperListSummary {
  id: string;
  ownerId: string;
  title: string;
  subject: string;
  sourceKind: 'library' | 'draft';
  status: 'queued' | 'extracting' | 'done' | 'failed';
  pageCount: number;
  progressText: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  sourceFileCount: number;
  answerFileCount: number;
  allSourceFilesWord: boolean;
}

export interface BatchFeedSummary {
  id: string;
  ownerId: string;
  title: string;
  classId: string | null;
  paperId: string | null;
  paperTitle: string | null;
  status: string;
  published: boolean;
  createdAt: string;
  counts: BatchSummary['counts'];
}

export interface RecropResultSliceInput {
  page: number;
  bbox: FigureBbox;
  regionIndex?: number;
}

export interface ListPoolQuestionsParams {
  q?: string;
  mode?: SearchMode;
  poolStatus?: PoolStatus | 'all';
  kind?: PaperQuestion['kind'];
  subject?: string;
  limit?: number;
  offset?: number;
}
export interface ListPoolQuestionsResponse {
  degraded?: boolean;
  items: PoolQuestionView[];
  total: number;
  searchWindow?:
    | { mode: 'hybrid'; rankedCount: number; semanticLimit: number }
    | { mode: 'rerank'; candidateLimit: number };
}

export interface PoolQuestionPaperRef {
  paperId: string;
  title: string;
  no: string;
  maxScore: number;
}

export interface PoolQuestionDetailResponse extends PoolQuestionView {
  papers: PoolQuestionPaperRef[];
}

export interface CreatePoolQuestionResponse {
  question: PoolQuestionView;
  questionVersion: string;
  reused: boolean;
}

export interface UpdatePoolQuestionResponse {
  question: PoolQuestionView;
  forked: boolean;
  sourceQuestionId?: string;
}

export interface AssemblePaperResponse {
  paper: Paper;
  questions: PaperQuestion[];
}

/** 兼容 PR 3/4 后端增量扩展的错题视图字段（原卷作答切片、复合题小问、结构化选项与配图类型） */
export type EnrichedMistakeView = MistakeView & {
  answerSliceUrl?: string | null;
  parts?: QuestionPart[];
  structuredOptions?: StructuredOption[];
  optionLayout?: OptionLayout;
  figureKind?: FigureKind;
  optionsJson?: string[];
};

export interface CalibrateQuestionResponse {
  queued: number;
  exampleCount: number;
  skippedOverridden: number;
  skippedRegrading: number;
  targetResultIds: string[];
  exampleResultIds: string[];
}

export type ExportPdfMode = 'compact' | 'detailed';

export interface PromptPreviewResponse {
  resolvedName: string;
  prompt: string;
}

export interface UserWithStats extends User {
  stats?: {
    batches: number;
    submissions: number;
    mistakes: number;
    totalTokens: number;
    estimatedCostUsd: number;
    hasUnpriced?: boolean;
    quota?: import('./adminApi').StudentQuotaUsage;
  };
}

export interface BatchQuestionStatSample {
  resultId?: string;
  submissionId: string;
  label: string;
  score: number | null;
  maxScore: number;
  verdict: string;
  status?: string; settled?: boolean;
  teacherOverridden?: boolean;
  updatedAt?: string;
  studentAnswerLatex: string;
  comment: string;
  page?: number | null;
  anchorY?: number | null;
  selectedOption?: string | null;
  partResults?: PartResult[];
  answerRegions?: AnswerRegion[];
  answerSliceUrl?: string | null;
}

export interface BatchQuestionStepStat {
  step: string;
  avgScore: number;
  maxScore: number;
  lossRate: number;
  count: number;
}

export interface BatchQuestionPartStat {
  partNo: string;
  avgScore: number;
  maxScore: number;
  lossRate: number;
  count: number;
}

export interface BatchQuestionStat {
  questionNo: string;
  paperQuestionId: string | null;
  kind?: PaperQuestion['kind'];
  count: number;
  averageScore: number | null;
  maxScore?: number | null;
  errorRate: number;
  errorTagCounts?: Partial<Record<ErrorTag, number>>;
  optionDistribution?: Record<string, number>;
  partStats?: BatchQuestionPartStat[];
  overriddenCount?: number;
  overriddenTargetCount?: number;
  calibratableCount?: number;
  stepStats?: BatchQuestionStepStat[];
  samples?: BatchQuestionStatSample[];
}

export type MistakeIndexResponse = MistakeIndexResult;
export type LinkPaperResponse = LinkPaperResult;

export type SimilarPracticeResponse = SimilarItem;

export type SearchMode = 'keyword' | 'hybrid' | 'rerank';

export interface DocxImportResponse {
  paper: Paper;
  questions: PaperQuestion[];
  stats: {
    questionCount: number;
    mathCount: number;
    imageCount: number;
    skippedUnsupportedImages: number;
    mode: 'ai' | 'local';
    notice: string | null;
  };
}

export interface SimilarPaperQuestionMatch {
  id: string;
  paperId: string;
  paperTitle: string;
  no: string;
  stemLatex: string;
  score: number;
  matchLevel: 'exact' | 'high' | 'medium' | 'low';
}

export interface SimilarMistakeMatch {
  id: string;
  title: string;
  stemLatex: string;
  score: number;
  matchLevel: 'exact' | 'high' | 'medium' | 'low';
}

export interface RecognizeQuestionResponse {
  question: {
    title: string;
    no: string;
    kind: PaperQuestion['kind'];
    maxScore: number;
    stemLatex: string;
    optionsJson: string[];
    structuredOptions?: StructuredOption[];
    optionLayout?: OptionLayout;
    parts?: QuestionPart[];
    answerLatex: string;
    analysisLatex: string;
    answerSource?: AnswerSource;
    knowledgePoints: string[];
    figure_bbox: [number, number, number, number] | null;
    figureCaption: string | null;
    figureKind?: FigureKind;
    diagramSpec?: DiagramSpec | null;
    figureSvg?: string | null;
    figureTikz?: string | null;
    figureMode?: MistakeFigureMode;
  };
  croppedFigure: { mime: 'image/jpeg'; data: string } | null;
  croppedOptionFigures?: Array<{
    optionKey: string;
    partId?: string | null;
    mime: 'image/jpeg';
    data: string;
  }>;
  similarPaperQuestions: SimilarPaperQuestionMatch[];
  similarMistakes: SimilarMistakeMatch[];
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
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function confirmDuplicateRun<T>(path: string, send: (url: string) => Promise<T>): Promise<T> {
  const epoch = getSessionEpoch();
  try {
    return await send(path);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409 || !error.message.startsWith('跨学生重复原卷：')) throw error;
    error.message = error.message.replace('（allowDuplicates=true）', '');
    if (typeof window === 'undefined' || typeof window.confirm !== 'function' || !window.confirm(error.message)) throw error;
    if (epoch !== getSessionEpoch()) throw new StaleSessionError();
    return send(path + '?allowDuplicates=true');
  }
}

let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

export async function requestJson<T>(
  path: string,
  init: RequestInit & {
    skipUnauthorizedRedirect?: boolean;
    isAuthAttempt?: boolean;
    ignoreSessionEpoch?: boolean;
    onResponse?: (res: Response) => void;
  } = {},
): Promise<T> {
  const {
    skipUnauthorizedRedirect,
    isAuthAttempt = false,
    ignoreSessionEpoch = false,
    onResponse,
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
    throw new ApiError(0, '无法连接到服务器，请确认后端服务已启动', isAuthAttempt);
  } finally {
    cleanupCombined?.();
  }

  if (!ignoreSessionEpoch && getSessionEpoch() !== startedEpoch) {
    throw new StaleSessionError();
  }

  onResponse?.(response);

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
    if (response.status === 401 && !skipUnauthorizedRedirect && !isAuthAttempt) {
      unauthorizedHandler?.();
    }
    throw new ApiError(response.status, message, isAuthAttempt, payload);
  }

  return payload as T;
}

export const WECHAT_DOWNLOAD_GUIDE =
  '微信内置浏览器不支持直接下载文件，请点击右上角「…」选择「在默认浏览器中打开」后再下载';

export const DOWNLOAD_REVOKE_DELAY_MS = 60_000;

export function isWeChatBrowser(ua?: string): boolean {
  const agent = ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return /MicroMessenger/i.test(agent);
}

function sanitizeDownloadFilename(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f/\\]+/g, '_')
    .trim()
    .replace(/^\.+/, '');
}

function isGenericAsciiFilename(name: string): boolean {
  if (/[^\x20-\x7e]/.test(name)) return false;
  return /^(?:export|download|file|report|paper|batch|submission|grades|worksheet|document|archive|_+)(?:[-_][a-z0-9]+)?(?:\.[a-z0-9]{1,8})?$/i.test(
    name.trim(),
  );
}

/**
 * 解析 HTTP Content-Disposition 文件名：
 * 1) 优先 RFC 5987 `filename*=UTF-8''...` 并 decodeURIComponent；
 * 2) 其次普通 `filename="..."`；
 * 3) 若仅有通用英文占位名且调用方提供了中文 fallbackName，则优先展示更具辨识度的中文名；
 * 4) 均无效时回退 fallbackName。
 */
export function parseContentDispositionFilename(
  contentDisposition: string | null | undefined,
  fallbackName: string,
): string {
  const safeFallback = sanitizeDownloadFilename(fallbackName) || 'download';
  const cd = contentDisposition ?? '';
  if (!cd) return safeFallback;

  // RFC 5987: filename*=charset'lang'encoded-value
  const rfc5987Match = cd.match(/filename\*\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  if (rfc5987Match) {
    const rawVal = (rfc5987Match[1] ?? rfc5987Match[2] ?? '').trim();
    const parts = rawVal.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawVal;
    try {
      const decoded = sanitizeDownloadFilename(decodeURIComponent(encoded));
      if (decoded) return decoded;
    } catch {
      const cleaned = sanitizeDownloadFilename(encoded);
      if (cleaned) return cleaned;
    }
  }

  // Standard filename="..." or filename=token
  const plainMatch = cd.match(/(?:^|[;\s])filename\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
  if (plainMatch) {
    const rawName = (plainMatch[1] ?? plainMatch[2] ?? '').trim();
    const cleaned = sanitizeDownloadFilename(rawName);
    if (cleaned) {
      const fallbackHasNonAscii = /[^\x00-\x7f]/.test(safeFallback);
      if (fallbackHasNonAscii && isGenericAsciiFilename(cleaned)) {
        return safeFallback;
      }
      return cleaned;
    }
  }

  return safeFallback;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (isWeChatBrowser()) {
    throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeDownloadFilename(filename) || 'download';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, DOWNLOAD_REVOKE_DELAY_MS);
}

export async function downloadEndpoint(path: string, fallbackName: string): Promise<void> {
  if (isWeChatBrowser()) {
    throw new ApiError(0, WECHAT_DOWNLOAD_GUIDE);
  }
  let response: Response;
  try {
    response = await fetch('/api' + path, { credentials: 'include' });
  } catch {
    throw new ApiError(0, '下载失败，请检查网络连接');
  }
  if (!response.ok) {
    let message = `导出失败（HTTP ${response.status}）`;
    let payload: unknown = null;
    try {
      payload = await response.json();
      if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') {
        message = payload.error;
      }
    } catch {
      // ignore
    }
    if (response.status === 401) unauthorizedHandler?.();
    throw new ApiError(response.status, message, false, payload);
  }
  const blob = await response.blob();
  const filename = parseContentDispositionFilename(
    response.headers.get('content-disposition'),
    fallbackName,
  );
  triggerBlobDownload(blob, filename);
}

const lastUndoTokens = new Map<string, string>();

export function clearUndoTokens(): void {
  lastUndoTokens.clear();
}

export const api = {
  health: () => requestJson<{ ok: boolean }>('/health', { skipUnauthorizedRedirect: true, ignoreSessionEpoch: true }),
  brand: () => requestJson<BrandConfig>('/brand', { skipUnauthorizedRedirect: true, ignoreSessionEpoch: true }),

  // Auth & Profile
  me: () => requestJson<User>('/me', { skipUnauthorizedRedirect: true }),
  login: async (body: { username: string; password: string }) => {
    const user = await requestJson<User>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
      skipUnauthorizedRedirect: true,
      isAuthAttempt: true,
      ignoreSessionEpoch: true,
    });
    clearUndoTokens();
    bumpSessionEpoch();
    announceSessionChange();
    return user;
  },
  logout: async () => {
    await requestJson<void>('/auth/logout', {
      method: 'POST',
      skipUnauthorizedRedirect: true,
      ignoreSessionEpoch: true,
    });
    clearUndoTokens();
    bumpSessionEpoch();
    announceSessionChange();
  },
  updatePrefs: (body: PrefsPatchInput) =>
    requestJson<User>('/me/prefs', { method: 'PATCH', body: JSON.stringify(body) }),
  updatePassword: async (body: { oldPassword: string; newPassword: string }) => {
    const res = await requestJson<{ ok: boolean }>('/me/password', {
      method: 'PATCH',
      body: JSON.stringify(body),
      isAuthAttempt: true,
    });
    announceSessionChange();
    return res;
  },

  // Utility tools (AI page sorting & Word .docx extraction)
  sortPages: (pages: Array<{ index: number; name: string; mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string }>) =>
    requestJson<SortPagesOutput>('/tools/sort-pages', {
      method: 'POST',
      body: JSON.stringify({ pages }),
    }),
  parseDocx: (data: string) =>
    requestJson<{
      text: string;
      paragraphs: number;
      images?: Array<{ id: string; mime: string; data: string; width: number; height: number; filename: string }>;
      stats?: { mathCount: number; imageCount: number; skippedUnsupportedImages: number };
    }>('/tools/parse-docx', {
      method: 'POST',
      body: JSON.stringify({ data }),
    }),
  recognizeQuestion: (body: RecognizeQuestionInput, options?: { signal?: AbortSignal }) =>
    requestJson<RecognizeQuestionResponse>('/tools/recognize-question', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  detectCorners: (data: string, options?: { signal?: AbortSignal }) =>
    requestJson<DetectCornersOutput>('/assets/detect-corners', {
      method: 'POST',
      body: JSON.stringify({ data }),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  scanImage: (body: ScanImageInput, options?: { signal?: AbortSignal }) =>
    requestJson<ScanImageOutput>('/assets/scan-image', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),

  // Admin Users
  listUsers: () => requestJson<UserWithStats[]>('/admin/users'),
  createUser: (body: { displayName?: string; username: string; password: string; role: User['role'] }) =>
    requestJson<User>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  updateUser: (id: string, body: { role?: User['role']; disabled?: boolean; password?: string }) =>
    requestJson<User>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // Providers
  listProviders: () => requestJson<Provider[]>('/providers'),
  getModelCapabilities: (body: Pick<Provider, 'api' | 'baseUrl' | 'model'>) =>
    requestJson<{
      supportsMax: boolean;
      supportedLevels: string[];
      restrictedTasks: ('low' | 'medium')[];
    }>('/providers/capabilities', { method: 'POST', body: JSON.stringify(body) }),
  createProvider: (body: ProviderCreateInput) =>
    requestJson<Provider>('/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateProvider: (id: string, body: ProviderPatchInput) =>
    requestJson<Provider>(`/providers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteProvider: (id: string) =>
    requestJson<void>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testProvider: (id: string, opts?: TestProviderOptions) =>
    requestJson<TestProviderResponse>(`/providers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      ...(opts ? { body: JSON.stringify(opts) } : {}),
    }),
  getModelCatalog: (params?: { q?: string; provider?: string }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.provider) sp.set('provider', params.provider);
    const qs = sp.toString();
    return requestJson<ModelCatalogSnapshot>(`/model-catalog${qs ? `?${qs}` : ''}`);
  },
  discoverModels: (body: DiscoverModelsInput) =>
    requestJson<DiscoverModelsResponse>('/providers/discover-models', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Prompt Templates (批改口径 / 试卷提取模板库)
  listPromptTemplates: (scope?: PromptScope) =>
    requestJson<PromptTemplateView[]>(
      scope ? `/prompt-templates?scope=${encodeURIComponent(scope)}` : '/prompt-templates',
    ),
  createPromptTemplate: (body: PromptTemplateInput) =>
    requestJson<PromptTemplateView>('/prompt-templates', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePromptTemplate: (id: string, body: PromptTemplatePatch) =>
    requestJson<PromptTemplateView>(`/prompt-templates/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePromptTemplate: (id: string) =>
    requestJson<void>(`/prompt-templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clonePromptTemplate: (id: string, body?: PromptTemplateCloneInput) => {
    const hasBody = Boolean(body && body.name !== undefined);
    return requestJson<PromptTemplateView>(
      `/prompt-templates/${encodeURIComponent(id)}/clone`,
      hasBody ? { method: 'POST', body: JSON.stringify(body) } : { method: 'POST' },
    );
  },
  previewPromptTemplate: (body: PromptPreviewInput) =>
    requestJson<PromptPreviewResponse>('/prompt-templates/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Classes
  listClasses: () => requestJson<ClassRoom[]>('/classes'),
  createClass: (body: { name: string }) =>
    requestJson<ClassRoom>('/classes', { method: 'POST', body: JSON.stringify(body) }),
  listClassStudents: (classId: string) =>
    requestJson<User[]>(`/classes/${encodeURIComponent(classId)}/students`),
  getClassStudentMistakes: (classId: string, studentId: string) =>
    requestJson<ClassStudentMistakesResponse>(
      `/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(studentId)}/mistakes`,
    ),
  addClassStudents: (
    classId: string,
    body: { students: Array<{ username: string; password?: string }> },
  ) =>
    requestJson<BulkAddClassStudentsResponse | User[]>(
      `/classes/${encodeURIComponent(classId)}/students/bulk`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  refreshClassCode: (classId: string) =>
    requestJson<RefreshClassCodeResponse>(
      `/classes/${encodeURIComponent(classId)}/refresh-code`,
      { method: 'POST' },
    ),

  // Papers (独立试卷 LaTeX 结构化提取 & 题库)
  listPapers: () => requestJson<Paper[]>('/papers'),
  listPaperSummaries: (sourceKind?: PaperSourceKind | 'all') =>
    requestJson<PaperListSummary[]>(`/papers/summary${sourceKind ? `?sourceKind=${encodeURIComponent(sourceKind)}` : ''}`),
  listPapersBySourceKind: (sourceKind?: PaperSourceKind | 'all') =>
    requestJson<Paper[]>(
      sourceKind && sourceKind !== 'all'
        ? `/papers?sourceKind=${encodeURIComponent(sourceKind)}`
        : '/papers',
    ),
  createPaper: (body: CreatePaperUploadInput, options?: MultipartUploadOptions) => {
    const { sourceFiles, answerFiles = [], ...metadata } = body;
    const form = buildMultipartFormData(metadata, { sourceFiles, answerFiles });
    return uploadMultipartJson<Paper>('/papers', form, options);
  },
  importDocxPaper: (
    body: ImportDocxPaperInput & { signal?: AbortSignal },
    options?: { signal?: AbortSignal },
  ) => {
    const { signal: bodySignal, ...payload } = body;
    return requestJson<DocxImportResponse>('/papers/import-docx', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: options?.signal ?? bodySignal,
    });
  },
  getPaper: (id: string) => requestJson<PaperDetail>(`/papers/${encodeURIComponent(id)}`),
  runPaper: (id: string) =>
    requestJson<Paper>(`/papers/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  updatePaper: (id: string, body: PaperPatch) =>
    requestJson<Paper>(`/papers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePaper: (id: string, expectedUpdatedAt: string) =>
    requestJson<void>(`/papers/${encodeURIComponent(id)}?${new URLSearchParams({ expectedUpdatedAt })}`, {
      method: 'DELETE',
    }),
  addPaperQuestion: (
    paperId: string,
    body: QuestionCreateInput | (PoolQuestionReference & { no: string; maxScore: number }),
  ) =>
    requestJson<PaperQuestion>(`/papers/${encodeURIComponent(paperId)}/questions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePaperQuestion: (qid: string, body: QuestionPatchInput) =>
    requestJson<PaperQuestion>(`/paper-questions/${encodeURIComponent(qid)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePaperQuestion: (qid: string, expectedUpdatedAt: string) =>
    requestJson<void>(`/paper-questions/${encodeURIComponent(qid)}?${new URLSearchParams({ expectedUpdatedAt })}`, { method: 'DELETE' }),
  splitPaperQuestion: (qid: string, body: SplitPaperQuestionInput) =>
    requestJson<PaperQuestion[]>(`/paper-questions/${encodeURIComponent(qid)}/split`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  mergePaperQuestions: (paperId: string, body: MergePaperQuestionsInput) =>
    requestJson<PaperQuestion>(`/papers/${encodeURIComponent(paperId)}/questions/merge`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  sortPaperQuestions: (paperId: string) =>
    requestJson<PaperQuestion[]>(`/papers/${encodeURIComponent(paperId)}/questions/sort`, {
      method: 'POST',
    }),
  indexPaper: (id: string, all = false) =>
    requestJson<{ queued: boolean }>(`/papers/${encodeURIComponent(id)}/index`, {
      method: 'POST',
      body: JSON.stringify({ all }),
    }),
  paperPageUrl: (paperId: string, pageNum: number, resolution: 'preview' | 'full' = 'full') =>
    `/api/papers/${encodeURIComponent(paperId)}/pages/${pageNum}?resolution=${resolution}`,
  paperQuestionFigureUrl: (paperId: string, questionId: string, cacheBust?: string | null) =>
    `/api/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/figure${
      cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''
    }`,
  paperQuestionPartFigureUrl: (paperId: string, questionId: string, partId: string, cacheBust: string) => {
    const query = new URLSearchParams({ partId, v: cacheBust });
    return `/api/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/figure?${query}`;
  },
  paperQuestionOptionFigureUrl: (
    paperId: string,
    questionId: string,
    optionKey: string,
    cacheBust?: string | null,
    partId?: string | null,
  ) => {
    const sp = new URLSearchParams();
    if (partId) sp.set('partId', partId);
    if (cacheBust) sp.set('v', cacheBust);
    const qs = sp.toString();
    return `/api/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/options/${encodeURIComponent(optionKey)}/figure${qs ? `?${qs}` : ''}`;
  },
  recropPaperQuestionFigure: (
    paperId: string,
    questionId: string,
    body: RecropPaperQuestionFigureInput,
  ) =>
    requestJson<PaperQuestion & { hasFigureImage?: boolean }>(
      `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/recrop-figure`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  recropPaperQuestionOptionFigure: (
    paperId: string,
    questionId: string,
    optionKey: string,
    body: RecropPaperQuestionOptionFigureInput,
  ) =>
    requestJson<PaperQuestion>(
      `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/options/${encodeURIComponent(optionKey)}/recrop-figure`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  clearPaperQuestionOptionFigure: (
    paperId: string,
    questionId: string,
    optionKey: string,
    opts?: string | { partId?: string | null; expectedUpdatedAt?: string } | null,
  ) => {
    const sp = new URLSearchParams();
    if (typeof opts === 'string') {
      if (opts) sp.set('partId', opts);
    } else if (opts) {
      if (opts.partId) sp.set('partId', opts.partId);
      if (opts.expectedUpdatedAt) sp.set('expectedUpdatedAt', opts.expectedUpdatedAt);
    }
    const qs = sp.toString();
    return requestJson<PaperQuestion>(
      `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/options/${encodeURIComponent(optionKey)}/figure${qs ? `?${qs}` : ''}`,
      { method: 'DELETE' },
    );
  },
  clearPaperQuestionStemFigure: (
    paperId: string,
    questionId: string,
    opts?: { expectedUpdatedAt?: string },
  ) => {
    const sp = new URLSearchParams();
    if (opts?.expectedUpdatedAt) sp.set('expectedUpdatedAt', opts.expectedUpdatedAt);
    const qs = sp.toString();
    return requestJson<PaperQuestion>(
      `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(questionId)}/figure${qs ? `?${qs}` : ''}`,
      { method: 'DELETE' },
    );
  },
  mistakeFigureUrl: (mistakeId: string, cacheBust?: string | null) =>
    `/api/mistakes/${encodeURIComponent(mistakeId)}/figure${
      cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''
    }`,
  downloadPaperExport: (paperId: string, format: 'tex' | 'md' | 'json', title?: string) =>
    downloadEndpoint(
      `/papers/${encodeURIComponent(paperId)}/export?format=${format}`,
      `${title || paperId}.${format}`,
    ),
  searchQuestions: (body: { q: string; mode: SearchMode; paperId?: string; limit?: number }) =>
    requestJson<PaperQuestionView[]>('/questions/search?structured=1', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Independent Question Pool & Zero-Copy Paper Assembly
  listPoolQuestions: (params: ListPoolQuestionsParams = {}) => {
    const sp = new URLSearchParams();
    if (params.q?.trim()) sp.set('q', params.q.trim());
    if (params.q?.trim()) sp.set('structured', '1');
    if (params.mode) sp.set('mode', params.mode);
    if (params.poolStatus) sp.set('poolStatus', params.poolStatus);
    if (params.kind) sp.set('kind', params.kind);
    if (params.subject?.trim()) sp.set('subject', params.subject.trim());
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    if (params.offset !== undefined) sp.set('offset', String(params.offset));
    return requestJson<ListPoolQuestionsResponse>(`/questions${sp.size ? `?${sp}` : ''}`);
  },
  getPoolQuestion: (id: string, signal?: AbortSignal) =>
    requestJson<PoolQuestionDetailResponse>(`/questions/${encodeURIComponent(id)}`, { signal }),
  poolQuestionFigureUrl: (questionId: string, cacheBust?: string | null) =>
    `/api/questions/${encodeURIComponent(questionId)}/figure${
      cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''
    }`,
  poolQuestionOptionFigureUrl: (
    questionId: string,
    optionKey: string,
    cacheBust?: string | null,
    partId?: string | null,
  ) => {
    const sp = new URLSearchParams();
    if (partId) sp.set('partId', partId);
    if (cacheBust) sp.set('v', cacheBust);
    const qs = sp.toString();
    return `/api/questions/${encodeURIComponent(questionId)}/options/${encodeURIComponent(optionKey)}/figure${qs ? `?${qs}` : ''}`;
  },
  createPoolQuestion: (body: CreatePoolQuestionInput) =>
    requestJson<CreatePoolQuestionResponse>('/questions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePoolQuestion: (id: string, body: UpdatePoolQuestionInput) =>
    requestJson<UpdatePoolQuestionResponse | PoolQuestionView>(`/questions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  verifyPoolQuestion: (id: string) =>
    requestJson<PoolQuestionView>(`/questions/${encodeURIComponent(id)}/verify`, {
      method: 'POST',
    }),
  deletePoolQuestion: (id: string, expectedUpdatedAt: string) =>
    requestJson<void>(`/questions/${encodeURIComponent(id)}?${new URLSearchParams({ expectedUpdatedAt })}`, {
      method: 'DELETE',
    }),
  assemblePaper: (body: AssemblePaperInput) =>
    requestJson<AssemblePaperResponse>('/papers/assemble', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  redrawPoolQuestionFigure: (id: string, body?: RedrawFigureInput, options?: { signal?: AbortSignal }) =>
    requestJson<PoolQuestionView>(`/questions/${encodeURIComponent(id)}/redraw-figure`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
      signal: options?.signal,
    }),
  redrawPaperQuestionFigure: (
    paperId: string,
    qid: string,
    body?: RedrawFigureInput,
    options?: { signal?: AbortSignal },
  ) =>
    requestJson<PaperQuestion>(
      `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(qid)}/redraw-figure`,
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
        signal: options?.signal,
      },
    ),
  resultSliceUrl: (resultId: string, options?: { region?: number; cacheBust?: string | null }) => {
    const sp = new URLSearchParams();
    if (options?.region !== undefined && options.region >= 0) {
      sp.set('region', String(options.region));
    }
    if (options?.cacheBust) {
      sp.set('v', options.cacheBust);
    }
    const qs = sp.toString();
    return `/api/results/${encodeURIComponent(resultId)}/slice${qs ? `?${qs}` : ''}`;
  },
  recropResultSlice: (resultId: string, body: RecropResultSliceInput) =>
    requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}/recrop-slice`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Batches, Submissions & QuestionResults
  listBatches: () => requestJson<BatchSummary[]>('/batches'),
  listBatchSummaries: () => requestJson<BatchFeedSummary[]>('/batches/summary'),
  createBatch: (body: CreateBatchUploadInput, options?: MultipartUploadOptions) => {
    const { referenceFiles = [], ...metadata } = body;
    const form = buildMultipartFormData(metadata, { referenceFiles });
    return uploadMultipartJson<Batch>('/batches', form, options);
  },
  updateBatch: (id: string, body: BatchPatch) =>
    requestJson<Batch>(`/batches/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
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
  promoteBatchPaper: (batchId: string, body: PromotePaperInput, options?: MultipartUploadOptions) => {
    const { overrideSourceFiles, ...metadata } = body;
    const form = buildMultipartFormData(metadata, { overrideSourceFiles });
    return uploadMultipartJson<{ paper: Paper; questionCount: number; batch: Batch; matched: number }>(
      `/batches/${encodeURIComponent(batchId)}/promote-paper`,
      form,
      options,
    );
  },
  solveBatchAnchor: (batchId: string, body?: SolveAnchorInput) =>
    requestJson<Batch>(`/batches/${encodeURIComponent(batchId)}/solve-anchor`, {
      method: 'POST',
      ...(body && Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
    }),
  updateBatchDraftStandard: (batchId: string, body: DraftStandardPatch) =>
    requestJson<Batch>(`/batches/${encodeURIComponent(batchId)}/draft-standard`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteBatchDraftStandard: (batchId: string) =>
    requestJson<void>(`/batches/${encodeURIComponent(batchId)}/draft-standard`, {
      method: 'DELETE',
    }),
  calibrateBatchQuestion: (batchId: string, body: CalibrateQuestionInput) =>
    requestJson<CalibrateQuestionResponse>(
      `/batches/${encodeURIComponent(batchId)}/calibrate-question`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  generateBatchSummary: (batchId: string) =>
    requestJson<BatchAiSummary>(`/batches/${encodeURIComponent(batchId)}/summary`, { method: 'POST' }),
  createSubmission: (batchId: string, body: CreateSubmissionUploadInput, options?: MultipartUploadOptions) => {
    const { files, ...metadata } = body;
    const form = buildMultipartFormData({ ...metadata, pageOrderConfirmed: true }, { files });
    return confirmDuplicateRun(`/batches/${encodeURIComponent(batchId)}/submissions`,
      url => uploadMultipartJson<Submission>(url, form, options));
  },
  runBatchFailed: (batchId: string) =>
    confirmDuplicateRun(`/batches/${encodeURIComponent(batchId)}/run`,
      url => requestJson<{ queued: number }>(url, { method: 'POST' })),
  getBatchStats: (batchId: string) =>
    requestJson<BatchQuestionStat[]>(`/batches/${encodeURIComponent(batchId)}/stats`),
  batchExportUrl: (batchId: string, format: 'csv' | 'zip', mode: ExportPdfMode = 'compact') =>
    `/api/batches/${encodeURIComponent(batchId)}/export/${format}${
      format === 'zip' && mode === 'detailed' ? '?mode=detailed' : ''
    }`,
  downloadBatchExport: (
    batchId: string,
    format: 'csv' | 'zip',
    title?: string,
    mode: ExportPdfMode = 'compact',
  ) => {
    const suffix = format === 'zip' && mode === 'detailed' ? '?mode=detailed' : '';
    const nameSuffix = format === 'zip' && mode === 'detailed' ? '-讲评批注卷' : '-成绩';
    return downloadEndpoint(
      `/batches/${encodeURIComponent(batchId)}/export/${format}${suffix}`,
      `${title || batchId}${nameSuffix}.${format}`,
    );
  },

  getSubmission: (id: string) => requestJson<SubmissionDetail>(`/submissions/${encodeURIComponent(id)}`),
  runSubmission: (id: string, body?: RetrySubmissionUploadInput, options?: MultipartUploadOptions) => {
    const path = `/submissions/${encodeURIComponent(id)}/run`;
    if (body?.files?.length) {
      const { files, ...metadata } = body;
      const form = buildMultipartFormData({ ...metadata, pageOrderConfirmed: true }, { files });
      return confirmDuplicateRun(path, url => uploadMultipartJson<Submission>(url, form, options));
    }
    return confirmDuplicateRun(path, url => requestJson<Submission>(url, {
      method: 'POST', body: JSON.stringify(body), signal: options?.signal,
    }));
  },
  deleteSubmission: (id: string) =>
    requestJson<void>(`/submissions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  submissionPageUrl: (submissionId: string, pageNum: number, resolution: 'preview' | 'full' = 'full') =>
    `/api/submissions/${encodeURIComponent(submissionId)}/pages/${pageNum}?resolution=${resolution}`,
  submissionPdfUrl: (submissionId: string, mode: ExportPdfMode = 'compact') =>
    `/api/submissions/${encodeURIComponent(submissionId)}/export.pdf${
      mode === 'detailed' ? '?mode=detailed' : ''
    }`,
  downloadSubmissionPdf: (submissionId: string, label?: string, mode: ExportPdfMode = 'compact') =>
    downloadEndpoint(
      `/submissions/${encodeURIComponent(submissionId)}/export.pdf${
        mode === 'detailed' ? '?mode=detailed' : ''
      }`,
      `${label || submissionId}-${mode === 'detailed' ? '讲评批注原卷' : '批改原卷'}.pdf`,
    ),
  fetchSubmissionPdfBlob: async (
    submissionId: string,
    signal?: AbortSignal,
    mode: ExportPdfMode = 'compact',
  ): Promise<Blob> => {
    const res = await fetch(api.submissionPdfUrl(submissionId, mode), {
      credentials: 'include',
      signal,
    });
    if (res.status === 401) {
      unauthorizedHandler?.();
    }
    if (!res.ok) throw new ApiError(res.status, `加载批注 PDF 失败（HTTP ${res.status}）`);
    return res.blob();
  },

  createQuestionResult: (submissionId: string, body: CreateResultInput) =>
    requestJson<QuestionResult>(`/submissions/${encodeURIComponent(submissionId)}/results`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  patchResult: (resultId: string, body: ResultPatch & { reviewSource?: 'paper_override'; reviewPage?: number }) => {
    lastUndoTokens.delete(resultId);
    return requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      onResponse: (res) => {
        const token = res.headers.get('x-undo-token');
        if (token) lastUndoTokens.set(resultId, token);
      },
    });
  },
  getLastUndoToken: (resultId: string) => lastUndoTokens.get(resultId) ?? null,
  undoResult: (resultId: string, token: string) =>
    requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}/undo`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  resolveRecheck: (resultId: string, body: ResolveRecheckInput) => {
    lastUndoTokens.delete(resultId);
    return requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}/resolve-recheck`, {
      method: 'POST',
      body: JSON.stringify(body),
      onResponse: (res) => {
        const token = res.headers.get('x-undo-token');
        if (token) lastUndoTokens.set(resultId, token);
      },
    });
  },
  regradeResult: (resultId: string, input?: RegradeInput) => {
    const hasBody = Boolean(
      input && (input.instructions !== undefined || input.promptTemplateId !== undefined),
    );
    return requestJson<QuestionResult>(
      `/results/${encodeURIComponent(resultId)}/regrade`,
      hasBody ? { method: 'POST', body: JSON.stringify(input) } : { method: 'POST' },
    );
  },
  splitResult: (resultId: string, body: SplitResultInput) =>
    requestJson<QuestionResult[]>(`/results/${encodeURIComponent(resultId)}/split`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  mergeResults: (submissionId: string, body: MergeResultsInput) =>
    requestJson<QuestionResult>(`/submissions/${encodeURIComponent(submissionId)}/results/merge`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteResult: (resultId: string) =>
    requestJson<void>(`/results/${encodeURIComponent(resultId)}`, { method: 'DELETE' }),

  // Mistakes & Topics
  listTopics: (classId?: string) =>
    requestJson<Topic[]>(
      `/topics${typeof classId === 'string' && classId ? `?classId=${encodeURIComponent(classId)}` : ''}`,
    ),
  createTopic: (title: string) =>
    requestJson<Topic>('/topics', { method: 'POST', body: JSON.stringify({ title }) }),
  updateTopic: (id: string, title: string) =>
    requestJson<Topic>(`/topics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  deleteTopic: (id: string) =>
    requestJson<void>(`/topics/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  mistakeOverview: (classId?: string) =>
    requestJson<import('@hongbi/schema').MistakeOverview>(
      classId ? `/mistakes/overview?classId=${encodeURIComponent(classId)}` : '/mistakes/overview',
    ),
  listMistakes: (
    params: {
      topicId?: string;
      classId?: string;
      studentId?: string;
      favorite?: boolean;
      mastered?: boolean;
      q?: string;
    } = {},
  ) => {
    const sp = new URLSearchParams();
    if (params.topicId) sp.set('topicId', params.topicId);
    if (params.classId) sp.set('classId', params.classId);
    if (params.studentId) sp.set('studentId', params.studentId);
    if (params.favorite !== undefined) sp.set('favorite', String(params.favorite));
    if (params.mastered !== undefined) sp.set('mastered', String(params.mastered));
    if (params.q) sp.set('q', params.q);
    const qs = sp.toString();
    return requestJson<MistakeView[]>(`/mistakes${qs ? `?${qs}` : ''}`);
  },
  searchMistakes: (body: {
    q: string;
    mode: SearchMode;
    topicId?: string;
    classId?: string;
    studentId?: string;
    favorite?: boolean;
    mastered?: boolean;
    limit?: number;
  }) =>
    requestJson<MistakeView[]>('/mistakes/search', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  bulkMistakes: (body: MistakeBulkInput) =>
    requestJson<{ updated: number }>('/mistakes/bulk', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createMistake: (
    body: MistakePatchInput & {
      title: string;
      stemLatex: string;
      figureImage?: InlineFigureImageInput | null;
    },
  ) => requestJson<MistakeView>('/mistakes', { method: 'POST', body: JSON.stringify(body) }),
  updateMistake: (id: string, body: MistakePatchInput) =>
    requestJson<MistakeView>(`/mistakes/${encodeURIComponent(id)}`, {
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
  getMistakeHint: (
    id: string,
    input?: MistakeHintInput,
    options?: { signal?: AbortSignal },
  ) =>
    requestJson<MistakeHintResult>(`/mistakes/${encodeURIComponent(id)}/hint`, {
      method: 'POST',
      ...(input ? { body: JSON.stringify(input) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  generateSimilarPractice: (id: string) =>
    requestJson<SimilarPracticeResponse>(`/mistakes/${encodeURIComponent(id)}/similar`, { method: 'POST' }),
};
