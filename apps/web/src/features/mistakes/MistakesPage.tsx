import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import type { MistakeView, PaperQuestion, Topic } from '@hongbi/schema';
import {
  ArrowLeft,
  BookmarkCheck,
  Camera,
  Clock,
  FolderPlus,
  Plus,
  Search,
  Sparkles,
  Star,
  Trash2,
  Lightbulb,
  BookCopy,
  CheckCircle2,
  Pencil,
  Save,
  X,
  AlertCircle,
  AlertTriangle,
  Link2,
  Printer,
  Download,
  CheckCheck,
  ChevronDown,
  ExternalLink,
  Image as ImageIcon,
  Maximize2,
  Upload,
} from 'lucide-react';
import {
  api,
  isWeChatBrowser,
  triggerBlobDownload,
  WECHAT_DOWNLOAD_GUIDE,
  type RecognizeQuestionResponse,
  type SearchMode,
} from '@/lib/api';
import {
  extractClipboardImageFiles,
  prepareSingleQuestionPhoto,
  resolveAllowedMimeAsync,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import {
  formatDeduplicatedMistakeSource,
  getReviewReminder,
  matchTierBadgeClass,
  MISTAKE_IMAGE_MAX_BYTES,
  mistakesApi,
  resolveCorrectionImageMime,
  resolveCorrectionImageMimeAsync,
  reviewVerdictMeta,
  splitHighlightSegments,
} from '@/lib/mistakesApi';
import { StaleSessionError } from '@/lib/sessionChanges';
import { formatDateTime } from '@/lib/format';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { QuestionFigure } from '@/components/QuestionFigure';
import { SafeImage } from '@/components/SafeImage';
import {
  Badge,
  Button,
  Card,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { Checkbox, Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { IconButton } from '@/components/ui/icon-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { cn } from '@/components/ui/utils';
import {
  parseBoolParam,
  parseEnumParam,
  parseIdParam,
  parseSearchParam,
  patchSearchParams,
} from '@/lib/urlState';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import {
  MAX_HINT_IMAGES,
  MistakeHintChatModal,
  normalizeImageToJpeg,
  type HintImageAttachment,
  type HintTurn,
} from './MistakeHintChatModal';

function isSilentRequestError(err: unknown): boolean {
  if (err instanceof StaleSessionError) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'StaleSessionError') return true;
  }
  return false;
}

type MasteredFilter = 'all' | 'active' | 'mastered';
const MISTAKE_SEARCH_MODES: readonly SearchMode[] = ['keyword', 'hybrid', 'rerank'];
const MASTERED_FILTERS: readonly MasteredFilter[] = ['all', 'active', 'mastered'];

function downloadTextFile(filename: string, content: string): { ok: true } | { ok: false; error: string } {
  if (isWeChatBrowser()) {
    return { ok: false, error: WECHAT_DOWNLOAD_GUIDE };
  }
  try {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, filename);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || '下载失败，请稍后重试' };
  }
}

export function hasMistakeFigure(m: Pick<MistakeView, 'figureSvg' | 'figureImageKey'>): boolean {
  return Boolean(m.figureSvg || m.figureImageKey);
}

export function buildMistakeSourceHref(
  mistake: Pick<MistakeView, 'questionResultId' | 'source'>,
): string | null {
  const source = mistake.source;
  if (!source?.batchId || !source?.submissionId) return null;
  const params = new URLSearchParams();
  const resultId = source.questionResultId ?? mistake.questionResultId;
  if (resultId) params.set('resultId', resultId);
  if (source.page && Number.isInteger(source.page) && source.page >= 1) {
    params.set('page', String(source.page));
  }
  const qs = params.toString();
  return `/batches/${encodeURIComponent(source.batchId)}/submissions/${encodeURIComponent(source.submissionId)}${qs ? `?${qs}` : ''}`;
}

function buildWorksheetMarkdown(items: MistakeView[], includeAnswers: boolean): string {
  const lines = [
    `# 错题巩固练习卷（共 ${items.length} 题）`,
    '',
    ...items.flatMap((m, i) => [
      `## 第 ${i + 1} 题 · ${m.title}`,
      '',
      m.stemLatex,
      '',
      ...(includeAnswers
        ? [
            ...(m.studentWrongLatex ? [`> **原错解**：${m.studentWrongLatex}`, ''] : []),
            ...(m.analysisLatex ? [`**解析 / 复盘**：${m.analysisLatex}`, ''] : []),
          ]
        : ['> 答题留白：', '', '', '']),
    ]),
  ];
  return lines.join('\n');
}

export function buildWorksheetTex(items: MistakeView[], includeAnswers: boolean): string {
  const body = items
    .map((m) => {
      const blocks = [`\\item \\textbf{${m.title.replace(/([#$%&_{}])/g, '\\$1')}}\\\\[4pt]`, m.stemLatex];
      if (includeAnswers) {
        if (m.studentWrongLatex) blocks.push(`\\\\[4pt]\\textit{原错解：} ${m.studentWrongLatex}`);
        if (m.analysisLatex) blocks.push(`\\\\[4pt]\\textbf{解析：} ${m.analysisLatex}`);
      } else {
        blocks.push('\\\\[4.5cm]');
      }
      return blocks.join('\n');
    })
    .join('\n\n');
  return [
    '\\documentclass[11pt]{article}',
    '\\usepackage[UTF8]{ctex}',
    '\\usepackage{amsmath,amssymb,geometry}',
    '\\geometry{a4paper,margin=2cm}',
    '\\begin{document}',
    `\\section*{错题巩固练习卷（共 ${items.length} 题）}`,
    '\\begin{enumerate}',
    body,
    '\\end{enumerate}',
    '\\end{document}',
    '',
  ].join('\n');
}

function renderHighlightedText(text: string, terms?: readonly string[]) {
  const segments = splitHighlightSegments(text, terms);
  if (segments.length === 1 && !segments[0].hit) return text;
  return segments.map((seg, i) =>
    seg.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[#DBEAFE] px-0.5 text-[var(--ink-primary)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

/** 按 mistake.id 强隔离的详情子组件；正文编辑与收藏/专题元数据 PATCH 完全分离，互不覆盖草稿 */
function MistakeDetailPane({
  mistake,
  topics,
  onUpdated,
  onRequestDelete,
}: {
  mistake: MistakeView;
  topics: Topic[];
  onUpdated: (updated: MistakeView) => void;
  onRequestDelete: (m: MistakeView) => void;
}) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const activeIdRef = useRef(mistake.id);
  activeIdRef.current = mistake.id;

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(mistake.title);
  const [editStem, setEditStem] = useState(mistake.stemLatex);
  const [editWrong, setEditWrong] = useState(mistake.studentWrongLatex);
  const [editAnalysis, setEditAnalysis] = useState(mistake.analysisLatex);

  const [hintChatOpen, setHintChatOpen] = useState(false);
  const [hintTurns, setHintTurns] = useState<HintTurn[]>([]);
  const [hintInput, setHintInput] = useState('');
  const [hintImages, setHintImages] = useState<HintImageAttachment[]>([]);
  const [hintPending, setHintPending] = useState(false);
  const hintImagesRef = useRef<HintImageAttachment[]>(hintImages);
  hintImagesRef.current = hintImages;
  const hintAbortRef = useRef<AbortController | null>(null);
  const hintPendingRef = useRef(false);
  const hintSeqRef = useRef(0);
  const similarLock = useSubmitLock();
  const correctionLock = useSubmitLock();
  const recheckLock = useSubmitLock();
  const [candidates, setCandidates] = useState<PaperQuestion[] | null>(null);
  const [correctionAnswer, setCorrectionAnswer] = useState('');
  const [correctionNote, setCorrectionNote] = useState('');
  const [correctionImageFile, setCorrectionImageFile] = useState<File | null>(null);
  const [correctionImagePreview, setCorrectionImagePreview] = useState<string | null>(null);
  const [checkingIndex, setCheckingIndex] = useState<number | null>(null);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const correctionPhotoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (correctionImagePreview && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(correctionImagePreview);
      }
    };
  }, [correctionImagePreview]);

  const clearCorrectionImage = () => {
    if (correctionImagePreview && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(correctionImagePreview);
    }
    setCorrectionImageFile(null);
    setCorrectionImagePreview(null);
  };

  const applyCorrectionImage = (file: File) => {
    if (file.size === 0 || file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      push('订正图片不能为空且不能超过 30 MB', 'error');
      return;
    }
    if (correctionImagePreview && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(correctionImagePreview);
    }
    setCorrectionImageFile(file);
    setCorrectionImagePreview(
      typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null,
    );
  };

  const handleSelectCorrectionImage = (file: File | undefined) => {
    if (!file) return;
    if (resolveCorrectionImageMime(file)) {
      applyCorrectionImage(file);
      return;
    }
    void resolveCorrectionImageMimeAsync(file).then((mime) => {
      if (!mime) {
        push('手写订正图仅支持 JPEG、PNG 或 WebP 格式', 'error');
        return;
      }
      applyCorrectionImage(file);
    });
  };

  const abortActiveHint = () => {
    hintSeqRef.current += 1;
    hintPendingRef.current = false;
    if (hintAbortRef.current) {
      hintAbortRef.current.abort();
      hintAbortRef.current = null;
    }
    setHintPending(false);
  };

  useEffect(() => {
    return () => {
      hintSeqRef.current += 1;
      hintAbortRef.current?.abort();
      hintAbortRef.current = null;
    };
  }, []);

  // 仅用于保存标题/正文草稿的 mutation
  const saveBodyMutation = useMutation({
    mutationFn: (body: {
      title?: string;
      stemLatex?: string;
      studentWrongLatex?: string;
      analysisLatex?: string;
    }) => api.updateMistake(mistake.id, body),
    onSuccess: (updated) => {
      onUpdated(updated);
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      if (activeIdRef.current === updated.id) {
        setEditing(false);
        setEditTitle(updated.title);
        setEditStem(updated.stemLatex);
        setEditWrong(updated.studentWrongLatex);
        setEditAnalysis(updated.analysisLatex);
      }
      push('错题内容已保存', 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  // 独立用于收藏/专题/绑定题库原题的元数据 mutation，不关闭正文编辑器、不覆盖草稿
  const patchMetaMutation = useMutation({
    mutationFn: (body: {
      favorite?: boolean;
      mastered?: boolean;
      topicIds?: string[];
      paperQuestionId?: string | null;
      figureMode?: MistakeView['figureMode'];
    }) => api.updateMistake(mistake.id, body),
    onSuccess: (updated, vars) => {
      onUpdated(updated);
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      if (vars.paperQuestionId && activeIdRef.current === updated.id) {
        setCandidates(null);
        setEditStem(updated.stemLatex);
        setEditAnalysis(updated.analysisLatex);
        push('已归并绑定到题库原题，自动同步高保真 LaTeX 与配图', 'success');
      } else {
        push('已更新', 'success');
      }
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const indexMutation = useMutation({
    mutationFn: () => api.indexMistake(mistake.id),
    onSuccess: (res) => {
      onUpdated(res.mistake);
      if (activeIdRef.current !== mistake.id) return;
      setCandidates(res.candidates);
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push(`向量索引已刷新，找到 ${res.candidates.length} 道最相似题库原题`, 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const runHintRequest = async (vars: {
    level: 1 | 2 | 3;
    previousHints: string[];
    studentAttempt?: string;
    studentImages?: string[];
    rollbackImages?: HintImageAttachment[];
    history: { role: 'student' | 'tutor'; text: string }[];
  }) => {
    if (hintPendingRef.current) return;
    hintPendingRef.current = true;
    hintAbortRef.current?.abort();
    const controller = new AbortController();
    hintAbortRef.current = controller;
    const seq = ++hintSeqRef.current;
    const reqMistakeId = mistake.id;
    setHintPending(true);
    try {
      const res = await api.getMistakeHint(
        reqMistakeId,
        {
          level: vars.level,
          previousHints: vars.previousHints,
          studentAttempt: vars.studentAttempt,
          studentImages: vars.studentImages,
          history: vars.history,
        },
        { signal: controller.signal },
      );
      if (hintSeqRef.current !== seq || activeIdRef.current !== reqMistakeId) return;
      setHintTurns((prev) => [
        ...prev,
        {
          id: `tutor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'tutor',
          text: res.hint,
          level: res.level,
          aiGenerated: res.aiGenerated,
          stepStatus: res.stepStatus,
          nextPrompt: res.nextPrompt,
          fromAttempt: Boolean(vars.studentAttempt || vars.studentImages?.length),
        },
      ]);
    } catch (err) {
      if (hintSeqRef.current !== seq || activeIdRef.current !== reqMistakeId) return;
      if (isSilentRequestError(err)) return;
      const hadAttempt = Boolean(vars.studentAttempt || vars.studentImages?.length);
      if (hadAttempt) {
        setHintTurns((prev) => {
          const last = prev.at(-1);
          if (last?.role === 'student') return prev.slice(0, -1);
          return prev;
        });
        if (vars.studentAttempt) setHintInput((cur) => cur || vars.studentAttempt || '');
        if (vars.rollbackImages?.length) {
          setHintImages((cur) => (cur.length ? cur : vars.rollbackImages ?? []));
        }
      }
      push((err as Error).message || '获取辅导提示失败', 'error');
    } finally {
      if (hintAbortRef.current === controller) {
        hintAbortRef.current = null;
      }
      if (hintSeqRef.current === seq) {
        hintPendingRef.current = false;
        setHintPending(false);
      }
    }
  };

  const guidanceCount = hintTurns.filter((t) => t.role === 'tutor' && !t.fromAttempt).length;
  const latestTutorTurn = [...hintTurns].reverse().find((t) => t.role === 'tutor');
  const isSolvedInHint = latestTutorTurn?.stepStatus === 'solved';

  const serializeHistoryAndOlderHints = (turns: HintTurn[]) => {
    const windowStart = Math.max(0, turns.length - 16);
    const history = turns.slice(windowStart).map((t) => {
      if (t.role === 'student') {
        const imgPrefix = t.images?.length ? `[附草稿图片 ${t.images.length} 张]` : '';
        const text = [imgPrefix, t.text.trim()].filter(Boolean).join(' ').slice(0, 4000);
        return { role: 'student' as const, text: text || '[草稿图片]' };
      }
      return { role: 'tutor' as const, text: t.text.trim().slice(0, 4000) || '[辅导提示]' };
    });
    // 仅把滚出 16 轮 history 窗口外的更早导师提示放入 previousHints，彻底消除同内容双发
    const inHistoryTutor = new Set(history.filter((h) => h.role === 'tutor').map((h) => h.text));
    const previousHints = turns
      .slice(0, windowStart)
      .filter((t) => t.role === 'tutor')
      .map((t) => t.text.trim().slice(0, 4000))
      .filter((text) => Boolean(text) && !inHistoryTutor.has(text))
      .slice(-8);
    return { history, previousHints };
  };

  const requestNextHint = () => {
    if (hintPending || hintPendingRef.current) return;
    const nextLevel = Math.min(3, guidanceCount + 1) as 1 | 2 | 3;
    const { history, previousHints } = serializeHistoryAndOlderHints(hintTurns);
    void runHintRequest({
      level: nextLevel,
      previousHints,
      history,
    });
  };

  const handleAddHintImageFiles = async (files: File[]) => {
    const reqMistakeId = mistake.id;
    const imageFiles: File[] = [];
    for (const f of files) {
      if (f.type && f.type.startsWith('image/')) {
        imageFiles.push(f);
        continue;
      }
      const detected = await resolveAllowedMimeAsync(f);
      if (detected && detected !== 'application/pdf') {
        imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) {
      push('仅支持上传图片格式（JPG / PNG / WebP 等）', 'error');
      return;
    }
    const batch = imageFiles.slice(0, MAX_HINT_IMAGES);
    const exceededBatch = imageFiles.length > MAX_HINT_IMAGES;
    const converted: HintImageAttachment[] = [];
    for (const file of batch) {
      try {
        converted.push(await normalizeImageToJpeg(file));
      } catch (err) {
        if (activeIdRef.current === reqMistakeId) {
          push((err as Error).message || '图片处理失败', 'error');
        }
      }
    }
    if (activeIdRef.current !== reqMistakeId || converted.length === 0) return;
    const currentLen = hintImagesRef.current.length;
    setHintImages((prev) => {
      const remaining = Math.max(0, MAX_HINT_IMAGES - prev.length);
      if (remaining <= 0) return prev;
      return [...prev, ...converted.slice(0, remaining)];
    });
    if (exceededBatch || currentLen + converted.length > MAX_HINT_IMAGES) {
      push(`单次最多附 ${MAX_HINT_IMAGES} 张草稿图片，超出部分已忽略`, 'info');
    }
  };

  const submitHintAttempt = () => {
    const attempt = hintInput.trim().slice(0, 4000);
    const attached = hintImages;
    if ((!attempt && attached.length === 0) || hintPending || hintPendingRef.current) return;
    const { history, previousHints } = serializeHistoryAndOlderHints(hintTurns);
    const currentLevel = Math.max(1, Math.min(3, guidanceCount || 1)) as 1 | 2 | 3;
    setHintInput('');
    setHintImages([]);
    setHintTurns((prev) => [
      ...prev,
      {
        id: `student-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'student',
        text: attempt,
        images: attached.length ? attached : undefined,
      },
    ]);
    void runHintRequest({
      level: currentLevel,
      previousHints,
      studentAttempt: attempt || undefined,
      studentImages: attached.length ? attached.map((img) => img.base64) : undefined,
      rollbackImages: attached,
      history,
    });
  };

  const openHintChat = () => {
    setHintChatOpen(true);
    if (hintTurns.length === 0 && !hintPending) {
      requestNextHint();
    }
  };

  const closeHintChat = () => {
    abortActiveHint();
    setHintChatOpen(false);
  };

  const resetHintChat = () => {
    abortActiveHint();
    setHintTurns([]);
    setHintInput('');
    setHintImages([]);
  };

  const applyHintStepsToCorrection = () => {
    abortActiveHint();
    const steps = hintTurns
      .filter((t) => t.role === 'student')
      .map((t) => t.text.trim())
      .filter(Boolean)
      .join('\n');
    if (steps) {
      setCorrectionAnswer((prev) => (prev.trim() ? `${prev.trim()}\n${steps}` : steps));
      push('已将你的推导步骤填入订正框', 'success');
    } else {
      push('本轮以图片作答，请在下方订正框补充最终结论或要点', 'info');
    }
    setHintChatOpen(false);
  };

  const similarMutation = useMutation({
    mutationFn: () => api.generateSimilarPractice(mistake.id),
    onSuccess: (entry) => {
      if (activeIdRef.current === mistake.id) {
        onUpdated({ ...mistake, similarItems: [...(mistake.similarItems ?? []), entry] });
      }
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push('已生成同型变式练习并自动保存', 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => similarLock.release(),
  });

  const correctionMutation = useMutation({
    mutationFn: async () => {
      const trimmedAnswer = correctionAnswer.trim();
      const trimmedNote = correctionNote.trim() || undefined;
      if (correctionImageFile) {
        const prepared = await prepareSingleQuestionPhoto(correctionImageFile, {
          maxBytes: MISTAKE_IMAGE_MAX_BYTES,
          compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
        });
        return mistakesApi.addTeacherCorrectionWithImage(mistake.id, {
          answer: trimmedAnswer,
          ...(trimmedNote ? { note: trimmedNote } : {}),
          imageData: prepared.data,
          imageMime: prepared.mime,
        });
      }
      return api.addMistakeCorrection(mistake.id, {
        answer: trimmedAnswer,
        note: trimmedNote,
      });
    },
    onSuccess: (entry) => {
      if (activeIdRef.current === mistake.id) {
        setCorrectionAnswer('');
        setCorrectionNote('');
        clearCorrectionImage();
        onUpdated({ ...mistake, corrections: [...mistake.corrections, entry] });
      }
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'overview'] });
      push('订正记录已保存', 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => correctionLock.release(),
  });

  const submitAndCheckMutation = useMutation({
    mutationFn: async () => {
      const trimmedAnswer = correctionAnswer.trim();
      const trimmedNote = correctionNote.trim() || undefined;
      const prepared = correctionImageFile
        ? await prepareSingleQuestionPhoto(correctionImageFile, {
            maxBytes: MISTAKE_IMAGE_MAX_BYTES,
            compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
          })
        : undefined;
      return mistakesApi.checkMistakeCorrection(mistake.id, {
        answer: trimmedAnswer || undefined,
        note: trimmedNote,
        imageData: prepared?.data,
        imageMime: prepared?.mime,
        saveCorrection: true,
      });
    },
    onSuccess: (res) => {
      if (activeIdRef.current === mistake.id) {
        setCorrectionAnswer('');
        setCorrectionNote('');
        clearCorrectionImage();
        onUpdated({ ...res.mistake, matchMeta: mistake.matchMeta });
      }
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'overview'] });
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      push(`AI 复批完成：${verdictLabel}`, res.review.verdict === 'correct' ? 'success' : 'info');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => correctionLock.release(),
  });

  const recheckExistingMutation = useMutation({
    mutationFn: (index: number) =>
      mistakesApi.checkMistakeCorrection(mistake.id, { correctionIndex: index }),
    onMutate: (index) => {
      setCheckingIndex(index);
    },
    onSuccess: (res) => {
      if (activeIdRef.current === mistake.id) {
        onUpdated({ ...res.mistake, matchMeta: mistake.matchMeta });
      }
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      const verdictLabel = reviewVerdictMeta(res.review.verdict).label;
      push(`AI 复批完成：${verdictLabel}`, res.review.verdict === 'correct' ? 'success' : 'info');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => {
      setCheckingIndex(null);
      recheckLock.release();
    },
  });

  const handleSaveBody = () => {
    const patch: {
      title?: string;
      stemLatex?: string;
      studentWrongLatex?: string;
      analysisLatex?: string;
    } = {};
    if (!editTitle.trim() || !editStem.trim()) {
      push('标题和题干不能为空', 'error');
      return;
    }
    if (editTitle.trim() !== mistake.title) patch.title = editTitle.trim();
    if (editStem.trim() !== mistake.stemLatex) patch.stemLatex = editStem.trim();
    if (editWrong.trim() !== mistake.studentWrongLatex) patch.studentWrongLatex = editWrong.trim();
    if (editAnalysis.trim() !== mistake.analysisLatex) patch.analysisLatex = editAnalysis.trim();
    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    saveBodyMutation.mutate(patch);
  };

  const sourceHref = buildMistakeSourceHref(mistake);
  const sourceSummary = formatDeduplicatedMistakeSource(mistake.source);
  const canSubmitCorrection = Boolean(correctionAnswer.trim() || correctionImageFile);
  const correctionBusy =
    correctionLock.locked || correctionMutation.isPending || submitAndCheckMutation.isPending;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Card className="p-5 space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {editing ? (
              <Input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                aria-label="编辑错题标题"
                className="font-display text-base font-semibold"
              />
            ) : (
              <h2 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
                {mistake.title}
              </h2>
            )}
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono-data text-[11px] text-[var(--ink-muted)]">
              <span>收录于 {formatDateTime(mistake.createdAt)}</span>
              <span>· 订正 {mistake.corrections.length} 次</span>
              {mistake.paperQuestionId ? (
                <Badge tone="info">已关联题库原题</Badge>
              ) : (
                <Badge tone="neutral">独立错题</Badge>
              )}
              <Badge tone={mistake.embedding ? 'correct' : 'neutral'}>
                {mistake.embedding ? '已建向量索引' : '未建向量'}
              </Badge>
              <Badge tone={mistake.mastered ? 'correct' : 'review'}>
                {mistake.mastered ? '已掌握' : '待攻克'}
              </Badge>
              {hasMistakeFigure(mistake) && (
                <Badge tone="info">
                  <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                  含配图
                </Badge>
              )}
              {sourceHref && mistake.source && (
                <Link
                  to={sourceHref}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-sans font-medium text-[var(--verdict-info)] hover:border-[var(--verdict-info-border)] hover:bg-[var(--verdict-info-tint)]/60 transition-colors"
                  title={`跳回原批改答卷：${sourceSummary || mistake.source.batchId}${mistake.source.questionNo ? ` · 第 ${mistake.source.questionNo} 题` : ''}${mistake.source.page ? `（第 ${mistake.source.page} 页）` : ''}`}
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  <span>
                    查看原答卷
                    {sourceSummary ? ` · ${sourceSummary}` : ''}
                    {mistake.source.page ? `（P${mistake.source.page}）` : ''}
                  </span>
                </Link>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant={mistake.mastered ? 'secondary' : 'brand'}
              onClick={() => patchMetaMutation.mutate({ mastered: !mistake.mastered })}
            >
              <CheckCheck className="h-3.5 w-3.5" />
              {mistake.mastered ? '取消掌握' : '标为已掌握'}
            </Button>
            {editing ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>
                  <X className="h-3.5 w-3.5" />
                  取消
                </Button>
                <Button size="sm" variant="primary" loading={saveBodyMutation.isPending} onClick={handleSaveBody}>
                  <Save className="h-3.5 w-3.5" />
                  保存
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setEditTitle(mistake.title);
                  setEditStem(mistake.stemLatex);
                  setEditWrong(mistake.studentWrongLatex);
                  setEditAnalysis(mistake.analysisLatex);
                  setEditing(true);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                编辑
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => patchMetaMutation.mutate({ favorite: !mistake.favorite })}
            >
              <Star className={`h-3.5 w-3.5 ${mistake.favorite ? 'fill-amber-400 text-amber-500' : ''}`} />
              {mistake.favorite ? '已收藏' : '收藏'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label="删除错题"
              title="删除错题"
              className="text-[var(--verdict-wrong)]"
              onClick={() => onRequestDelete(mistake)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* 专题快速勾选 */}
        {topics.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[var(--ink-muted)]">专题：</span>
            {topics.map((t) => {
              const has = mistake.topicIds.includes(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    const next = has
                      ? mistake.topicIds.filter((id) => id !== t.id)
                      : [...mistake.topicIds, t.id];
                    patchMetaMutation.mutate({ topicIds: next });
                  }}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] cursor-pointer ${
                    has
                      ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand)]'
                      : 'border-[var(--border-default)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  {t.title}
                </button>
              );
            })}
          </div>
        )}

        {editing ? (
          <div className="space-y-2.5">
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">原题题干（LaTeX）*</label>
              <Textarea rows={4} value={editStem} onChange={(e) => setEditStem(e.target.value)} className="font-mono-data text-xs" />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">学生错解记录</label>
              <Textarea rows={2} value={editWrong} onChange={(e) => setEditWrong(e.target.value)} className="font-mono-data text-xs" />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">错因分析 / 解析</label>
              <Textarea rows={3} value={editAnalysis} onChange={(e) => setEditAnalysis(e.target.value)} className="font-mono-data text-xs" />
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 text-sm leading-relaxed">
              <MathText text={mistake.stemLatex} />
              {(mistake.figureImageKey || mistake.figureSvg) && (
                <div className="mt-2.5">
                  <QuestionFigure
                    imageUrl={mistake.figureImageKey ? api.mistakeFigureUrl(mistake.id) : null}
                    svg={mistake.figureSvg}
                    mode={mistake.figureMode}
                    onModeChange={(nextMode) => patchMetaMutation.mutate({ figureMode: nextMode })}
                  />
                </div>
              )}
            </div>

            {mistake.studentWrongLatex && (
              <div className="rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/55 p-3 text-xs space-y-1">
                <p className="font-semibold text-[var(--verdict-wrong)]">原卷错解</p>
                <MathText text={mistake.studentWrongLatex} />
              </div>
            )}

            {mistake.analysisLatex && (
              <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-xs space-y-1">
                <p className="font-semibold text-[var(--ink-secondary)]">解析与评语</p>
                <MathText text={mistake.analysisLatex} />
              </div>
            )}
          </div>
        )}

        {/* 工具栏：向量索引与相似原题匹配 / 启发提示 / 变式练习 */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            variant="secondary"
            loading={indexMutation.isPending}
            onClick={() => indexMutation.mutate()}
          >
            <Sparkles className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
            建立向量索引 &amp; 匹配题库原题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={openHintChat}
          >
            <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" />
            {hintTurns.length === 0 ? '防泄题提示' : `继续互动提示（${hintTurns.length} 条）`}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={similarMutation.isPending || similarLock.locked}
            disabled={similarMutation.isPending || similarLock.locked}
            onClick={() => similarLock.trigger(() => similarMutation.mutate())}
          >
            <BookCopy className="h-3.5 w-3.5 text-[var(--verdict-info)]" />
            生成同型变式题
          </Button>
        </div>

        {/* Top-3 相似题库原题候选（支持一键归并绑定） */}
        {candidates && (
          <div className="rounded-lg border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 p-3.5 text-xs space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--verdict-info)]">
                题库中最相似原题候选（Top {candidates.length}）
              </span>
              <button
                type="button"
                onClick={() => setCandidates(null)}
                className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {candidates.length === 0 ? (
              <p className="text-[var(--ink-muted)]">题库中暂无已建立向量索引的相似题目。</p>
            ) : (
              candidates.map((item, idx) => (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 rounded border border-[var(--border-default)] bg-white p-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono-data font-bold">第 {item.no} 题</span>
                      <Badge tone="info">最相似 #{idx + 1}</Badge>
                    </div>
                    <div className="line-clamp-3 text-[var(--ink-primary)]">
                      <MathText text={item.stemLatex} />
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={mistake.paperQuestionId === item.id}
                    loading={patchMetaMutation.isPending}
                    onClick={() => patchMetaMutation.mutate({ paperQuestionId: item.id })}
                  >
                    <Link2 className="h-3 w-3" />
                    {mistake.paperQuestionId === item.id ? '已绑定' : '归并绑定'}
                  </Button>
                </div>
              ))
            )}
          </div>
        )}

        {hintTurns.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-3.5 py-2.5 text-xs">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-[var(--verdict-review)]">防泄题互动辅导进行中</span>
                <Badge tone="info">{hintTurns.length} 条对话</Badge>
              </div>
              {latestTutorTurn && (
                <div className="line-clamp-1 text-[11px] text-[var(--ink-secondary)]">
                  <MathText text={latestTutorTurn.text} />
                </div>
              )}
            </div>
            <Button size="sm" variant="secondary" onClick={() => setHintChatOpen(true)}>
              <Maximize2 className="h-3.5 w-3.5" />
              全屏继续互动
            </Button>
          </div>
        )}

        <MistakeHintChatModal
          open={hintChatOpen}
          onClose={closeHintChat}
          mistake={mistake}
          turns={hintTurns}
          input={hintInput}
          onInputChange={setHintInput}
          images={hintImages}
          onAddImageFiles={handleAddHintImageFiles}
          onRemoveImage={(id) => setHintImages((prev) => prev.filter((img) => img.id !== id))}
          pending={hintPending}
          guidanceCount={guidanceCount}
          isSolved={isSolvedInHint}
          latestNextPrompt={latestTutorTurn?.nextPrompt ?? ''}
          onRequestHint={requestNextHint}
          onSubmitAttempt={submitHintAttempt}
          onStop={abortActiveHint}
          onReset={resetHintChat}
          onApplyToCorrection={applyHintStepsToCorrection}
        />

        {(mistake.similarItems?.length ?? 0) > 0 && (
          <div className="space-y-2.5">
            <p className="text-xs font-semibold text-[var(--verdict-info)]">
              已保存同型变式练习（{mistake.similarItems.length} 道）
            </p>
            {mistake.similarItems.map((sim, idx) => (
              <div
                key={`${sim.createdAt}-${idx}`}
                className="rounded-lg border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 p-3.5 text-xs space-y-2"
              >
                <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                  <span className="font-semibold text-[var(--verdict-info)]">变式练习 {idx + 1}</span>
                  <span className="font-mono-data">{formatDateTime(sim.createdAt)}</span>
                </div>
                <div className="text-sm text-[var(--ink-primary)]">
                  <MathText text={sim.stemLatex} />
                </div>
                {sim.answerLatex && (
                  <details className="rounded border border-[var(--border-default)] bg-white p-2">
                    <summary className="cursor-pointer font-medium text-[var(--verdict-correct)]">
                      查看参考答案与解析
                    </summary>
                    <div className="mt-1.5 space-y-1">
                      <p>
                        <strong>答案：</strong>
                        <MathText text={sim.answerLatex} />
                      </p>
                      {sim.analysisLatex && (
                        <p>
                          <strong>解析：</strong>
                          <MathText text={sim.analysisLatex} />
                        </p>
                      )}
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 订正记录与 AI 复批闭环 */}
      <Card className="p-5 space-y-3.5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
            订正历程（{mistake.corrections.length}）
          </h3>
          <span className="text-[11px] text-[var(--ink-muted)]">
            支持文字或手写拍照订正，AI 复批通过后可一键标为已掌握
          </span>
        </div>

        {mistake.corrections.length > 0 && (
          <ol className="space-y-2.5">
            {mistake.corrections.map((c, idx) => {
              const imgUrl = c.imageKey ? mistakesApi.teacherCorrectionImageUrl(mistake.id, idx) : null;
              const verdictUi = c.aiReview ? reviewVerdictMeta(c.aiReview.verdict) : null;
              return (
                <li
                  key={`${idx}-${c.createdAt}`}
                  className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/75 p-3.5 text-xs space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--verdict-correct)]">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      第 {idx + 1} 次订正
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono-data">{formatDateTime(c.createdAt)}</span>
                      {!c.aiReview && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-6 rounded-[4px] px-2 text-[11px]"
                          loading={checkingIndex === idx}
                          disabled={checkingIndex !== null || recheckLock.locked}
                          onClick={() => recheckLock.trigger(() => recheckExistingMutation.mutate(idx))}
                        >
                          <Sparkles className="h-3 w-3 text-[var(--brand)]" />
                          AI 复批
                        </Button>
                      )}
                    </div>
                  </div>

                  {c.answer && (
                    <div className="text-[var(--ink-primary)]">
                      <MathText text={c.answer} />
                    </div>
                  )}

                  {imgUrl && (
                    <div
                      onClick={() => setPreviewImageUrl(imgUrl)}
                      className="group inline-block overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] cursor-zoom-in"
                    >
                      <SafeImage
                        src={imgUrl}
                        alt={`第 ${idx + 1} 次订正手写图`}
                        compact
                        fallbackLabel="订正手写图加载失败"
                        fallbackClassName="min-w-[160px] rounded-none border-0"
                        className="max-h-44 w-auto max-w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                      />
                    </div>
                  )}

                  {c.note && <p className="text-[11px] text-[var(--ink-secondary)]">备注：{c.note}</p>}

                  {c.aiReview && verdictUi && (
                    <div className={cn('rounded-[6px] border p-3 space-y-2', verdictUi.cardClass)}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 text-[11px] font-semibold',
                              verdictUi.badgeClass,
                            )}
                          >
                            {verdictUi.label}
                          </span>
                          <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                            AI 复批 · {formatDateTime(c.aiReview.checkedAt)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {c.aiReview.suggestMastered && !mistake.mastered && (
                            <Button
                              size="sm"
                              variant="brand"
                              className="h-7 rounded-[4px] px-2.5 text-[11px]"
                              loading={patchMetaMutation.isPending}
                              onClick={() => patchMetaMutation.mutate({ mastered: true })}
                            >
                              <CheckCheck className="h-3 w-3" />
                              标为已掌握
                            </Button>
                          )}
                          <button
                            type="button"
                            disabled={checkingIndex !== null || recheckLock.locked}
                            onClick={() => recheckLock.trigger(() => recheckExistingMutation.mutate(idx))}
                            className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer disabled:opacity-50"
                          >
                            {checkingIndex === idx ? '复批中…' : '重新复批'}
                          </button>
                        </div>
                      </div>

                      <div className="text-xs leading-relaxed text-[var(--ink-primary)]">
                        <MathText text={c.aiReview.summary} />
                      </div>

                      {c.aiReview.missingPoints.length > 0 && (
                        <div className="space-y-1 pt-0.5">
                          <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                            遗漏 / 待改进要点：
                          </p>
                          <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--ink-secondary)]">
                            {c.aiReview.missingPoints.map((pt, ptIdx) => (
                              <li key={ptIdx}>
                                <MathText text={pt} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        <div className="space-y-2.5">
          <Textarea
            rows={3}
            value={correctionAnswer}
            disabled={correctionBusy}
            onChange={(e) => setCorrectionAnswer(e.target.value)}
            placeholder="记录正确解题过程或订正答案（支持 LaTeX 公式，也可直接附手写订正图）…"
          />

          <input
            ref={correctionPhotoInputRef}
            type="file"
            accept="image/*"
            aria-label="上传手写订正图"
            className="hidden"
            onChange={(e) => {
              void handleSelectCorrectionImage(e.target.files?.[0]);
              e.target.value = '';
            }}
          />

          {correctionImageFile && (
            <div className="relative inline-flex max-w-full items-center gap-2.5 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-2 pr-8">
              {correctionImagePreview ? (
                <img
                  src={correctionImagePreview}
                  alt="待提交手写订正图预览"
                  className="h-12 w-12 shrink-0 rounded-[4px] border border-[var(--border-default)] object-cover"
                />
              ) : (
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[4px] bg-[var(--bg-canvas)] text-[var(--ink-muted)]">
                  <Camera className="h-4 w-4" />
                </div>
              )}
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-[var(--ink-primary)]">
                  {correctionImageFile.name}
                </p>
                <p className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                  {(correctionImageFile.size / 1024).toFixed(0)} KB
                </p>
              </div>
              <button
                type="button"
                aria-label="移除手写订正图"
                disabled={correctionBusy}
                onClick={clearCorrectionImage}
                className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={correctionNote}
              disabled={correctionBusy}
              onChange={(e) => setCorrectionNote(e.target.value)}
              placeholder="错因复盘备注（可选）"
              className="h-8 min-w-[160px] flex-1 text-xs"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={correctionBusy}
              onClick={() => correctionPhotoInputRef.current?.click()}
            >
              <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
              附手写订正图
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!canSubmitCorrection || correctionBusy}
              loading={correctionMutation.isPending}
              onClick={() => correctionLock.trigger(() => correctionMutation.mutate())}
            >
              仅保存订正
            </Button>
            <Button
              size="sm"
              variant="brand"
              disabled={!canSubmitCorrection || correctionBusy}
              loading={submitAndCheckMutation.isPending}
              onClick={() => correctionLock.trigger(() => submitAndCheckMutation.mutate())}
            >
              <Sparkles className="h-3.5 w-3.5" />
              提交并 AI 复批
            </Button>
          </div>
        </div>
      </Card>

      <ModalDialog
        open={Boolean(previewImageUrl)}
        onOpenChange={(open) => {
          if (!open) setPreviewImageUrl(null);
        }}
        title="手写订正图预览"
      >
        {previewImageUrl && (
          <SafeImage
            src={previewImageUrl}
            alt="手写订正大图"
            fallbackLabel="手写订正图加载失败"
            className="mx-auto max-h-[70dvh] w-auto max-w-full rounded-[4px] object-contain"
          />
        )}
      </ModalDialog>
    </div>
  );
}

export function MistakesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const rawTopicId = parseIdParam(searchParams.get('topic'));
  const favoriteOnly = parseBoolParam(searchParams.get('fav'));
  const masteredFilter = parseEnumParam(searchParams.get('mastered'), MASTERED_FILTERS, 'all');
  const searchMode = parseEnumParam(searchParams.get('mode'), MISTAKE_SEARCH_MODES, 'keyword');
  const urlQuery = parseSearchParam(searchParams.get('q'));
  const urlMistakeId = parseIdParam(searchParams.get('id'));
  const keywordFilter = urlQuery.trim();
  const [queryInput, setQueryInput] = useState(urlQuery);
  const [hybridResults, setHybridResults] = useState<MistakeView[] | null>(null);
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: MistakeView[];
  } | null>(null);
  const [searchDragOver, setSearchDragOver] = useState(false);
  const [selectedMistakeId, setSelectedMistakeId] = useState<string | null>(() => urlMistakeId);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>(() => (urlMistakeId ? 'detail' : 'list'));
  const [deepLinkFlashId, setDeepLinkFlashId] = useState<string | null>(null);
  const prefersReducedMotion = useReducedMotion();
  const listScrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const pendingDeepLinkIdRef = useRef<string | null>(urlMistakeId);
  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const prevUrlIdRef = useRef<string | null>(urlMistakeId);

  const resetFocusAndScroll = () => {
    pendingDeepLinkIdRef.current = null;
    setSelectedMistakeId(null);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  };

  useEffect(() => {
    setQueryInput(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    if (urlMistakeId && urlMistakeId !== prevUrlIdRef.current) {
      setSelectedMistakeId(urlMistakeId);
      setNarrowPane('detail');
      pendingDeepLinkIdRef.current = urlMistakeId;
    }
    prevUrlIdRef.current = urlMistakeId;
  }, [urlMistakeId]);

  const setSelectedTopicId = (next: string | null) => {
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, { topic: next, id: null });
  };
  const setFavoriteOnly = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(favoriteOnly) : next;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, { fav: resolved ? '1' : null, id: null });
  };
  const setMasteredFilter = (next: MasteredFilter) => {
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, { mastered: next === 'all' ? null : next, id: null });
  };
  const setSearchMode = (next: SearchMode) => {
    setImageSearchState(null);
    setHybridResults(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, { mode: next === 'keyword' ? null : next, id: null });
  };
  const setKeywordFilter = (next: string) => {
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, { q: next.trim() || null, id: null });
  };
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState<string>();
  const bulkDeleteLock = useSubmitLock();
  const [printOpen, setPrintOpen] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);
  const [bulkTopicId, setBulkTopicId] = useState('');

  // 弹窗状态
  const [newMistakeOpen, setNewMistakeOpen] = useState(false);
  const [newMistakeMode, setNewMistakeMode] = useState<'photo' | 'manual'>('photo');
  const [mTitle, setMTitle] = useState('');
  const [mStem, setMStem] = useState('');
  const [mAnalysis, setMAnalysis] = useState('');
  const [mTopicId, setMTopicId] = useState('');
  const [mLinkedPaperQuestionId, setMLinkedPaperQuestionId] = useState<string | null>(null);
  const [mRecognized, setMRecognized] = useState<RecognizeQuestionResponse | null>(null);
  const [mKeepFigure, setMKeepFigure] = useState(true);
  const [mPhotoDragOver, setMPhotoDragOver] = useState(false);
  const [newMistakeFieldErrors, setNewMistakeFieldErrors] = useState<{ title?: string; stem?: string }>({});
  const [newMistakeFormError, setNewMistakeFormError] = useState<string>();
  const newMistakeLock = useSubmitLock();
  const newMistakePhotoInputRef = useRef<HTMLInputElement>(null);

  const [newTopicOpen, setNewTopicOpen] = useState(false);
  const [tTitle, setTTitle] = useState('');
  const [newTopicFieldError, setNewTopicFieldError] = useState<string>();
  const [newTopicFormError, setNewTopicFormError] = useState<string>();
  const newTopicLock = useSubmitLock();

  const [renameTopic, setRenameTopic] = useState<Topic | null>(null);
  const [renameTopicText, setRenameTopicText] = useState('');
  const [renameTopicFieldError, setRenameTopicFieldError] = useState<string>();
  const [renameTopicFormError, setRenameTopicFormError] = useState<string>();
  const renameTopicLock = useSubmitLock();

  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'mistake'; item: MistakeView } | { kind: 'topic'; item: Topic } | null
  >(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const topicsQuery = useQuery({ queryKey: ['topics'], queryFn: api.listTopics });
  const topics = topicsQuery.data ?? [];
  const selectedTopicId =
    rawTopicId && (!topicsQuery.isSuccess || topics.some((t) => t.id === rawTopicId))
      ? rawTopicId
      : null;

  useEffect(() => {
    if (topicsQuery.isSuccess && rawTopicId && !topics.some((t) => t.id === rawTopicId)) {
      patchSearchParams(setSearchParams, { topic: null });
    }
  }, [topicsQuery.isSuccess, rawTopicId, topics, setSearchParams]);

  const masteredParam =
    masteredFilter === 'active' ? false : masteredFilter === 'mastered' ? true : undefined;

  // 独立轻量总览查询：始终展示错题本真实总览统计，切换语义模式或筛选时不再归零
  const overviewQuery = useQuery({
    queryKey: ['mistakes', 'overview'],
    queryFn: () => api.listMistakes({}),
    staleTime: 30_000,
  });

  const mistakesQuery = useQuery({
    queryKey: [
      'mistakes',
      'list',
      { topicId: selectedTopicId, favorite: favoriteOnly, mastered: masteredParam, q: keywordFilter },
    ],
    queryFn: () =>
      api.listMistakes({
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        mastered: masteredParam,
        q: keywordFilter || undefined,
      }),
    enabled: searchMode === 'keyword',
  });

  // 智能语义 / AI 精排由用户显式点击提交触发
  const hybridSearchMutation = useMutation({
    mutationFn: () =>
      api.searchMistakes({
        q: queryInput.trim(),
        mode: searchMode,
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        mastered: masteredParam,
        limit: 40,
      }),
    onSuccess: (rows) => {
      setImageSearchState(null);
      setHybridResults(rows);
      resetFocusAndScroll();
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const imageSearchMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file, {
        maxBytes: MISTAKE_IMAGE_MAX_BYTES,
        compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
      });
      return mistakesApi.searchMistakesByImage({
        imageData: prepared.data,
        imageMime: prepared.mime,
        limit: 20,
      });
    },
    onSuccess: (res) => {
      setImageSearchState(res);
      resetFocusAndScroll();
      push(
        res.items.length > 0
          ? `拍照识别完成，找到 ${res.items.length} 道同类错题`
          : '已识别题目，错题本中暂无高度匹配的同类题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message || '拍照识别失败，请重试', 'error');
    },
  });

  const bulkMutation = useMutation({
    mutationFn: (body: Parameters<typeof api.bulkMistakes>[0]) => api.bulkMistakes(body),
    onSuccess: (res, vars) => {
      setBulkDeleteOpen(false);
      setBulkDeleteError(undefined);
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of vars.ids) next.delete(id);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'overview'] });
      if (vars.action === 'delete') {
        setHybridResults((prev) => (prev ? prev.filter((m) => !vars.ids.includes(m.id)) : prev));
        setImageSearchState((prev) =>
          prev ? { ...prev, items: prev.items.filter((m) => !vars.ids.includes(m.id)) } : prev,
        );
      }
      push(`已批量更新 ${res.updated} 道错题`, 'success');
    },
    onError: (err, vars) => {
      if (vars.action === 'delete') setBulkDeleteError((err as Error).message);
      else push((err as Error).message, 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (vars.action === 'delete') bulkDeleteLock.release();
    },
  });

  const list: MistakeView[] = useMemo(() => {
    if (imageSearchState) return imageSearchState.items;
    if (searchMode !== 'keyword') return hybridResults ?? [];
    return mistakesQuery.data ?? [];
  }, [imageSearchState, searchMode, hybridResults, mistakesQuery.data]);

  // 严格与实际渲染出来的列表行一致：搜索加载中、报错或尚未触发语义查询时，渲染列表为空，批量栏同步隐藏，绝不操作任何不可见项
  const isListLoading = imageSearchMutation.isPending
    ? true
    : imageSearchState
      ? false
      : searchMode !== 'keyword'
        ? hybridSearchMutation.isPending
        : mistakesQuery.isLoading;
  const isListError = !imageSearchState && searchMode === 'keyword' && mistakesQuery.isError;
  const isAwaitingSemanticQuery =
    !imageSearchState &&
    searchMode !== 'keyword' &&
    hybridResults === null &&
    !hybridSearchMutation.isPending &&
    !imageSearchMutation.isPending;

  const renderedList: MistakeView[] = useMemo(
    () => (isListLoading || isListError || isAwaitingSemanticQuery ? [] : list),
    [isListLoading, isListError, isAwaitingSemanticQuery, list],
  );

  const overviewRows = useMemo(() => {
    if (overviewQuery.data) return overviewQuery.data;
    if (!imageSearchState && searchMode === 'keyword' && !selectedTopicId && !favoriteOnly && masteredFilter === 'all' && !keywordFilter) {
      return renderedList;
    }
    return [];
  }, [
    overviewQuery.data,
    imageSearchState,
    searchMode,
    selectedTopicId,
    favoriteOnly,
    masteredFilter,
    keywordFilter,
    renderedList,
  ]);
  const overviewTotal = overviewRows.length;
  const overviewActive = overviewRows.filter((m) => !m.mastered).length;
  const overviewMastered = overviewRows.filter((m) => m.mastered).length;
  const isFilteredOrSearched = Boolean(
    imageSearchState ||
      keywordFilter ||
      (searchMode !== 'keyword' && hybridResults !== null) ||
      selectedTopicId ||
      favoriteOnly ||
      masteredFilter !== 'all',
  );

  const visibleCheckedIds = useMemo(
    () => renderedList.filter((m) => checkedIds.has(m.id)).map((m) => m.id),
    [renderedList, checkedIds],
  );
  const allVisibleChecked = renderedList.length > 0 && visibleCheckedIds.length === renderedList.length;
  const toggleSelectAllVisible = (checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const m of renderedList) {
        if (checked) next.add(m.id);
        else next.delete(m.id);
      }
      return next;
    });
  };

  // 当练习卷预览打开时标记 body 类名，配合 @media print 仅在练习卷打印时隐藏 #root，不影响普通页面打印
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (printOpen) document.body.classList.add('hb-printing-worksheet');
    else document.body.classList.remove('hb-printing-worksheet');
    return () => {
      document.body.classList.remove('hb-printing-worksheet');
    };
  }, [printOpen]);

  // 加载或切模式导致可见勾选项清零时自动关闭批量删除确认框
  useEffect(() => {
    if (visibleCheckedIds.length === 0 && bulkDeleteOpen) setBulkDeleteOpen(false);
  }, [visibleCheckedIds.length, bulkDeleteOpen]);

  const worksheetItems = useMemo(() => {
    if (visibleCheckedIds.length > 0) {
      const set = new Set(visibleCheckedIds);
      return renderedList.filter((m) => set.has(m.id));
    }
    return renderedList;
  }, [visibleCheckedIds, renderedList]);

  // 详情区严格与当前实际渲染列表 renderedList 同步，绝不出现左空/加载中而右栏滞留旧错题
  const selected = useMemo(
    () => renderedList.find((m) => m.id === selectedMistakeId) ?? renderedList[0] ?? null,
    [renderedList, selectedMistakeId],
  );

  // 通过 /mistakes?id=<mistakeId> 深链进入且目标错题渲染到列表后，自动平滑滚入视野并短暂高亮脉冲
  useEffect(() => {
    const targetId = pendingDeepLinkIdRef.current;
    if (!targetId) return;
    if (!renderedList.some((m) => m.id === targetId)) return;
    const el = itemRefs.current.get(targetId);
    if (!el) return;
    pendingDeepLinkIdRef.current = null;
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior });
    }
    if (!prefersReducedMotion) {
      setDeepLinkFlashId(targetId);
    }
  }, [renderedList, prefersReducedMotion, urlMistakeId]);

  useEffect(() => {
    if (!deepLinkFlashId) return;
    const timer = window.setTimeout(() => {
      setDeepLinkFlashId((cur) => (cur === deepLinkFlashId ? null : cur));
    }, 700);
    return () => window.clearTimeout(timer);
  }, [deepLinkFlashId]);

  const createTopicMutation = useMutation({
    mutationFn: (title: string) => api.createTopic(title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setNewTopicOpen(false);
      setTTitle('');
      setNewTopicFieldError(undefined);
      setNewTopicFormError(undefined);
      push('专题已创建', 'success');
    },
    onError: (err) => setNewTopicFormError((err as Error).message),
    onSettled: () => newTopicLock.release(),
  });

  const renameTopicMutation = useMutation({
    mutationFn: (vars: { id: string; title: string }) => api.updateTopic(vars.id, vars.title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setRenameTopic(null);
      setRenameTopicText('');
      setRenameTopicFieldError(undefined);
      setRenameTopicFormError(undefined);
      push('专题名称已更新', 'success');
    },
    onError: (err) => setRenameTopicFormError((err as Error).message),
    onSettled: () => renameTopicLock.release(),
  });

  const deleteTopicMutation = useMutation({
    mutationFn: (id: string) => api.deleteTopic(id),
    onSuccess: (_, id) => {
      if (selectedTopicId === id) setSelectedTopicId(null);
      setHybridResults((prev) =>
        prev ? prev.map((m) => ({ ...m, topicIds: m.topicIds.filter((tid) => tid !== id) })) : prev,
      );
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push('专题已删除', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const resetNewMistakeDraft = () => {
    setMTitle('');
    setMStem('');
    setMAnalysis('');
    setMLinkedPaperQuestionId(null);
    setMRecognized(null);
    setMKeepFigure(true);
    setNewMistakeFieldErrors({});
    setNewMistakeFormError(undefined);
  };

  const recognizeNewMistakeMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      return api.recognizeQuestion({ image: prepared, checkDuplicates: true });
    },
    onSuccess: (res) => {
      setMRecognized(res);
      setMTitle(res.question.title);
      const opts = res.question.optionsJson.length ? `\n${res.question.optionsJson.join('\n')}` : '';
      setMStem(`${res.question.stemLatex}${opts}`);
      const analysisParts = [
        res.question.answerLatex ? `参考答案：${res.question.answerLatex}` : '',
        res.question.analysisLatex,
      ].filter(Boolean);
      setMAnalysis(analysisParts.join('\n\n'));
      setMKeepFigure(Boolean(res.croppedFigure));
      setMLinkedPaperQuestionId(null);
      setNewMistakeFieldErrors({});
      setNewMistakeFormError(undefined);
    },
    onError: (err) => setNewMistakeFormError((err as Error).message),
  });

  const handleNewMistakePhotoFile = (file: File | undefined) => {
    if (!file || recognizeNewMistakeMutation.isPending) return;
    setNewMistakeMode('photo');
    setNewMistakeFormError(undefined);
    recognizeNewMistakeMutation.mutate(file);
  };

  // 「录入新错题」弹窗打开期间支持 Ctrl/⌘+V 直接粘贴单题截图并自动切到拍照识别模式
  useEffect(() => {
    if (!newMistakeOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      if (recognizeNewMistakeMutation.isPending || newMistakeLock.lockedRef.current) return;
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleNewMistakePhotoFile(imgs[0]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  const createMistakeMutation = useMutation({
    mutationFn: (vars: {
      title: string;
      stemLatex: string;
      analysisLatex?: string;
      topicIds: string[];
      paperQuestionId?: string | null;
      figureImage?: { mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string } | null;
    }) =>
      api.createMistake({
        title: vars.title,
        stemLatex: vars.stemLatex,
        ...(vars.analysisLatex ? { analysisLatex: vars.analysisLatex } : {}),
        topicIds: vars.topicIds,
        ...(vars.paperQuestionId ? { paperQuestionId: vars.paperQuestionId } : {}),
        ...(vars.figureImage ? { figureImage: vars.figureImage } : {}),
        favorite: false,
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'overview'] });
      setNewMistakeOpen(false);
      resetNewMistakeDraft();
      setSearchMode('keyword');
      setSelectedMistakeId(created.id);
      setNarrowPane('detail');
      push('已录入新错题', 'success');
    },
    onError: (err) => setNewMistakeFormError((err as Error).message),
    onSettled: () => newMistakeLock.release(),
  });

  const deleteMistakeMutation = useMutation({
    mutationFn: (id: string) => api.deleteMistake(id),
    onSuccess: (_, id) => {
      if (selectedMistakeId === id) setSelectedMistakeId(null);
      setHybridResults((prev) => (prev ? prev.filter((m) => m.id !== id) : prev));
      setImageSearchState((prev) =>
        prev ? { ...prev, items: prev.items.filter((m) => m.id !== id) } : prev,
      );
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'overview'] });
      push('错题已删除', 'info');
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const effectiveNarrowPane = selected ? narrowPane : 'list';

  const onSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    setKeywordFilter(trimmed);
    if (searchMode !== 'keyword') {
      if (!trimmed) return;
      hybridSearchMutation.mutate();
    }
  };

  return (
    <div className="print-flow flex h-full overflow-hidden" data-narrow-pane={effectiveNarrowPane}>
      {/* 左栏：宽屏固定 w-84，窄屏（<1024px）全宽展示并在选中详情时收起 */}
      <aside
        data-slot="mistakes-list-pane"
        className={cn(
          'print-flow w-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] lg:w-84',
          effectiveNarrowPane === 'detail' ? 'hidden lg:flex' : 'flex',
        )}
      >
        <div className="space-y-1 border-b border-[var(--border-default)] px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="font-display text-base font-semibold">错题本</h1>
            <div className="no-print flex shrink-0 items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                title="生成可打印错题练习卷"
                disabled={worksheetItems.length === 0}
                onClick={() => setPrintOpen(true)}
              >
                <Printer className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                title="新建专题"
                onClick={() => {
                  setNewTopicFieldError(undefined);
                  setNewTopicFormError(undefined);
                  setNewTopicOpen(true);
                }}
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="whitespace-nowrap"
                onClick={() => {
                  setNewMistakeFieldErrors({});
                  setNewMistakeFormError(undefined);
                  setNewMistakeOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                录入
              </Button>
            </div>
          </div>
          <p className="font-mono-data text-[11px] text-[var(--ink-muted)]">
            共 {overviewTotal} 题 · 待攻克 {overviewActive} · 已掌握 {overviewMastered}
            {isFilteredOrSearched && (
              <span className="ml-1.5 font-sans font-medium text-[var(--brand)]">
                · 命中 {renderedList.length} 题
              </span>
            )}
          </p>
        </div>

        <div className="border-b border-[var(--border-default)] p-3 space-y-2.5">
          <SegmentedControl
            aria-label="错题检索模式"
            size="xs"
            fullWidth
            value={searchMode}
            onValueChange={setSearchMode}
            options={[
              { value: 'keyword', label: '关键词' },
              {
                value: 'hybrid',
                label: (
                  <span className="inline-flex items-center gap-0.5">
                    <Sparkles className="h-3 w-3" />
                    智能语义
                  </span>
                ),
              },
              { value: 'rerank', label: 'AI 精排' },
            ]}
          />

          <form
            onSubmit={onSearchSubmit}
            onDragOver={(e) => {
              e.preventDefault();
              setSearchDragOver(true);
            }}
            onDragLeave={() => setSearchDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setSearchDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) imageSearchMutation.mutate(file);
            }}
            className={cn(
              'flex gap-1.5 rounded-[4px] transition-colors',
              searchDragOver && 'ring-2 ring-[var(--brand)]/40 bg-[var(--brand-tint)]/30',
            )}
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder={
                  searchMode === 'keyword'
                    ? '搜索标题或题干…'
                    : searchMode === 'rerank'
                      ? '输入题意，由聊天模型语义精排…'
                      : '本地免配置向量 + 中文模糊检索…'
                }
                className="h-8 pl-8 pr-7 text-xs"
              />
              {queryInput && (
                <button
                  type="button"
                  aria-label="清空错题搜索"
                  onClick={() => {
                    setQueryInput('');
                    setKeywordFilter('');
                    setImageSearchState(null);
                    if (searchMode !== 'keyword') setHybridResults(null);
                    resetFocusAndScroll();
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <input
              ref={imageSearchInputRef}
              type="file"
              accept="image/*"
              aria-label="上传拍照搜题图片"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) imageSearchMutation.mutate(file);
                e.target.value = '';
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              type="button"
              aria-label="拍照搜题"
              title="拍照识别找同类错题"
              loading={imageSearchMutation.isPending}
              disabled={imageSearchMutation.isPending}
              onClick={() => imageSearchInputRef.current?.click()}
              className="px-2"
            >
              <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
            </Button>
            <Button
              size="sm"
              variant="secondary"
              type="submit"
              loading={hybridSearchMutation.isPending}
            >
              查
            </Button>
          </form>

          {/* 掌握状态筛选（统一 SegmentedControl 滑块） */}
          <SegmentedControl
            aria-label="掌握状态筛选"
            size="xs"
            fullWidth
            value={masteredFilter}
            onValueChange={setMasteredFilter}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'active', label: '待攻克' },
              { value: 'mastered', label: '已掌握' },
            ]}
          />

          {/* 专题与收藏筛选（统一深墨/纸面克制色调，专题操作悬停显露不显杂乱） */}
          <div className="flex flex-wrap gap-1 pt-0.5">
            <button
              type="button"
              onClick={() => {
                setImageSearchState(null);
                resetFocusAndScroll();
                patchSearchParams(setSearchParams, { topic: null, fav: null, id: null });
              }}
              className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer ${
                !selectedTopicId && !favoriteOnly
                  ? 'bg-[var(--ink-primary)] text-white'
                  : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
              }`}
            >
              全部
            </button>
            <button
              type="button"
              onClick={() => setFavoriteOnly((v) => !v)}
              className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer ${
                favoriteOnly
                  ? 'bg-[var(--ink-primary)] text-white'
                  : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
              }`}
            >
              ★ 收藏
            </button>
            {topics.map((t) => (
              <span
                key={t.id}
                className={`group inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] transition-colors ${
                  selectedTopicId === t.id
                    ? 'bg-[var(--ink-primary)] text-white'
                    : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedTopicId(selectedTopicId === t.id ? null : t.id)}
                  className="cursor-pointer"
                >
                  {t.title}
                </button>
                <button
                  type="button"
                  aria-label={`重命名专题 ${t.title}`}
                  onClick={() => {
                    setRenameTopic(t);
                    setRenameTopicText(t.title);
                    setRenameTopicFieldError(undefined);
                    setRenameTopicFormError(undefined);
                  }}
                  className="opacity-0 transition-opacity group-hover:opacity-80 group-focus-within:opacity-80 hover:!opacity-100 cursor-pointer"
                >
                  <Pencil className="h-2.5 w-2.5" />
                </button>
                <button
                  type="button"
                  aria-label={`删除专题 ${t.title}`}
                  onClick={() => {
                    setDeleteError(undefined);
                    setDeleteTarget({ kind: 'topic', item: t });
                  }}
                  className="opacity-0 transition-opacity group-hover:opacity-80 group-focus-within:opacity-80 hover:!opacity-100 cursor-pointer"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>

        {/* 列表全选条 */}
        {renderedList.length > 0 && (
          <div className="no-print flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/60 px-3 py-1.5 text-[11px] text-[var(--ink-secondary)]">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <Checkbox
                checked={allVisibleChecked}
                aria-label="全选当前列表"
                onCheckedChange={(v) => toggleSelectAllVisible(Boolean(v))}
              />
              <span>全选（{renderedList.length}）</span>
            </label>
            {visibleCheckedIds.length > 0 && (
              <button
                type="button"
                onClick={() => toggleSelectAllVisible(false)}
                className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                清空已选（{visibleCheckedIds.length}）
              </button>
            )}
          </div>
        )}

        {/* 拍照搜题识别结果横幅 */}
        {imageSearchState && (
          <div className="no-print flex items-start justify-between gap-2 border-b border-[var(--brand)]/25 bg-[var(--brand-tint)]/65 px-3 py-2 text-[11px]">
            <div className="min-w-0 flex-1 text-[var(--ink-primary)]">
              <span className="font-semibold text-[var(--brand)]">拍照识别：</span>
              <span>「{imageSearchState.extractedSummary}」</span>
              <span className="ml-1 font-mono-data text-[var(--ink-secondary)]">
                · 命中 {imageSearchState.items.length} 道同类错题
              </span>
            </div>
            <button
              type="button"
              aria-label="清除拍照搜题结果"
              onClick={() => {
                setImageSearchState(null);
                resetFocusAndScroll();
              }}
              className="shrink-0 rounded-[4px] p-0.5 text-[var(--ink-muted)] hover:bg-black/5 hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 错题列表（柔和画布底衬托独立白纸错题卡，青瓷蓝选中态） */}
        <div
          ref={listScrollRef}
          className="print-flow flex-1 overflow-y-auto bg-[var(--bg-canvas)]/65 p-2.5 space-y-2"
        >
          {isAwaitingSemanticQuery ? (
            <p className="p-6 text-center text-xs text-[var(--ink-muted)]">
              输入错题描述、公式片段或考点并点击「查」即可检索（内置本地向量，无需额外配置）。
            </p>
          ) : isListLoading ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              {imageSearchMutation.isPending ? '正在拍照识别并检索同类错题…' : '加载中…'}
            </div>
          ) : isListError ? (
            <div className="p-4 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
              <p className="flex items-center justify-center gap-1 font-medium">
                <AlertCircle className="h-3.5 w-3.5" />
                加载失败
              </p>
              <p>{(mistakesQuery.error as Error).message}</p>
              <Button size="sm" variant="secondary" onClick={() => void mistakesQuery.refetch()}>
                重试
              </Button>
            </div>
          ) : renderedList.length === 0 ? (
            <p className="p-6 text-center text-xs text-[var(--ink-muted)]">暂无符合条件的错题。</p>
          ) : (
            <ul aria-label="错题列表" className="space-y-2">
              {renderedList.map((m) => {
                const active = m.id === selected?.id;
                const checked = checkedIds.has(m.id);
                const titleId = `mistake-title-${m.id}`;
                const sourceLabel = formatDeduplicatedMistakeSource(m.source);
                const reviewReminder = getReviewReminder(m);
                const matchedTerms = m.matchMeta?.matchedTerms;
                return (
                  <li
                    key={m.id}
                    ref={(node) => {
                      if (node) itemRefs.current.set(m.id, node);
                      else itemRefs.current.delete(m.id);
                    }}
                    data-mistake-id={m.id}
                    data-deeplink-flash={deepLinkFlashId === m.id ? 'true' : undefined}
                    onClick={() => {
                      setSelectedMistakeId(m.id);
                      setNarrowPane('detail');
                    }}
                    className={cn(
                      'relative flex items-start gap-2 overflow-hidden rounded-[6px] border px-3 py-2.5 text-left shadow-2xs transition-colors cursor-pointer focus-within:border-[var(--brand)]',
                      active
                        ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]',
                      deepLinkFlashId === m.id && 'hb-deeplink-pulse',
                    )}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 w-[3px] bg-[var(--brand)]"
                      />
                    )}
                    <div className="pt-0.5" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={checked}
                        aria-label={`选择错题 ${m.title}`}
                        onCheckedChange={(v) =>
                          setCheckedIds((prev) => {
                            const next = new Set(prev);
                            if (v) next.add(m.id);
                            else next.delete(m.id);
                            return next;
                          })
                        }
                      />
                    </div>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      aria-labelledby={titleId}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedMistakeId(m.id);
                        setNarrowPane('detail');
                      }}
                      className="min-w-0 flex-1 rounded-[3px] text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35"
                    >
                      {/* 第 1 层：标题与状态/命中程度徽标 */}
                      <span className="flex items-start justify-between gap-1.5">
                        <span
                          id={titleId}
                          className="truncate text-[13px] font-semibold leading-snug text-[var(--ink-primary)]"
                        >
                          {renderHighlightedText(m.title, matchedTerms)}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {m.matchMeta && (
                            <span
                              className={cn(
                                'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[10px] font-medium leading-none',
                                matchTierBadgeClass(m.matchMeta.tier),
                              )}
                            >
                              {m.matchMeta.label} {m.matchMeta.score}%
                            </span>
                          )}
                          {hasMistakeFigure(m) && (
                            <Badge tone="info" className="px-1.5 py-0 text-[10px]">
                              <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                              含图
                            </Badge>
                          )}
                          {m.mastered && <Badge tone="correct">已掌握</Badge>}
                          {m.favorite && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />}
                        </span>
                      </span>

                      {/* 第 2 层：2 行清晰深灰题干预览 + 命中词高亮 */}
                      <span className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                        {renderHighlightedText(formatMathSummaryText(m.stemLatex), matchedTerms)}
                      </span>

                      {/* 第 3 层：去重来源 + 订正次数 + 复习提醒 + AI 精排理由 */}
                      {sourceLabel && (
                        <span
                          className="mt-1.5 block truncate text-[10px] text-[var(--ink-secondary)]"
                          title={`${sourceLabel}${m.source?.page ? ` · P${m.source.page}` : ''}`}
                        >
                          来源：{sourceLabel}
                          {m.source?.page ? ` · P${m.source.page}` : ''}
                        </span>
                      )}
                      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 font-mono-data text-[10px] text-[var(--ink-muted)]">
                        <span>
                          {formatDateTime(m.createdAt)} · {m.paperQuestionId ? '原题 · ' : ''}订正{' '}
                          {m.corrections.length} 次
                          {(m.similarItems?.length ?? 0) > 0 ? ` · 变式 ${m.similarItems.length}` : ''}
                        </span>
                        {reviewReminder && (
                          <span className="inline-flex items-center gap-0.5 rounded-[3px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)]/80 px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--verdict-review)]">
                            <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                            {reviewReminder.label}
                          </span>
                        )}
                      </span>
                      {m.matchMeta?.reason && (
                        <span className="mt-1 block truncate text-[10px] text-[var(--brand)]">
                          {m.matchMeta.reason}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* 底部批量操作条（严格只作用于当前可见的已选题） */}
        {visibleCheckedIds.length > 0 && (
          <div className="no-print shrink-0 space-y-2 border-t border-[var(--border-default)] bg-[var(--bg-subtle)] p-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[var(--ink-primary)]">已选 {visibleCheckedIds.length} 道</span>
              <button
                type="button"
                onClick={() => setCheckedIds(new Set())}
                className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                取消选择
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                size="sm"
                variant="secondary"
                disabled={bulkMutation.isPending}
                onClick={() => bulkMutation.mutate({ ids: visibleCheckedIds, action: 'master' })}
              >
                标已掌握
              </Button>
              <Button
                size="sm"
                variant="brand"
                onClick={() => setPrintOpen(true)}
              >
                <Printer className="h-3 w-3" />
                出练习卷
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={bulkMutation.isPending}
                onClick={() => {
                  setBulkDeleteError(undefined);
                  setBulkDeleteOpen(true);
                }}
              >
                删除
              </Button>
            </div>
            {topics.length > 0 && (
              <div className="flex items-center gap-1.5">
                <Select
                  aria-label="批量归入目标专题"
                  value={bulkTopicId}
                  onChange={(e) => setBulkTopicId(e.target.value)}
                  className="h-7 flex-1 text-[11px]"
                >
                  <option value="">归入专题…</option>
                  {topics.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </Select>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!bulkTopicId || bulkMutation.isPending}
                  onClick={() =>
                    bulkTopicId &&
                    bulkMutation.mutate({ ids: visibleCheckedIds, action: 'add_topic', topicId: bulkTopicId })
                  }
                >
                  应用
                </Button>
              </div>
            )}
          </div>
        )}
      </aside>

      {/* 右栏详情：宽屏左右并排，窄屏（<1024px）全宽展示并提供返回列表按钮 */}
      <div
        data-slot="mistakes-detail-pane"
        className={cn(
          'print-flow min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-4 lg:p-6',
          effectiveNarrowPane === 'list' ? 'hidden lg:block' : 'block',
        )}
      >
        {selected && (
          <div className="no-print mx-auto mb-3 flex max-w-3xl items-center justify-between gap-2 lg:hidden">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setNarrowPane('list')}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回错题列表
            </Button>
            <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
              共 {renderedList.length} 题
            </span>
          </div>
        )}
        {!selected ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<BookmarkCheck className="h-7 w-7" />}
              title="选择或录入一道错题"
              description="整卷批改产生的错题会自动同步于此；支持 pgvector 混合语义检索、相似题库原题一键归并、防泄题提示与变式练习。"
              action={
                <Button
                  variant="primary"
                  onClick={() => {
                    setNewMistakeFieldErrors({});
                    setNewMistakeFormError(undefined);
                    setNewMistakeOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" />
                  手动录入错题
                </Button>
              }
            />
          </div>
        ) : (
          <MistakeDetailPane
            key={selected.id}
            mistake={selected}
            topics={topics}
            onUpdated={(updated) => {
              setHybridResults((prev) =>
                prev ? prev.map((m) => (m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m)) : prev,
              );
              setImageSearchState((prev) =>
                prev
                  ? {
                      ...prev,
                      items: prev.items.map((m) =>
                        m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m,
                      ),
                    }
                  : prev,
              );
              queryClient.setQueriesData<MistakeView[]>({ queryKey: ['mistakes', 'list'] }, (rows) =>
                rows ? rows.map((m) => (m.id === updated.id ? { ...updated, matchMeta: m.matchMeta } : m)) : rows,
              );
              queryClient.setQueryData<MistakeView[]>(['mistakes', 'overview'], (rows) =>
                rows ? rows.map((m) => (m.id === updated.id ? updated : m)) : rows,
              );
            }}
            onRequestDelete={(item) => {
              setDeleteError(undefined);
              setDeleteTarget({ kind: 'mistake', item });
            }}
          />
        )}
      </div>

      {/* 通过 Portal 直接挂载至 document.body 根下，彻底脱离 AppShell/MistakesPage 的 h-screen/overflow-hidden 裁剪，实现任意页数自然跨 A4 打印 */}
      {typeof document !== 'undefined' &&
        printOpen &&
        createPortal(
          <div className="print-only-worksheet">
            <div className="mb-6 border-b-2 border-[#18181B] pb-3">
              <h2 className="font-display text-xl font-bold">
                错题巩固练习卷{printWithAnswers ? '（含解析复盘版）' : '（重做练习版）'}
              </h2>
              <p className="mt-1 text-xs text-[#52525B]">
                共 {worksheetItems.length} 题 · 姓名：____________ · 日期：____________
              </p>
            </div>
            <ol className="space-y-6">
              {worksheetItems.map((m, idx) => (
                <li
                  key={`print-${m.id}`}
                  className="print-item space-y-2 border-b border-[#E4E1D9] pb-5 last:border-b-0"
                >
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <span className="font-mono-data">{idx + 1}.</span>
                    <span>{m.title}</span>
                  </div>
                  <div className="text-sm leading-relaxed">
                    <MathText text={m.stemLatex} />
                  </div>
                  <QuestionFigure
                    imageUrl={m.figureImageKey ? api.mistakeFigureUrl(m.id) : null}
                    svg={m.figureSvg}
                    mode={m.figureMode}
                  />
                  {printWithAnswers ? (
                    <div className="mt-2 space-y-1.5 rounded-md bg-[#F9F8F5] p-3 text-xs">
                      {m.studentWrongLatex && (
                        <div>
                          <span className="font-semibold text-[#C83E2B]">原错解：</span>
                          <MathText text={m.studentWrongLatex} />
                        </div>
                      )}
                      {m.analysisLatex && (
                        <div>
                          <span className="font-semibold text-[#1D7A4D]">解析复盘：</span>
                          <MathText text={m.analysisLatex} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="h-28 rounded border border-dashed border-[#CFCBC0]" />
                  )}
                </li>
              ))}
            </ol>
          </div>,
          document.body,
        )}

      {/* 批量删除二次确认（Radix AlertDialog，默认焦点在取消） */}
      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={(v) => {
          if (!v && (bulkMutation.isPending || bulkDeleteLock.locked)) return;
          setBulkDeleteOpen(v);
          if (!v) setBulkDeleteError(undefined);
        }}
        title={`确认永久删除当前选中的 ${visibleCheckedIds.length} 道错题？`}
        description="仅删除当前列表可见且已勾选的错题及其订正记录与变式题；删除后无法恢复。"
        confirmLabel={`确认永久删除（${visibleCheckedIds.length} 道）`}
        loading={bulkMutation.isPending || bulkDeleteLock.locked}
        error={bulkDeleteError}
        onConfirm={() => {
          if (visibleCheckedIds.length > 0) {
            setBulkDeleteError(undefined);
            bulkDeleteLock.trigger(() => bulkMutation.mutate({ ids: visibleCheckedIds, action: 'delete' }));
          }
        }}
      />

      {/* 印刷级错题练习卷打印与导出抽屉 */}
      <Sheet open={printOpen} onOpenChange={setPrintOpen}>
        <SheetContent
          title={`错题巩固练习卷（共 ${worksheetItems.length} 题）`}
          description="高清 KaTeX 公式与矢量 SVG 排版，支持直接打印为 A4 PDF 或导出源码"
          widthClass="max-w-4xl"
          headerRight={
            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
                <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                <span>含错解与解析</span>
              </label>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="secondary">
                    <Download className="h-3.5 w-3.5" />
                    导出
                    <ChevronDown className="h-3 w-3 opacity-70" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() => {
                      const res = downloadTextFile(
                        '错题练习卷.tex',
                        buildWorksheetTex(worksheetItems, printWithAnswers),
                      );
                      if (!res.ok) push(res.error, 'error');
                    }}
                  >
                    导出 LaTeX (.tex)
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      const res = downloadTextFile(
                        '错题练习卷.md',
                        buildWorksheetMarkdown(worksheetItems, printWithAnswers),
                      );
                      if (!res.ok) push(res.error, 'error');
                    }}
                  >
                    导出 Markdown (.md)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button size="sm" variant="brand" onClick={() => window.print()}>
                <Printer className="h-3.5 w-3.5" />
                打印 / 存为 PDF
              </Button>
            </div>
          }
        >
          <div className="print-sheet mx-auto max-w-3xl bg-white p-8 space-y-6 text-[#18181B]">
            <div className="border-b-2 border-[#18181B] pb-3">
              <h2 className="font-display text-xl font-bold">
                错题巩固练习卷{printWithAnswers ? '（含解析复盘版）' : '（重做练习版）'}
              </h2>
              <p className="mt-1 text-xs text-[var(--ink-muted)]">
                共 {worksheetItems.length} 题 · 姓名：____________ · 日期：____________
              </p>
            </div>
            <ol className="space-y-6">
              {worksheetItems.map((m, idx) => (
                <li key={m.id} className="print-item space-y-2 border-b border-[var(--border-default)] pb-5 last:border-b-0">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <span className="font-mono-data">{idx + 1}.</span>
                    <span>{m.title}</span>
                  </div>
                  <div className="text-sm leading-relaxed">
                    <MathText text={m.stemLatex} />
                  </div>
                  <QuestionFigure
                    imageUrl={m.figureImageKey ? api.mistakeFigureUrl(m.id) : null}
                    svg={m.figureSvg}
                    mode={m.figureMode}
                  />
                  {printWithAnswers ? (
                    <div className="mt-2 space-y-1.5 rounded-md bg-[var(--bg-subtle)] p-3 text-xs">
                      {m.studentWrongLatex && (
                        <div>
                          <span className="font-semibold text-[var(--verdict-wrong)]">原错解：</span>
                          <MathText text={m.studentWrongLatex} />
                        </div>
                      )}
                      {m.analysisLatex && (
                        <div>
                          <span className="font-semibold text-[var(--verdict-correct)]">解析复盘：</span>
                          <MathText text={m.analysisLatex} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="h-28 rounded border border-dashed border-[var(--border-default)]/80" />
                  )}
                </li>
              ))}
            </ol>
          </div>
        </SheetContent>
      </Sheet>

      {/* 录入新错题弹窗（支持拍照识别录入 + 手动填写 + 相似题查重与关联） */}
      <ModalDialog
        open={newMistakeOpen}
        preventClose={
          createMistakeMutation.isPending ||
          recognizeNewMistakeMutation.isPending ||
          newMistakeLock.locked
        }
        onOpenChange={(open) => {
          const busy =
            createMistakeMutation.isPending ||
            recognizeNewMistakeMutation.isPending ||
            newMistakeLock.locked;
          if (!open && busy) return;
          setNewMistakeOpen(open);
          if (!open) {
            resetNewMistakeDraft();
          }
        }}
        title="录入新错题"
        description="支持拍照 / Ctrl+V 贴图识别自动填充公式、裁剪原图配图与撞题提醒，或手动输入 LaTeX 录入。"
        widthClass="max-w-2xl"
        footer={
          <DialogActionBar error={newMistakeFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={
                createMistakeMutation.isPending ||
                recognizeNewMistakeMutation.isPending ||
                newMistakeLock.locked
              }
              onClick={() => {
                setNewMistakeOpen(false);
                resetNewMistakeDraft();
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="new-mistake-form"
              variant="primary"
              disabled={recognizeNewMistakeMutation.isPending}
              loading={createMistakeMutation.isPending || newMistakeLock.locked}
            >
              保存错题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="new-mistake-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (newMistakeLock.lockedRef.current || recognizeNewMistakeMutation.isPending) return;
            const trimmedTitle = mTitle.trim();
            const trimmedStem = mStem.trim();
            const errors: { title?: string; stem?: string } = {};
            if (!trimmedTitle) errors.title = '请填写错题标题';
            if (!trimmedStem) errors.stem = '请填写原题题干（LaTeX）';
            setNewMistakeFieldErrors(errors);
            setNewMistakeFormError(undefined);
            const firstInvalid = errors.title ? 'new-mistake-title' : errors.stem ? 'new-mistake-stem' : null;
            if (firstInvalid) {
              window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
              return;
            }
            newMistakeLock.trigger(() => {
              createMistakeMutation.mutate({
                title: trimmedTitle,
                stemLatex: trimmedStem,
                analysisLatex: mAnalysis.trim() || undefined,
                topicIds: mTopicId ? [mTopicId] : [],
                paperQuestionId: mLinkedPaperQuestionId,
                figureImage:
                  mKeepFigure && mRecognized?.croppedFigure ? mRecognized.croppedFigure : undefined,
              });
            });
          }}
          className="space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2.5">
            <SegmentedControl
              aria-label="错题录入方式"
              size="sm"
              value={newMistakeMode}
              onValueChange={(next) => setNewMistakeMode(next as 'photo' | 'manual')}
              options={[
                { value: 'photo', label: '拍照识别录入' },
                { value: 'manual', label: '手动填写' },
              ]}
            />
            <span className="text-[11px] text-[var(--ink-muted)]">支持 Ctrl/⌘+V 粘贴单题截图</span>
          </div>

          {newMistakeMode === 'photo' && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setMPhotoDragOver(true);
              }}
              onDragLeave={() => setMPhotoDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setMPhotoDragOver(false);
                handleNewMistakePhotoFile(e.dataTransfer.files?.[0]);
              }}
              className={`rounded-lg border border-dashed p-3 space-y-2 transition-colors ${
                mPhotoDragOver
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs text-[var(--ink-primary)]">
                  <Camera className="h-4 w-4 shrink-0 text-[var(--brand)]" />
                  <span className="font-medium">
                    {recognizeNewMistakeMutation.isPending
                      ? '正在识别题目与裁剪原图配图…'
                      : mRecognized
                        ? '已识别填充下方内容，可直接微调或保存'
                        : '拍照、选图、拖入或直接 Ctrl/⌘+V 粘贴单题图片'}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={recognizeNewMistakeMutation.isPending || createMistakeMutation.isPending}
                  onClick={() => newMistakePhotoInputRef.current?.click()}
                >
                  <Upload className="h-3.5 w-3.5" />
                  {mRecognized ? '重新拍照 / 换图' : '拍照 / 选图'}
                </Button>
                <input
                  ref={newMistakePhotoInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    handleNewMistakePhotoFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </div>

              {recognizeNewMistakeMutation.isPending && (
                <div className="flex items-center gap-2 rounded-md border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 px-2.5 py-2 text-xs text-[var(--verdict-info)]">
                  <Spinner className="h-3.5 w-3.5" />
                  <span>AI 正在识别题干、公式、参考解析并检测错题本/题库相似题…</span>
                </div>
              )}
            </div>
          )}

          {/* 相似错题防重提醒：支持一键跳转查看已有错题 */}
          {mRecognized && mRecognized.similarMistakes.length > 0 && (
            <div
              role="status"
              data-slot="mistake-duplicate-warning"
              className="rounded-md border border-amber-300 bg-amber-50/85 p-3 text-xs text-amber-950 space-y-1.5"
            >
              <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span>错题本已有 {mRecognized.similarMistakes.length} 道相似错题，可直接查看避免重复录入</span>
              </div>
              <ul className="space-y-1.5">
                {mRecognized.similarMistakes.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded bg-white/85 px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold text-amber-950">{item.title}</span>
                      <span className="ml-2 inline-block whitespace-nowrap font-mono-data text-[10px] text-amber-700">
                        相似度 {item.score}%
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px] text-[var(--brand)]"
                      onClick={() => {
                        setNewMistakeOpen(false);
                        resetNewMistakeDraft();
                        setSearchMode('keyword');
                        setSelectedMistakeId(item.id);
                        setNarrowPane('detail');
                        push(`已跳转到已有错题「${item.title}」`, 'info');
                      }}
                    >
                      跳转查看已有错题
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 命中题库原题提示：支持一键关联 paperQuestionId */}
          {mRecognized && mRecognized.similarPaperQuestions.length > 0 && (
            <div
              role="status"
              data-slot="mistake-paper-match-bar"
              className="rounded-md border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/55 p-3 text-xs space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--verdict-info)]">
                  命中 {mRecognized.similarPaperQuestions.length} 道题库原题，可一键关联
                </span>
                {mLinkedPaperQuestionId && <Badge tone="info">已关联题库原题</Badge>}
              </div>
              <ul className="space-y-1.5">
                {mRecognized.similarPaperQuestions.map((item) => {
                  const linked = mLinkedPaperQuestionId === item.id;
                  return (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0 flex-1 truncate">
                        <span className="font-semibold text-[var(--ink-primary)]">
                          {item.paperTitle} · 第 {item.no} 题
                        </span>
                        <span className="ml-2 inline-block whitespace-nowrap font-mono-data text-[10px] text-[var(--ink-muted)]">
                          相似度 {item.score}%
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant={linked ? 'secondary' : 'ghost'}
                        className="h-6 px-2 text-[11px]"
                        onClick={() =>
                          setMLinkedPaperQuestionId((cur) => (cur === item.id ? null : item.id))
                        }
                      >
                        <Link2 className="h-3 w-3" />
                        {linked ? '已关联（点击取消）' : '关联题库原题'}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <Field id="new-mistake-title" label="错题标题" required error={newMistakeFieldErrors.title}>
            <Input
              value={mTitle}
              onChange={(e) => {
                setMTitle(e.target.value);
                if (newMistakeFieldErrors.title) {
                  setNewMistakeFieldErrors((prev) => ({ ...prev, title: undefined }));
                }
              }}
              placeholder="如：二次根式开方符号易错题"
              autoFocus={newMistakeMode === 'manual'}
            />
          </Field>
          <Field id="new-mistake-stem" label="原题题干（LaTeX）" required error={newMistakeFieldErrors.stem}>
            <Textarea
              rows={4}
              value={mStem}
              onChange={(e) => {
                setMStem(e.target.value);
                if (newMistakeFieldErrors.stem) {
                  setNewMistakeFieldErrors((prev) => ({ ...prev, stem: undefined }));
                }
              }}
              placeholder="输入原题题干与公式…"
            />
          </Field>
          {mStem.trim().length > 0 && (
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-xs">
              <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">公式渲染预览</p>
              <MathText text={mStem} />
            </div>
          )}

          {mRecognized?.croppedFigure && (
            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                  <Checkbox
                    checked={mKeepFigure}
                    onCheckedChange={(v) => setMKeepFigure(Boolean(v))}
                  />
                  <span>保留原图配图</span>
                </label>
                <Badge tone="info">自动裁剪高清配图</Badge>
              </div>
              {mKeepFigure && (
                <img
                  src={`data:${mRecognized.croppedFigure.mime};base64,${mRecognized.croppedFigure.data}`}
                  alt="自动裁剪错题配图"
                  className="max-h-36 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
                />
              )}
            </div>
          )}

          <Field label="参考答案与解析（可选）">
            <Textarea
              rows={2}
              value={mAnalysis}
              onChange={(e) => setMAnalysis(e.target.value)}
              placeholder="拍照识别后自动填充，也可手动补充复盘要点…"
            />
          </Field>

          {topics.length > 0 && (
            <Field label="归属专题（可选）">
              <Select
                aria-label="归属专题"
                value={mTopicId}
                onValueChange={setMTopicId}
                options={[
                  { value: '', label: '不归类' },
                  ...topics.map((t) => ({ value: t.id, label: t.title })),
                ]}
              />
            </Field>
          )}
        </form>
      </ModalDialog>

      {/* 新建专题 */}
      <ModalDialog
        open={newTopicOpen}
        preventClose={createTopicMutation.isPending || newTopicLock.locked}
        onOpenChange={(open) => {
          if (!open && (createTopicMutation.isPending || newTopicLock.locked)) return;
          setNewTopicOpen(open);
          if (!open) {
            setNewTopicFieldError(undefined);
            setNewTopicFormError(undefined);
          }
        }}
        title="新建错题专题"
        footer={
          <DialogActionBar error={newTopicFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={createTopicMutation.isPending || newTopicLock.locked}
              onClick={() => {
                setNewTopicOpen(false);
                setNewTopicFieldError(undefined);
                setNewTopicFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="new-topic-form"
              variant="primary"
              loading={createTopicMutation.isPending || newTopicLock.locked}
            >
              创建专题
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="new-topic-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (newTopicLock.lockedRef.current) return;
            const trimmed = tTitle.trim();
            if (!trimmed) {
              setNewTopicFieldError('请填写专题名称');
              setNewTopicFormError(undefined);
              window.setTimeout(() => document.getElementById('new-topic-title')?.focus(), 0);
              return;
            }
            setNewTopicFieldError(undefined);
            setNewTopicFormError(undefined);
            newTopicLock.trigger(() => createTopicMutation.mutate(trimmed));
          }}
          className="space-y-3"
        >
          <Field id="new-topic-title" label="专题名称" required error={newTopicFieldError}>
            <Input
              value={tTitle}
              onChange={(e) => {
                setTTitle(e.target.value);
                if (newTopicFieldError) setNewTopicFieldError(undefined);
              }}
              placeholder="如：二次函数、几何证明"
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 重命名专题 */}
      <ModalDialog
        open={Boolean(renameTopic)}
        preventClose={renameTopicMutation.isPending || renameTopicLock.locked}
        onOpenChange={(v) => {
          if (!v && (renameTopicMutation.isPending || renameTopicLock.locked)) return;
          if (!v) {
            setRenameTopic(null);
            setRenameTopicFieldError(undefined);
            setRenameTopicFormError(undefined);
          }
        }}
        title={`重命名专题「${renameTopic?.title ?? ''}」`}
        footer={
          <DialogActionBar error={renameTopicFormError}>
            <Button
              type="button"
              variant="secondary"
              disabled={renameTopicMutation.isPending || renameTopicLock.locked}
              onClick={() => {
                setRenameTopic(null);
                setRenameTopicFieldError(undefined);
                setRenameTopicFormError(undefined);
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="rename-topic-form"
              variant="primary"
              loading={renameTopicMutation.isPending || renameTopicLock.locked}
            >
              保存名称
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="rename-topic-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!renameTopic || renameTopicLock.lockedRef.current) return;
            const trimmed = renameTopicText.trim();
            if (!trimmed) {
              setRenameTopicFieldError('请填写专题名称');
              setRenameTopicFormError(undefined);
              window.setTimeout(() => document.getElementById('rename-topic-title')?.focus(), 0);
              return;
            }
            setRenameTopicFieldError(undefined);
            setRenameTopicFormError(undefined);
            renameTopicLock.trigger(() => renameTopicMutation.mutate({ id: renameTopic.id, title: trimmed }));
          }}
          className="space-y-3"
        >
          <Field id="rename-topic-title" label="新专题名称" required error={renameTopicFieldError}>
            <Input
              value={renameTopicText}
              onChange={(e) => {
                setRenameTopicText(e.target.value);
                if (renameTopicFieldError) setRenameTopicFieldError(undefined);
              }}
              autoFocus
            />
          </Field>
        </form>
      </ModalDialog>

      {/* 删除单条错题 / 删除专题二次确认（统一使用 Radix AlertDialog / ConfirmDialog） */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => {
          const pending =
            deleteMistakeMutation.isPending || deleteTopicMutation.isPending || deleteLock.locked;
          if (!v && pending) return;
          if (!v) {
            setDeleteTarget(null);
            setDeleteError(undefined);
          }
        }}
        title={
          deleteTarget?.kind === 'topic'
            ? `确认删除专题「${deleteTarget.item.title}」？`
            : `确认永久删除错题「${deleteTarget?.item.title ?? ''}」？`
        }
        description={
          deleteTarget?.kind === 'topic'
            ? '删除专题不会删除其下错题，但会移除所有错题对该专题的归类标签。'
            : '该操作不可撤销，关联的订正记录也将一并移除。'
        }
        confirmLabel="确认删除"
        loading={deleteMistakeMutation.isPending || deleteTopicMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deleteTarget) return;
          setDeleteError(undefined);
          deleteLock.trigger(() => {
            if (deleteTarget.kind === 'topic') deleteTopicMutation.mutate(deleteTarget.item.id);
            else deleteMistakeMutation.mutate(deleteTarget.item.id);
          });
        }}
      />
    </div>
  );
}
