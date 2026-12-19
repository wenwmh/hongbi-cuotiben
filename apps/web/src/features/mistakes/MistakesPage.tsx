import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from 'framer-motion';
import {
  mistakeClusterKey,
  sumPartsMaxScore,
  type MistakeView,
  type PaperQuestion,
  type Topic,
} from '@hongbi/schema';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  BookCopy,
  BookmarkCheck,
  Camera,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FolderPlus,
  Image as ImageIcon,
  Lightbulb,
  Link2,
  Maximize2,
  Pencil,
  Plus,
  Printer,
  Save,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  api,
  type EnrichedMistakeView,
  type RecognizeQuestionResponse,
} from '@/lib/api';
import {
  paperExportApi,
  type WorksheetExportFormat,
} from '@/lib/paperExportApi';
import {
  extractClipboardImageFiles,
  prepareSingleQuestionPhoto,
  resolveAllowedMimeAsync,
  UPLOAD_COMPRESS_THRESHOLD_BYTES,
} from '@/lib/files';
import {
  formatDeduplicatedMistakeSource,
  matchTierBadgeClass,
  MISTAKE_IMAGE_MAX_BYTES,
  mistakesApi,
  splitHighlightSegments,
} from '@/lib/mistakesApi';
import { StaleSessionError } from '@/lib/sessionChanges';
import {
  WorksheetPrintBody,
  type PrintableWorksheetItem,
} from './WorksheetPrintBody';
import { formatDateTime } from '@/lib/format';
import { formatMathSummaryText, MathText } from '@/components/MathText';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { AssemblePaperModal, type AssembleCandidateItem } from '@/components/AssemblePaperModal';
import {
  Badge,
  Button,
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
import {
  MistakeBulkBar,
  MistakeBulkDeleteDialog,
  MistakeSelectAllBar,
} from './MistakeBulkBar';
import {
  chunkMistakeIds,
  useMistakeBulkDelete,
  type MistakeBulkTarget,
} from './useMistakeBulkDelete';

function isSilentRequestError(err: unknown): boolean {
  if (err instanceof StaleSessionError) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'StaleSessionError') return true;
  }
  return false;
}

export type MistakeSortBy = 'freq' | 'latest';
const MISTAKE_SORTS: readonly MistakeSortBy[] = ['freq', 'latest'];

export interface MistakeCluster {
  key: string;
  primary: MistakeView;
  members: MistakeView[];
  memberIds: string[];
  /** 涉及失分的独立学生/答卷份数；纯手动单题归集为 0 */
  errorCount: number;
  /** 失分学生姓名列表（去重，按出现顺序） */
  studentNames: string[];
  /** 涉及班级名列表（去重） */
  classNames: string[];
  latestCreatedAt: string;
  bestMatchMeta: MistakeView['matchMeta'];
  hasFigure: boolean;
}

export { normalizeStemFingerprint } from '@hongbi/schema';

function extractStudentName(m: MistakeView): string | null {
  const label = (m.source?.submissionLabel ?? '').trim();
  if (!label) return null;
  const batchTitle = (m.source?.batchTitle ?? '').trim();
  if (!m.source?.studentId && batchTitle && label === batchTitle) return null;
  return label;
}

function pickPrimaryMistake(members: MistakeView[]): MistakeView {
  return [...members].sort((a, b) => {
    const scoreA = a.matchMeta?.score ?? -1;
    const scoreB = b.matchMeta?.score ?? -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    const figA = hasMistakeFigure(a) ? 1 : 0;
    const figB = hasMistakeFigure(b) ? 1 : 0;
    if (figA !== figB) return figB - figA;
    const analysisDiff = b.analysisLatex.trim().length - a.analysisLatex.trim().length;
    if (analysisDiff !== 0) return analysisDiff;
    return b.createdAt.localeCompare(a.createdAt);
  })[0];
}

/** 按 paperQuestionId / batchId+题号 / 归一化题干指纹自动归集共性错题，并按高频或最新排序 */
export function clusterMistakes(
  items: readonly MistakeView[],
  sortBy: MistakeSortBy,
  preserveSearchOrder = false,
): MistakeCluster[] {
  const groups = new Map<string, MistakeView[]>();
  const firstOrder = new Map<string, number>();

  items.forEach((m, index) => {
    const key = mistakeClusterKey(m);
    const list = groups.get(key);
    if (list) {
      list.push(m);
    } else {
      groups.set(key, [m]);
      firstOrder.set(key, index);
    }
  });

  const clusters: MistakeCluster[] = [];
  for (const [key, members] of groups.entries()) {
    const primary = pickPrimaryMistake(members);
    const studentKeySet = new Set<string>();
    const studentNames: string[] = [];
    const studentNameSet = new Set<string>();
    const classNames: string[] = [];
    const classNameSet = new Set<string>();
    let latestCreatedAt = members[0].createdAt;
    let bestMatchMeta: MistakeView['matchMeta'] = undefined;
    let hasSourcedMember = false;

    for (const m of members) {
      if (m.createdAt > latestCreatedAt) latestCreatedAt = m.createdAt;
      if (m.matchMeta && (!bestMatchMeta || m.matchMeta.score > bestMatchMeta.score)) {
        bestMatchMeta = m.matchMeta;
      }
      if (m.source) {
        hasSourcedMember = true;
        const sKey = m.source.studentId || m.source.submissionId || m.source.submissionLabel || m.id;
        studentKeySet.add(sKey);
        const sName = extractStudentName(m);
        if (sName && !studentNameSet.has(sName)) {
          studentNameSet.add(sName);
          studentNames.push(sName);
        }
        const cName = (m.source.className ?? '').trim();
        if (cName && !classNameSet.has(cName)) {
          classNameSet.add(cName);
          classNames.push(cName);
        }
      }
    }

    const errorCount = hasSourcedMember
      ? Math.max(studentKeySet.size, 1)
      : members.length > 1
        ? members.length
        : 0;

    clusters.push({
      key,
      primary,
      members,
      memberIds: members.map((m) => m.id),
      errorCount,
      studentNames,
      classNames,
      latestCreatedAt,
      bestMatchMeta,
      hasFigure: members.some((m) => hasMistakeFigure(m)),
    });
  }

  return clusters.sort((a, b) => {
    if (preserveSearchOrder) {
      const scoreA = a.bestMatchMeta?.score ?? -1;
      const scoreB = b.bestMatchMeta?.score ?? -1;
      if (scoreA !== scoreB) return scoreB - scoreA;
      return (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0);
    }
    if (sortBy === 'latest') {
      return (
        b.latestCreatedAt.localeCompare(a.latestCreatedAt) ||
        b.errorCount - a.errorCount ||
        (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0)
      );
    }
    // 高频优先：先按失分人数降序，再按归集条数降序，再按最新时间降序
    return (
      b.errorCount - a.errorCount ||
      b.members.length - a.members.length ||
      b.latestCreatedAt.localeCompare(a.latestCreatedAt) ||
      (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0)
    );
  });
}

function findClusterByDeepLink(
  clusters: readonly MistakeCluster[],
  urlId: string | null,
  urlMistakeId: string | null,
  urlQuestionResultId: string | null,
): MistakeCluster | null {
  const targetMistakeId = urlId ?? urlMistakeId;
  if (targetMistakeId) {
    const byId = clusters.find((c) => c.members.some((m) => m.id === targetMistakeId));
    if (byId) return byId;
  }
  if (urlQuestionResultId) {
    const byQr = clusters.find((c) =>
      c.members.some(
        (m) =>
          m.questionResultId === urlQuestionResultId ||
          m.source?.questionResultId === urlQuestionResultId,
      ),
    );
    if (byQr) return byQr;
  }
  return null;
}

export function formatClusterStudentsSummary(
  cluster: Pick<MistakeCluster, 'errorCount' | 'studentNames' | 'members'>,
  maxNames = 3,
): string | null {
  if (cluster.errorCount <= 0) return null;
  const hasSourced = cluster.members.some((m) => Boolean(m.source));
  if (!hasSourced) {
    return cluster.members.length > 1 ? `共 ${cluster.members.length} 次归集` : null;
  }
  if (cluster.studentNames.length === 0) {
    return cluster.errorCount >= 2 ? `共 ${cluster.errorCount} 人失分` : null;
  }
  const shown = cluster.studentNames.slice(0, maxNames).join('、');
  const suffix = cluster.studentNames.length > maxNames ? '…' : '';
  return `共 ${cluster.errorCount} 人失分：${shown}${suffix}`;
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

export function buildWorksheetMarkdown(
  items: Array<Pick<MistakeView, 'title' | 'stemLatex' | 'studentWrongLatex' | 'analysisLatex'>>,
  includeAnswers: boolean,
  heading = '错题巩固练习卷',
): string {
  const questionBlocks = items.flatMap((m, i) => [
    `## 第 ${i + 1} 题 · ${m.title}`,
    '',
    m.stemLatex,
    '',
    '> 答题留白：',
    '',
    '',
  ]);
  const answerBlocks = includeAnswers
    ? items.flatMap((m, i) => {
        if (!m.studentWrongLatex && !m.analysisLatex) return [];
        return [
          `### 第 ${i + 1} 题 · ${m.title}`,
          '',
          ...(m.studentWrongLatex ? [`- **原错解：** ${m.studentWrongLatex}`] : []),
          ...(m.analysisLatex ? [`- **解析：** ${m.analysisLatex}`] : []),
          '',
        ];
      })
    : [];
  const lines = [
    `# ${heading}（共 ${items.length} 题）`,
    '',
    ...questionBlocks,
    ...(answerBlocks.length > 0
      ? ['---', '', '<div style="page-break-before: always;"></div>', '', '## 参考答案与解析', '', ...answerBlocks]
      : []),
  ];
  return lines.join('\n');
}

export function buildWorksheetTex(
  items: Array<Pick<MistakeView, 'title' | 'stemLatex' | 'studentWrongLatex' | 'analysisLatex'>>,
  includeAnswers: boolean,
  heading = '错题巩固练习卷',
): string {
  const safeHeading = heading.replace(/([#$%&_{}])/g, '\\$1');
  const body = items
    .map((m) => {
      const blocks = [
        `\\item \\textbf{${m.title.replace(/([#$%&_{}])/g, '\\$1')}}\\\\[4pt]`,
        m.stemLatex,
        '\\\\[3.2cm]',
      ];
      return blocks.join('\n');
    })
    .join('\n\n');
  const answerItems = includeAnswers
    ? items
        .map((m, idx) => {
          if (!m.studentWrongLatex && !m.analysisLatex) return '';
          const lines = [
            `\\paragraph{第 ${idx + 1} 题 · ${m.title.replace(/([#$%&_{}])/g, '\\$1')}}`,
          ];
          if (m.studentWrongLatex) lines.push(`\\par \\textbf{原错解：} ${m.studentWrongLatex}`);
          if (m.analysisLatex) lines.push(`\\par \\textbf{解析：} ${m.analysisLatex}`);
          return lines.join('\n');
        })
        .filter(Boolean)
    : [];
  return [
    '\\documentclass[11pt]{article}',
    '\\usepackage[UTF8]{ctex}',
    '\\usepackage{amsmath,amssymb,geometry}',
    '\\geometry{a4paper,margin=2cm}',
    '\\begin{document}',
    `\\section*{${safeHeading}（共 ${items.length} 题）}`,
    '\\begin{enumerate}',
    body,
    '\\end{enumerate}',
    ...(answerItems.length > 0
      ? ['\\clearpage', '\\section*{参考答案与解析}', ...answerItems]
      : []),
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
        className="rounded-[2px] bg-[var(--brand-tint)] px-0.5 text-[var(--ink-primary)]"
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

/** 清爽单页纸面排版详情组件（无框套框：原题与配图 → 典型学生错解抽样 → 标准解析与教师批注 → 备课讲评动作） */
function MistakeDetailPane({
  cluster,
  topics,
  inWorksheet,
  deleting = false,
  onToggleWorksheet,
  onOpenPrintWorksheet,
  onUpdated,
  onRequestDelete,
}: {
  cluster: MistakeCluster;
  topics: Topic[];
  inWorksheet: boolean;
  deleting?: boolean;
  onToggleWorksheet: () => void;
  onOpenPrintWorksheet: () => void;
  onUpdated: (updated: MistakeView | MistakeView[]) => void;
  onRequestDelete: (cluster: MistakeCluster, trigger?: HTMLButtonElement | null) => void;
}) {
  const mistake = cluster.primary;
  const queryClient = useQueryClient();
  const { push } = useToast();
  const activeIdRef = useRef(mistake.id);
  activeIdRef.current = mistake.id;
  const figureHolder = useMemo(
    () => (hasMistakeFigure(mistake) ? mistake : cluster.members.find((m) => hasMistakeFigure(m)) ?? null),
    [mistake, cluster.members],
  );
  const isClusterFavorited = cluster.members.some((m) => m.favorite);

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
  const noteLock = useSubmitLock();
  const [candidates, setCandidates] = useState<PaperQuestion[] | null>(null);
  const [teacherNoteText, setTeacherNoteText] = useState('');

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

  const invalidateMistakeCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
    void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
  };

  const saveBodyMutation = useMutation({
    mutationFn: async (body: {
      title?: string;
      stemLatex?: string;
      studentWrongLatex?: string;
      analysisLatex?: string;
    }) => {
      const primaryUpdated = await api.updateMistake(mistake.id, body);
      const sharedPatch: { title?: string; stemLatex?: string; analysisLatex?: string } = {};
      if (body.title !== undefined) sharedPatch.title = body.title;
      if (body.stemLatex !== undefined) sharedPatch.stemLatex = body.stemLatex;
      if (body.analysisLatex !== undefined) sharedPatch.analysisLatex = body.analysisLatex;
      const siblingIds = cluster.memberIds.filter((id) => id !== mistake.id);
      if (siblingIds.length > 0 && Object.keys(sharedPatch).length > 0) {
        const siblingUpdated = await Promise.all(
          siblingIds.map((id) => api.updateMistake(id, sharedPatch)),
        );
        return { primary: primaryUpdated, all: [primaryUpdated, ...siblingUpdated] };
      }
      return { primary: primaryUpdated, all: [primaryUpdated] };
    },
    onSuccess: ({ primary: updated, all }) => {
      onUpdated(all);
      invalidateMistakeCaches();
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

  const patchMetaMutation = useMutation({
    mutationFn: async (body: {
      favorite?: boolean;
      toggleTopic?: { topicId: string; remove: boolean };
      paperQuestionId?: string | null;
      figureMode?: MistakeView['figureMode'];
      figureTargetId?: string;
    }) => {
      if (body.favorite !== undefined) {
        if (cluster.memberIds.length > 1) {
          await api.bulkMistakes({
            ids: cluster.memberIds,
            action: body.favorite ? 'favorite' : 'unfavorite',
          });
          const nextAll = cluster.members.map((m) => ({ ...m, favorite: body.favorite! }));
          return { primary: nextAll.find((m) => m.id === mistake.id) ?? nextAll[0], all: nextAll };
        }
        const updated = await api.updateMistake(mistake.id, { favorite: body.favorite });
        return { primary: updated, all: [updated] };
      }
      if (body.toggleTopic) {
        const { topicId, remove } = body.toggleTopic;
        if (cluster.memberIds.length > 1) {
          await api.bulkMistakes({
            ids: cluster.memberIds,
            action: remove ? 'remove_topic' : 'add_topic',
            topicId,
          });
          const nextAll = cluster.members.map((m) => ({
            ...m,
            topicIds: remove
              ? m.topicIds.filter((id) => id !== topicId)
              : m.topicIds.includes(topicId)
                ? m.topicIds
                : [...m.topicIds, topicId],
          }));
          return { primary: nextAll.find((m) => m.id === mistake.id) ?? nextAll[0], all: nextAll };
        }
        const nextTopics = remove
          ? mistake.topicIds.filter((id) => id !== topicId)
          : mistake.topicIds.includes(topicId)
            ? mistake.topicIds
            : [...mistake.topicIds, topicId];
        const updated = await api.updateMistake(mistake.id, { topicIds: nextTopics });
        return { primary: updated, all: [updated] };
      }
      if (body.paperQuestionId !== undefined) {
        const allUpdated = await Promise.all(
          cluster.memberIds.map((id) =>
            api.updateMistake(id, { paperQuestionId: body.paperQuestionId }),
          ),
        );
        const primaryUpdated = allUpdated.find((m) => m.id === mistake.id) ?? allUpdated[0];
        return { primary: primaryUpdated, all: allUpdated };
      }
      const targetId = body.figureTargetId ?? mistake.id;
      const updated = await api.updateMistake(targetId, { figureMode: body.figureMode });
      return { primary: updated, all: [updated] };
    },
    onSuccess: ({ primary: updated, all }, vars) => {
      onUpdated(all);
      invalidateMistakeCaches();
      if (vars.paperQuestionId && activeIdRef.current === mistake.id) {
        setCandidates(null);
        setEditStem(updated.stemLatex);
        setEditAnalysis(updated.analysisLatex);
        push('已归并绑定到题库原题，自动同步高清题干与配图', 'success');
      } else {
        push('已更新', 'success');
      }
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
  });

  const matchPaperMutation = useMutation({
    mutationFn: () => api.indexMistake(mistake.id),
    onSuccess: (res) => {
      onUpdated(res.mistake);
      if (activeIdRef.current !== mistake.id) return;
      setCandidates(res.candidates);
      invalidateMistakeCaches();
      push(`已检索题库，找到 ${res.candidates.length} 道相似原题`, 'success');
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

  const applyHintStepsToNote = () => {
    abortActiveHint();
    const steps = hintTurns
      .filter((t) => t.role === 'student')
      .map((t) => t.text.trim())
      .filter(Boolean)
      .join('\n');
    if (steps) {
      setTeacherNoteText((prev) => (prev.trim() ? `${prev.trim()}\n${steps}` : steps));
      push('已将推导步骤填入教师讲评批注栏', 'success');
    } else {
      push('可在下方教师讲评批注栏补充讲评要点', 'info');
    }
    setHintChatOpen(false);
  };

  const similarMutation = useMutation({
    mutationFn: () => api.generateSimilarPractice(mistake.id),
    onSuccess: (entry) => {
      if (activeIdRef.current === mistake.id) {
        onUpdated({ ...mistake, similarItems: [...(mistake.similarItems ?? []), entry] });
      }
      invalidateMistakeCaches();
      push('已生成同型变式题并保存', 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => similarLock.release(),
  });

  const teacherNoteMutation = useMutation({
    mutationFn: (text: string) => api.addMistakeCorrection(mistake.id, { answer: text }),
    onSuccess: (entry) => {
      if (activeIdRef.current === mistake.id) {
        setTeacherNoteText('');
        onUpdated({ ...mistake, corrections: [...mistake.corrections, entry] });
      }
      invalidateMistakeCaches();
      push('教师讲评批注已保存', 'success');
    },
    onError: (err) => {
      if (isSilentRequestError(err)) return;
      push((err as Error).message, 'error');
    },
    onSettled: () => noteLock.release(),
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

  const primarySourceHref = buildMistakeSourceHref(mistake);
  const primarySourceSummary = formatDeduplicatedMistakeSource(mistake.source);
  const enrichedPrimary = mistake as EnrichedMistakeView;
  const maxAttemptCount = useMemo(
    () =>
      cluster.members.reduce((max, m) => Math.max(max, m.attemptCount ?? 1), mistake.attemptCount ?? 1),
    [cluster.members, mistake.attemptCount],
  );
  const wrongSamples = useMemo(
    () =>
      cluster.members.filter((m) => {
        const em = m as EnrichedMistakeView;
        return (
          Boolean(m.studentWrongLatex.trim()) ||
          Boolean(buildMistakeSourceHref(m)) ||
          Boolean(em.answerSliceUrl)
        );
      }),
    [cluster.members],
  );
  const studentsHeadline = formatClusterStudentsSummary(cluster, 6);

  return (
    <article
      data-slot="mistake-paper-sheet"
      className="mx-auto max-w-3xl rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
    >
      {/* 1. 题头、共性失分人数与快捷操作 */}
      <header className="p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {editing ? (
              <Input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                aria-label="编辑错题标题"
                className="font-serif text-base font-semibold max-sm:text-[16px]"
              />
            ) : (
              <h2 className="font-serif text-lg font-semibold leading-snug text-[var(--ink-primary)]">
                {mistake.title}
              </h2>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ink-secondary)]">
              {cluster.errorCount >= 2 ? (
                <Badge tone="wrong">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  共 {cluster.errorCount} 人失分
                </Badge>
              ) : cluster.errorCount === 1 && cluster.studentNames.length > 0 ? (
                <Badge tone="brand">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  1 人失分 · {cluster.studentNames[0]}
                </Badge>
              ) : null}

              {cluster.classNames.map((cnName) => (
                <Badge key={cnName} tone="neutral">
                  {cnName}
                </Badge>
              ))}

              {maxAttemptCount > 1 && (
                <Badge tone="wrong" data-slot="attempt-count-badge">
                  累计错 {maxAttemptCount} 次
                </Badge>
              )}

              {mistake.paperQuestionId && <Badge tone="info">已关联题库原题</Badge>}

              {cluster.hasFigure && (
                <Badge tone="info">
                  <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                  含配图
                </Badge>
              )}

              {cluster.bestMatchMeta && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[11px] font-medium leading-4',
                    matchTierBadgeClass(cluster.bestMatchMeta.tier),
                  )}
                >
                  {cluster.bestMatchMeta.label} {cluster.bestMatchMeta.score}%
                </span>
              )}

              <span className="font-mono-data text-[var(--ink-muted)]">
                归集于 {formatDateTime(cluster.latestCreatedAt)}
              </span>

              {primarySourceHref && mistake.source && (
                <Link
                  to={primarySourceHref}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand-ink)] transition-colors hover:border-[var(--brand-border)] hover:bg-[var(--brand-tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                  title={`跳回原批改答卷：${primarySourceSummary || mistake.source.batchId}${mistake.source.questionNo ? ` · 第 ${mistake.source.questionNo} 题` : ''}${mistake.source.page ? `（第 ${mistake.source.page} 页）` : ''}`}
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  <span>
                    查看原答卷
                    {primarySourceSummary ? ` · ${primarySourceSummary}` : ''}
                    {mistake.source.page ? `（P${mistake.source.page}）` : ''}
                  </span>
                </Link>
              )}
            </div>
          </div>

          <div className="no-print flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant={inWorksheet ? 'brand' : 'secondary'}
              className="max-sm:min-h-[40px]"
              onClick={onToggleWorksheet}
            >
              {inWorksheet ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {inWorksheet ? '已入练习卷' : '加入练习卷'}
            </Button>

            {editing ? (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[40px]"
                  onClick={() => setEditing(false)}
                >
                  <X className="h-3.5 w-3.5" />
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  className="max-sm:min-h-[40px]"
                  loading={saveBodyMutation.isPending}
                  onClick={handleSaveBody}
                >
                  <Save className="h-3.5 w-3.5" />
                  保存
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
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
              className="max-sm:min-h-[40px]"
              onClick={() => patchMetaMutation.mutate({ favorite: !isClusterFavorited })}
            >
              <Star
                className={`h-3.5 w-3.5 ${
                  isClusterFavorited ? 'fill-[var(--verdict-review)] text-[var(--verdict-review)]' : ''
                }`}
              />
              {isClusterFavorited ? '已收藏' : '收藏'}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={deleting}
              aria-label="删除错题"
              title="删除错题"
              className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-wrong)]"
              onClick={(event) => {
                if (deleting) return;
                onRequestDelete(cluster, event.currentTarget);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* 专题快速勾选 */}
        {topics.length > 0 && (
          <div className="no-print flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">专题：</span>
            {topics.map((t) => {
              const has = cluster.members.some((m) => m.topicIds.includes(t.id));
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={has}
                  onClick={() =>
                    patchMetaMutation.mutate({ toggleTopic: { topicId: t.id, remove: has } })
                  }
                  className={cn(
                    'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    has
                      ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                      : 'border-[var(--border-default)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {t.title}
                </button>
              );
            })}
          </div>
        )}
      </header>

      {/* 2. 原题与高清配图（直接排版在白纸面上，零灰框套灰框） */}
      <section className="p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">原题内容</h3>
          {mistake.source?.questionNo && (
            <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
              第 {mistake.source.questionNo} 题
            </span>
          )}
        </div>

        {editing ? (
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                原题题干（LaTeX）*
              </label>
              <Textarea
                rows={4}
                value={editStem}
                onChange={(e) => setEditStem(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                典型错解摘录
              </label>
              <Textarea
                rows={2}
                value={editWrong}
                onChange={(e) => setEditWrong(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                标准解析与讲评要点
              </label>
              <Textarea
                rows={3}
                value={editAnalysis}
                onChange={(e) => setEditAnalysis(e.target.value)}
                className="font-mono-data sm:text-xs max-sm:text-[16px]"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-3 text-sm leading-relaxed text-[var(--ink-primary)]">
            <CompositeQuestionView
              questionId={mistake.questionId}
              stemLatex={mistake.stemLatex}
              figureImageUrl={
                figureHolder?.figureImageKey
                  ? api.mistakeFigureUrl(figureHolder.id, figureHolder.figureImageKey)
                  : null
              }
              figureSvg={figureHolder?.figureSvg}
              figureMode={figureHolder?.figureMode ?? 'auto'}
              figureKind={enrichedPrimary.figureKind}
              onFigureModeChange={
                figureHolder
                  ? (nextMode) =>
                      patchMetaMutation.mutate({
                        figureMode: nextMode,
                        figureTargetId: figureHolder.id,
                      })
                  : undefined
              }
              structuredOptions={enrichedPrimary.structuredOptions}
              optionsJson={enrichedPrimary.optionsJson}
              optionLayout={enrichedPrimary.optionLayout}
              parts={enrichedPrimary.parts}
            />
          </div>
        )}
      </section>

      {/* 3. 典型学生错解抽样（归集同题多位学生错解并支持直跳原答卷） */}
      {!editing && wrongSamples.length > 0 && (
        <section className="p-5 space-y-3" data-slot="cluster-wrong-samples">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
              典型学生错解抽样
            </h3>
            {studentsHeadline && (
              <span className="text-xs font-medium text-[var(--verdict-wrong)]">{studentsHeadline}</span>
            )}
          </div>

          <ul className="divide-y divide-[var(--border-default)]">
            {wrongSamples.map((member) => {
              const memberHref = buildMistakeSourceHref(member);
              const memberStudent = extractStudentName(member);
              const memberSource = formatDeduplicatedMistakeSource(member.source);
              return (
                <li key={member.id} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
                      <span className="font-medium text-[var(--ink-primary)]">
                        {memberStudent ?? memberSource ?? '课堂错解记录'}
                      </span>
                      {member.source?.className && (
                        <span className="text-[11px] text-[var(--ink-muted)]">
                          {member.source.className}
                        </span>
                      )}
                      {memberStudent && member.source?.batchTitle && (
                        <span className="truncate text-[11px] text-[var(--ink-muted)]">
                          {member.source.batchTitle}
                        </span>
                      )}
                      {member.source?.page && (
                        <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                          P{member.source.page}
                        </span>
                      )}
                    </div>
                    {memberHref && (
                      <Link
                        to={memberHref}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] text-[11px] font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                      >
                        跳回原答卷
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                  {member.studentWrongLatex.trim() ? (
                    <div className="border-l-2 border-[var(--verdict-wrong)] pl-3 text-xs leading-relaxed text-[var(--ink-primary)]">
                      <MathText text={member.studentWrongLatex} />
                    </div>
                  ) : (
                    <p className="border-l-2 border-[var(--border-strong)] pl-3 text-xs text-[var(--ink-muted)]">
                      未摘录错解文本，可查看下方切片或点击右侧跳回原答卷查看手写过程。
                    </p>
                  )}
                  {(member as EnrichedMistakeView).answerSliceUrl && (
                    <div className="pt-1">
                      <AnswerSlicePreview
                        src={(member as EnrichedMistakeView).answerSliceUrl}
                        label={`${memberStudent ? `${memberStudent} · ` : ''}原卷作答与辅助线切片`}
                        compact
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 4. 标准解析与教师批注 */}
      {!editing && (
        <section className="p-5 space-y-4">
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold tracking-wide text-[var(--ink-secondary)]">
              标准解析与教师批注
            </h3>
            {mistake.analysisLatex.trim() ? (
              <div className="border-l-2 border-[var(--brand-border)] pl-3 text-xs leading-relaxed text-[var(--ink-primary)]">
                <MathText text={mistake.analysisLatex} />
              </div>
            ) : (
              <p className="text-xs text-[var(--ink-muted)]">
                暂无标准解析，可点击右上角「编辑」补充，或在下方添加课堂讲评批注。
              </p>
            )}
          </div>

          {mistake.corrections.length > 0 && (
            <div className="space-y-2 pt-1">
              <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                教师讲评批注（{mistake.corrections.length}）
              </p>
              <ol className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                {mistake.corrections.map((c, idx) => (
                  <li key={`${idx}-${c.createdAt}`} className="py-2.5 space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                      <span className="font-medium text-[var(--ink-secondary)]">批注 #{idx + 1}</span>
                      <span className="font-mono-data">{formatDateTime(c.createdAt)}</span>
                    </div>
                    {c.answer && (
                      <div className="text-[var(--ink-primary)]">
                        <MathText text={c.answer} />
                      </div>
                    )}
                    {c.note && <p className="text-[11px] text-[var(--ink-secondary)]">补充：{c.note}</p>}
                  </li>
                ))}
              </ol>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = teacherNoteText.trim();
              if (!trimmed || noteLock.lockedRef.current) return;
              noteLock.trigger(() => teacherNoteMutation.mutate(trimmed));
            }}
            className="no-print flex flex-wrap items-center gap-2 pt-1"
          >
            <Input
              value={teacherNoteText}
              disabled={teacherNoteMutation.isPending || noteLock.locked}
              onChange={(e) => setTeacherNoteText(e.target.value)}
              placeholder="补充课堂讲评批注或易错点提醒（支持 $LaTeX$）…"
              aria-label="添加教师讲评批注"
              className="h-8 max-sm:min-h-[40px] min-w-[200px] flex-1 sm:text-xs max-sm:text-[16px]"
            />
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={!teacherNoteText.trim() || teacherNoteMutation.isPending || noteLock.locked}
              loading={teacherNoteMutation.isPending}
              className="h-8 max-sm:min-h-[40px]"
            >
              保存批注
            </Button>
          </form>
        </section>
      )}

      {/* 5. 备课与讲评动作栏（组入练习卷打印 / 查相似题 / 生成变式 / 防泄题提示） */}
      <section className="no-print p-5 space-y-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="brand"
            className="max-sm:min-h-[40px]"
            onClick={onOpenPrintWorksheet}
          >
            <Printer className="h-3.5 w-3.5" />
            组入练习卷打印
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            loading={matchPaperMutation.isPending}
            onClick={() => matchPaperMutation.mutate()}
          >
            <Sparkles className="h-3.5 w-3.5 text-[var(--brand)]" />
            查相似题库原题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            loading={similarMutation.isPending || similarLock.locked}
            disabled={similarMutation.isPending || similarLock.locked}
            onClick={() => similarLock.trigger(() => similarMutation.mutate())}
          >
            <BookCopy className="h-3.5 w-3.5 text-[var(--brand)]" />
            生成同型变式题
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="max-sm:min-h-[40px]"
            onClick={openHintChat}
          >
            <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" />
            {hintTurns.length === 0 ? '防泄题提示' : `继续互动提示（${hintTurns.length} 条）`}
          </Button>
        </div>

        {/* 题库相似原题候选（无框套框，清爽细线分隔） */}
        {candidates && (
          <div className="border-t border-[var(--border-default)] pt-3.5 text-xs space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--brand-ink)]">
                题库相似原题候选（共 {candidates.length} 题）
              </span>
              <button
                type="button"
                aria-label="收起相似原题候选"
                onClick={() => setCandidates(null)}
                className="rounded-[4px] p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {candidates.length === 0 ? (
              <p className="text-[var(--ink-muted)]">题库中暂无高度相似的原题。</p>
            ) : (
              <ul className="divide-y divide-[var(--border-default)]">
                {candidates.map((item, idx) => (
                  <li key={item.id} className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-data font-bold text-[var(--ink-primary)]">
                          第 {item.no} 题
                        </span>
                        <Badge tone="info">相似 #{idx + 1}</Badge>
                      </div>
                      <div className="line-clamp-3 text-[var(--ink-primary)]">
                        <MathText text={item.stemLatex} />
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0 max-sm:min-h-[40px]"
                      disabled={mistake.paperQuestionId === item.id}
                      loading={patchMetaMutation.isPending}
                      onClick={() => patchMetaMutation.mutate({ paperQuestionId: item.id })}
                    >
                      <Link2 className="h-3 w-3" />
                      {mistake.paperQuestionId === item.id ? '已绑定' : '归并绑定'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {hintTurns.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3 text-xs">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-[var(--verdict-review)]">防泄题互动提示进行中</span>
                <Badge tone="info">{hintTurns.length} 条对话</Badge>
              </div>
              {latestTutorTurn && (
                <div className="line-clamp-1 text-[11px] text-[var(--ink-secondary)]">
                  <MathText text={latestTutorTurn.text} />
                </div>
              )}
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => setHintChatOpen(true)}
            >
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
          onApplyToCorrection={applyHintStepsToNote}
        />

        {(mistake.similarItems?.length ?? 0) > 0 && (
          <div className="border-t border-[var(--border-default)] pt-3.5 space-y-3">
            <p className="text-xs font-semibold text-[var(--brand-ink)]">
              同型变式练习（{mistake.similarItems.length} 道）
            </p>
            <ol className="divide-y divide-[var(--border-default)]">
              {mistake.similarItems.map((sim, idx) => (
                <li key={`${sim.createdAt}-${idx}`} className="py-3 first:pt-0 last:pb-0 text-xs space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                    <span className="font-semibold text-[var(--ink-primary)]">变式题 {idx + 1}</span>
                    <span className="font-mono-data">{formatDateTime(sim.createdAt)}</span>
                  </div>
                  <div className="text-sm leading-relaxed text-[var(--ink-primary)]">
                    <MathText text={sim.stemLatex} />
                  </div>
                  {sim.answerLatex && (
                    <details className="border-l-2 border-[var(--verdict-correct-border)] pl-3 py-0.5">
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
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>
    </article>
  );
}

export function MistakesPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [assembleOpen, setAssembleOpen] = useState(false);
  const queryClient = useQueryClient();
  const { push } = useToast();

  const rawClassId = parseIdParam(searchParams.get('classId'));
  const rawStudentId = parseIdParam(searchParams.get('studentId'));
  const rawTopicId = parseIdParam(searchParams.get('topic'));
  const favoriteOnly = parseBoolParam(searchParams.get('fav'));
  const sortBy = parseEnumParam(searchParams.get('sort'), MISTAKE_SORTS, 'freq');
  const urlQuery = parseSearchParam(searchParams.get('q'));
  const urlId = parseIdParam(searchParams.get('id'));
  const urlMistakeId = parseIdParam(searchParams.get('mistakeId'));
  const urlQuestionResultId = parseIdParam(searchParams.get('questionResultId'));

  const deepLinkToken = urlId
    ? `id:${urlId}`
    : urlMistakeId
      ? `mistakeId:${urlMistakeId}`
      : urlQuestionResultId
        ? `qr:${urlQuestionResultId}`
        : null;

  const activeSearchQuery = urlQuery.trim();
  const [queryInput, setQueryInput] = useState(urlQuery);
  const [searchSeq, setSearchSeq] = useState(0);
  const [imageSearchState, setImageSearchState] = useState<{
    extractedQuery: string;
    extractedSummary: string;
    items: MistakeView[];
  } | null>(null);
  const [searchDragOver, setSearchDragOver] = useState(false);
  const [selectedClusterKey, setSelectedClusterKey] = useState<string | null>(null);
  const [narrowPane, setNarrowPane] = useState<'list' | 'detail'>(() =>
    deepLinkToken ? 'detail' : 'list',
  );
  const [deepLinkFlashKey, setDeepLinkFlashKey] = useState<string | null>(null);
  const prefersReducedMotion = useReducedMotion();

  const listScrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const pendingDeepLinkRef = useRef<string | null>(deepLinkToken);
  const consumedDeepLinkRef = useRef<string | null>(null);
  const imageSearchInputRef = useRef<HTMLInputElement>(null);
  const searchRequestSeqRef = useRef(0);

  const resetFocusAndScroll = () => {
    pendingDeepLinkRef.current = null;
    setSelectedClusterKey(null);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  };

  useEffect(() => {
    setQueryInput(urlQuery);
  }, [urlQuery]);

  // URL 深链（?id= / ?mistakeId= / ?questionResultId=）仅首次消费
  useEffect(() => {
    if (deepLinkToken && deepLinkToken !== consumedDeepLinkRef.current) {
      pendingDeepLinkRef.current = deepLinkToken;
      setNarrowPane('detail');
    }
  }, [deepLinkToken]);

  const setSelectedClassId = (nextClassId: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      classId: nextClassId,
      // 切换班级时自动清除不属于新班级的学生筛选
      studentId: null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSelectedStudentId = (nextStudentId: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      studentId: nextStudentId,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSelectedTopicId = (next: string | null) => {
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      topic: next,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setFavoriteOnly = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(favoriteOnly) : next;
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      fav: resolved ? '1' : null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const setSortBy = (next: MistakeSortBy) => {
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      sort: next === 'freq' ? null : next,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [printOpen, setPrintOpen] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);
  const [exportingWorksheet, setExportingWorksheet] = useState(false);
  const worksheetExportAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      worksheetExportAbortRef.current?.abort();
      worksheetExportAbortRef.current = null;
    };
  }, []);
  const [bulkTopicId, setBulkTopicId] = useState('');
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);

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
    { kind: 'mistake'; cluster: MistakeCluster } | { kind: 'topic'; item: Topic } | null
  >(null);
  const [deleteError, setDeleteError] = useState<string>();
  const deleteLock = useSubmitLock();

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const classes = useMemo(() => classesQuery.data ?? [], [classesQuery.data]);
  const selectedClassId =
    rawClassId && (!classesQuery.isSuccess || classes.some((c) => c.id === rawClassId))
      ? rawClassId
      : null;

  useEffect(() => {
    if (classesQuery.isSuccess && rawClassId && !classes.some((c) => c.id === rawClassId)) {
      patchSearchParams(setSearchParams, { classId: null, studentId: null });
    }
  }, [classesQuery.isSuccess, rawClassId, classes, setSearchParams]);

  const topicsQuery = useQuery({
    queryKey: ['topics', selectedClassId ?? 'self'],
    queryFn: () => (selectedClassId ? api.listTopics(selectedClassId) : api.listTopics()),
  });
  const topics = topicsQuery.data ?? [];
  const selectedTopicId =
    rawTopicId && (!topicsQuery.isSuccess || topics.some((t) => t.id === rawTopicId))
      ? rawTopicId
      : null;
  const selectedTopic = selectedTopicId ? topics.find((t) => t.id === selectedTopicId) ?? null : null;

  useEffect(() => {
    if (topicsQuery.isSuccess && rawTopicId && !topics.some((t) => t.id === rawTopicId)) {
      patchSearchParams(setSearchParams, { topic: null });
    }
  }, [topicsQuery.isSuccess, rawTopicId, topics, setSearchParams]);

  const classStudentsQuery = useQuery({
    queryKey: ['class', selectedClassId, 'students'],
    queryFn: () => api.listClassStudents(selectedClassId!),
    enabled: Boolean(selectedClassId),
  });

  const selectedStudentId = rawStudentId;
  const activeClass = classes.find((c) => c.id === selectedClassId) ?? null;
  const viewingOtherTeacherClass = Boolean(
    activeClass && meQuery.data && activeClass.ownerId !== meQuery.data.id,
  );
  const isUnfilteredBrowse =
    !activeSearchQuery &&
    !imageSearchState &&
    !selectedTopicId &&
    !selectedClassId &&
    !selectedStudentId &&
    !favoriteOnly;

  // 默认浏览列表查询（无搜索词时走 listMistakes）
  const mistakesQuery = useQuery({
    queryKey: [
      'mistakes',
      'list',
      {
        topicId: selectedTopicId,
        classId: selectedClassId,
        studentId: selectedStudentId,
        favorite: favoriteOnly,
      },
    ],
    queryFn: () =>
      api.listMistakes({
        topicId: selectedTopicId ?? undefined,
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
      }),
    enabled: !activeSearchQuery && !imageSearchState,
  });

  const overviewQuery = useQuery({
    queryKey: ['mistakes', 'overview', selectedClassId],
    queryFn: () => api.mistakeOverview(selectedClassId ?? undefined),
    staleTime: 30_000,
    enabled: !isUnfilteredBrowse,
  });

  const studentOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (selectedClassId && classStudentsQuery.data) {
      for (const s of classStudentsQuery.data) {
        map.set(s.id, s.username);
      }
    }
    if (isUnfilteredBrowse) {
      for (const m of mistakesQuery.data ?? []) {
        const sid = m.source?.studentId;
        if (sid && !map.has(sid)) map.set(sid, m.source?.submissionLabel || sid);
      }
    } else {
      for (const { value, label } of overviewQuery.data?.students ?? []) {
        if (!map.has(value)) map.set(value, label);
      }
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [selectedClassId, classStudentsQuery.data, isUnfilteredBrowse, mistakesQuery.data, overviewQuery.data]);

  const activeStudentLabel =
    studentOptions.find((s) => s.value === selectedStudentId)?.label ?? selectedStudentId;

  // 单一混合搜索查询（有搜索词时统一调用 hybrid 混合检索并展示命中程度）
  const hybridSearchQuery = useQuery({
    queryKey: [
      'mistakes',
      'search',
      {
        q: activeSearchQuery,
        topicId: selectedTopicId,
        classId: selectedClassId,
        studentId: selectedStudentId,
        favorite: favoriteOnly,
        seq: searchSeq,
      },
    ],
    queryFn: () =>
      api.searchMistakes({
        q: activeSearchQuery,
        mode: 'hybrid',
        topicId: selectedTopicId ?? undefined,
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        limit: 60,
      }),
    enabled: Boolean(activeSearchQuery) && !imageSearchState,
  });

  const imageSearchMutation = useMutation({
    mutationFn: async (vars: {
      file: File;
      seq: number;
      filters: { classId?: string; studentId?: string; topicId?: string; favorite?: boolean };
    }) => {
      const prepared = await prepareSingleQuestionPhoto(vars.file, {
        maxBytes: MISTAKE_IMAGE_MAX_BYTES,
        compressOverBytes: UPLOAD_COMPRESS_THRESHOLD_BYTES,
      });
      const res = await mistakesApi.searchMistakesByImage({
        imageData: prepared.data,
        imageMime: prepared.mime,
        limit: 20,
        ...(vars.filters.classId ? { classId: vars.filters.classId } : {}),
        ...(vars.filters.studentId ? { studentId: vars.filters.studentId } : {}),
        ...(vars.filters.topicId ? { topicId: vars.filters.topicId } : {}),
        ...(vars.filters.favorite !== undefined ? { favorite: vars.filters.favorite } : {}),
      });
      return { res, seq: vars.seq };
    },
    onMutate: () => {
      resetFocusAndScroll();
    },
    onSuccess: ({ res, seq }) => {
      if (seq !== searchRequestSeqRef.current) return;
      setImageSearchState(res);
      resetFocusAndScroll();
      push(
        res.items.length > 0
          ? `拍照识别完成，找到 ${res.items.length} 道相似错题`
          : '已识别题目，高频错题中暂无高度相似的原题',
        res.items.length > 0 ? 'success' : 'info',
      );
    },
    onError: (err, vars) => {
      if (isSilentRequestError(err)) return;
      if (vars.seq !== searchRequestSeqRef.current) return;
      push((err as Error).message || '拍照识别失败，请重试', 'error');
    },
  });

  const triggerImageSearch = (file: File | undefined) => {
    if (!file || imageSearchMutation.isPending) return;
    const seq = ++searchRequestSeqRef.current;
    imageSearchMutation.mutate({
      file,
      seq,
      filters: {
        classId: selectedClassId ?? undefined,
        studentId: selectedStudentId ?? undefined,
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
      },
    });
  };

  const bulkMutation = useMutation({
    mutationFn: async (body: Parameters<typeof api.bulkMistakes>[0]) => {
      const chunks = chunkMistakeIds(body.ids);
      let updated = 0;
      for (const ids of chunks) {
        const res = await api.bulkMistakes({ ...body, ids });
        updated += res?.updated ?? ids.length;
      }
      return { updated };
    },
    onSuccess: (res, vars) => {
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of vars.ids) next.delete(id);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(`已批量更新 ${res.updated} 条错题记录`, 'success');
    },
    onError: (err) => {
      push((err as Error).message, 'error');
    },
  });

  const isSearchMode = Boolean(imageSearchState || activeSearchQuery);
  const rawList: MistakeView[] = useMemo(() => {
    if (imageSearchState) return imageSearchState.items;
    if (activeSearchQuery) return hybridSearchQuery.data ?? [];
    return mistakesQuery.data ?? [];
  }, [imageSearchState, activeSearchQuery, hybridSearchQuery.data, mistakesQuery.data]);

  const isListLoading = imageSearchMutation.isPending
    ? true
    : imageSearchState
      ? false
      : activeSearchQuery
        ? hybridSearchQuery.isPending || hybridSearchQuery.isFetching
        : mistakesQuery.isLoading;

  const isListError = !imageSearchState && (activeSearchQuery ? hybridSearchQuery.isError : mistakesQuery.isError);
  const listError = activeSearchQuery ? hybridSearchQuery.error : mistakesQuery.error;

  const renderedClusters = useMemo(() => {
    if (isListLoading || isListError) return [];
    return clusterMistakes(rawList, sortBy, isSearchMode);
  }, [isListLoading, isListError, rawList, sortBy, isSearchMode]);

  const overview = isUnfilteredBrowse
    ? { total: renderedClusters.length, highFrequency: renderedClusters.filter((c) => c.errorCount >= 2).length }
    : overviewQuery.data;

  const isFilteredOrSearched = Boolean(
    imageSearchState ||
      activeSearchQuery ||
      selectedClassId ||
      selectedStudentId ||
      selectedTopicId ||
      favoriteOnly,
  );

  const visibleCheckedClusters = useMemo(
    () =>
      renderedClusters.filter(
        (c) => c.memberIds.length > 0 && c.memberIds.every((id) => checkedIds.has(id)),
      ),
    [renderedClusters, checkedIds],
  );
  const visibleCheckedMemberIds = useMemo(
    () => visibleCheckedClusters.flatMap((c) => c.memberIds),
    [visibleCheckedClusters],
  );
  const visibleBulkTargets = useMemo<MistakeBulkTarget[]>(
    () =>
      renderedClusters.map((c) => ({
        key: c.key,
        title: c.primary.title,
        memberIds: c.memberIds,
        errorCount: c.errorCount,
      })),
    [renderedClusters],
  );
  const visibleCheckedTargets = useMemo<MistakeBulkTarget[]>(
    () =>
      visibleCheckedClusters.map((c) => ({
        key: c.key,
        title: c.primary.title,
        memberIds: c.memberIds,
        errorCount: c.errorCount,
      })),
    [visibleCheckedClusters],
  );
  const handleBulkRemovedIds = useCallback((deletedIds: string[]) => {
    const deletedSet = new Set(deletedIds);
    setImageSearchState((prev) =>
      prev ? { ...prev, items: prev.items.filter((m) => !deletedSet.has(m.id)) } : prev,
    );
    setCheckedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of deletedIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, []);
  const bulkDelete = useMistakeBulkDelete({
    visibleTargets: visibleBulkTargets,
    onRemovedIds: handleBulkRemovedIds,
  });

  // 班级/学生/专题/搜索/拍照搜题变化，或「收藏」放宽回全量时立即清空勾选并关闭批删确认框，防止跨筛选或筛选放宽导致共性簇静默膨胀（仅切排序或由全量收窄至收藏保留可见收敛）
  const mistakeScopeKey = `${selectedClassId ?? ''}|${selectedStudentId ?? ''}|${selectedTopicId ?? ''}|${activeSearchQuery}|${imageSearchState?.extractedQuery ?? ''}`;
  const prevFavoriteOnlyRef = useRef(favoriteOnly);
  useLayoutEffect(() => {
    setCheckedIds(new Set());
    bulkDelete.dismissDialog();
  }, [mistakeScopeKey, bulkDelete.dismissDialog]);
  useLayoutEffect(() => {
    const prevFavoriteOnly = prevFavoriteOnlyRef.current;
    prevFavoriteOnlyRef.current = favoriteOnly;
    if (prevFavoriteOnly !== favoriteOnly) {
      bulkDelete.dismissDialog();
      if (prevFavoriteOnly && !favoriteOnly) {
        setCheckedIds(new Set());
      }
    }
  }, [favoriteOnly, bulkDelete.dismissDialog]);

  // 列表稳定加载完成后清理已不可见或已膨胀为非全选簇的勾选 ID，杜绝任何跨筛选/后台刷新导致的误删范围扩大
  useEffect(() => {
    if (isListLoading || isListError) return;
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set<string>();
      for (const c of renderedClusters) {
        if (c.memberIds.length > 0 && c.memberIds.every((id) => prev.has(id))) {
          for (const id of c.memberIds) validIds.add(id);
        }
      }
      if (validIds.size === prev.size) {
        let same = true;
        for (const id of prev) {
          if (!validIds.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return validIds;
    });
  }, [isListLoading, isListError, renderedClusters]);
  const assembleCandidatesFromChecked = useMemo<AssembleCandidateItem[]>(() => {
    const seen = new Set<string>();
    const out: AssembleCandidateItem[] = [];
    for (const cluster of visibleCheckedClusters) {
      const qid =
        cluster.primary.questionId ??
        cluster.members.find((m) => Boolean(m.questionId))?.questionId ??
        null;
      if (!qid || seen.has(qid)) continue;
      seen.add(qid);
      const em = cluster.primary as EnrichedMistakeView;
      const partTotal = em.parts && em.parts.length > 0 ? sumPartsMaxScore(em.parts) : 0;
      out.push({
        questionId: qid,
        title: cluster.primary.title,
        stemLatex: cluster.primary.stemLatex,
        defaultMaxScore: partTotal > 0 ? partTotal : 5,
        parts: em.parts,
        figureKind: em.figureKind,
      });
    }
    return out;
  }, [visibleCheckedClusters]);
  const skippedWithoutQuestionIdCount = useMemo(
    () =>
      visibleCheckedClusters.filter(
        (cluster) =>
          !cluster.primary.questionId && !cluster.members.some((m) => Boolean(m.questionId)),
      ).length,
    [visibleCheckedClusters],
  );

  const toggleClusterChecked = (cluster: MistakeCluster, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const id of cluster.memberIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const c of renderedClusters) {
        for (const id of c.memberIds) {
          if (checked) next.add(id);
          else next.delete(id);
        }
      }
      return next;
    });
  };

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (printOpen) document.body.classList.add('hb-printing-worksheet');
    else document.body.classList.remove('hb-printing-worksheet');
    return () => {
      document.body.classList.remove('hb-printing-worksheet');
    };
  }, [printOpen]);

  useEffect(() => {
    if (visibleCheckedMemberIds.length === 0 && bulkDelete.confirmTargets) {
      bulkDelete.dismissDialog();
    }
  }, [visibleCheckedMemberIds.length, bulkDelete]);

  // 练习卷去重：每道共性题只印 1 次
  const worksheetItems = useMemo(() => {
    if (visibleCheckedClusters.length > 0) {
      return visibleCheckedClusters.map((c) => c.primary);
    }
    return renderedClusters.map((c) => c.primary);
  }, [visibleCheckedClusters, renderedClusters]);

  const worksheetHeading = useMemo(() => {
    if (activeStudentLabel && activeClass) {
      return `${activeClass.name} · ${activeStudentLabel} 错题巩固卷`;
    }
    if (activeStudentLabel) {
      return `${activeStudentLabel} 错题巩固卷`;
    }
    if (activeClass) {
      return `${activeClass.name} 高频错题讲评练习卷`;
    }
    return '班级高频错题巩固练习卷';
  }, [activeClass, activeStudentLabel]);

  // 详情区严格与当前渲染列表同步，并支持首次深链命中
  const selectedCluster = useMemo(() => {
    if (renderedClusters.length === 0) return null;
    if (selectedClusterKey) {
      const hit = renderedClusters.find((c) => c.key === selectedClusterKey);
      if (hit) return hit;
    }
    if (pendingDeepLinkRef.current) {
      const dl = findClusterByDeepLink(renderedClusters, urlId, urlMistakeId, urlQuestionResultId);
      if (dl) return dl;
    }
    return renderedClusters[0];
  }, [renderedClusters, selectedClusterKey, urlId, urlMistakeId, urlQuestionResultId]);

  // 一次性消费深链：滚入视野并短暂脉冲提示，后续切换筛选/搜索绝不再跳回
  useEffect(() => {
    const token = pendingDeepLinkRef.current;
    if (!token || renderedClusters.length === 0) return;
    const target = findClusterByDeepLink(renderedClusters, urlId, urlMistakeId, urlQuestionResultId);
    if (!target) return;
    const el = itemRefs.current.get(target.key);
    if (!el) return;
    consumedDeepLinkRef.current = token;
    pendingDeepLinkRef.current = null;
    setSelectedClusterKey(target.key);
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior });
    }
    if (!prefersReducedMotion) {
      setDeepLinkFlashKey(target.key);
    }
  }, [renderedClusters, prefersReducedMotion, urlId, urlMistakeId, urlQuestionResultId]);

  useEffect(() => {
    if (!deepLinkFlashKey) return;
    const timer = window.setTimeout(() => {
      setDeepLinkFlashKey((cur) => (cur === deepLinkFlashKey ? null : cur));
    }, 700);
    return () => window.clearTimeout(timer);
  }, [deepLinkFlashKey]);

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
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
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
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      setNewMistakeOpen(false);
      resetNewMistakeDraft();
      setImageSearchState(null);
      patchSearchParams(setSearchParams, { q: null, id: null, mistakeId: null, questionResultId: null });
      setSelectedClusterKey(mistakeClusterKey(created));
      setNarrowPane('detail');
      push('已录入新错题', 'success');
    },
    onError: (err) => setNewMistakeFormError((err as Error).message),
    onSettled: () => newMistakeLock.release(),
  });

  const deleteMistakeMutation = useMutation({
    mutationFn: async (cluster: MistakeCluster) => {
      if (cluster.memberIds.length > 1) {
        for (const ids of chunkMistakeIds(cluster.memberIds)) {
          await api.bulkMistakes({ ids, action: 'delete' });
        }
        return cluster.memberIds;
      }
      await api.deleteMistake(cluster.primary.id);
      return [cluster.primary.id];
    },
    onSuccess: (deletedIds) => {
      const deletedSet = new Set(deletedIds);
      setImageSearchState((prev) =>
        prev ? { ...prev, items: prev.items.filter((m) => !deletedSet.has(m.id)) } : prev,
      );
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of deletedIds) next.delete(id);
        return next;
      });
      setDeleteTarget(null);
      setDeleteError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
      push(
        deletedIds.length > 1 ? `已删除该共性错题下的全部 ${deletedIds.length} 条记录` : '错题已删除',
        'info',
      );
    },
    onError: (err) => setDeleteError((err as Error).message),
    onSettled: () => deleteLock.release(),
  });

  const effectiveNarrowPane = selectedCluster ? narrowPane : 'list';

  const onSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = queryInput.trim();
    searchRequestSeqRef.current += 1;
    setImageSearchState(null);
    resetFocusAndScroll();
    setSearchSeq((n) => n + 1);
    patchSearchParams(setSearchParams, {
      q: trimmed || null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const handleClearSearch = () => {
    searchRequestSeqRef.current += 1;
    setQueryInput('');
    setImageSearchState(null);
    resetFocusAndScroll();
    patchSearchParams(setSearchParams, {
      q: null,
      id: null,
      mistakeId: null,
      questionResultId: null,
    });
  };

  const patchLocalMistakeCaches = (updatedInput: MistakeView | MistakeView[]) => {
    const list = Array.isArray(updatedInput) ? updatedInput : [updatedInput];
    const byId = new Map(list.map((item) => [item.id, item]));
    setImageSearchState((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((m) => {
              const hit = byId.get(m.id);
              return hit ? { ...hit, matchMeta: m.matchMeta } : m;
            }),
          }
        : prev,
    );
    queryClient.setQueriesData<MistakeView[]>({ queryKey: ['mistakes'] }, (rows) =>
      Array.isArray(rows)
        ? rows.map((m) => {
            const hit = byId.get(m.id);
            return hit ? { ...hit, matchMeta: m.matchMeta } : m;
          })
        : rows,
    );
  };

  return (
    <div
      className="print-flow flex h-full w-full justify-center overflow-hidden bg-[var(--bg-canvas)]"
      data-narrow-pane={effectiveNarrowPane}
    >
      <div
        data-slot="mistakes-centered-desk"
        className="print-flow mx-auto flex h-full w-full max-w-[1120px] overflow-hidden lg:px-6"
      >
        <div className="print-flow flex h-full w-full overflow-hidden lg:border-x lg:border-[var(--border-default)]">
          {/* 左栏：班级高频错题目录与筛选 */}
          <aside
            data-slot="mistakes-list-pane"
            className={cn(
              'print-flow w-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] lg:w-[360px]',
              effectiveNarrowPane === 'detail' ? 'hidden lg:flex' : 'flex',
            )}
          >
        <div className="space-y-1 border-b border-[var(--border-default)] px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="font-serif text-base font-semibold text-[var(--ink-primary)]">
              班级高频错题
            </h1>
            <div className="no-print flex shrink-0 items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                title="生成可打印错题练习卷"
                aria-label="生成可打印错题练习卷"
                disabled={worksheetItems.length === 0}
                className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                onClick={() => setPrintOpen(true)}
              >
                <Printer className="h-3.5 w-3.5" />
              </Button>
              {!viewingOtherTeacherClass && (
                <Button
                  size="sm"
                  variant="ghost"
                  title="新建专题"
                  aria-label="新建专题"
                  className="max-sm:min-h-[40px] max-sm:min-w-[40px]"
                  onClick={() => {
                    setNewTopicFieldError(undefined);
                    setNewTopicFormError(undefined);
                    setNewTopicOpen(true);
                  }}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                className="whitespace-nowrap max-sm:min-h-[40px]"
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
          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[11px] text-[var(--ink-muted)]">
            {overview ? (
              <span>共 {overview.total} 道共性错题 · 高频共错 {overview.highFrequency} 道</span>
            ) : overviewQuery.isError ? (
              <button type="button" onClick={() => void overviewQuery.refetch()} className="underline">
                总览加载失败，重试
              </button>
            ) : (
              <span>正在统计共性错题…</span>
            )}
            {isFilteredOrSearched && (
              <span className="font-sans font-medium text-[var(--brand-ink)]">
                当前命中 {renderedClusters.length} 题
              </span>
            )}
          </p>
        </div>

        {/* 单一混合搜索框 + 班级/学生/专题筛选 + 高频/最新排序 */}
        <div className="no-print border-b border-[var(--border-default)] p-3 space-y-2.5">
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
              triggerImageSearch(e.dataTransfer.files?.[0]);
            }}
            className={cn(
              'flex items-center gap-1.5 rounded-[4px] transition-colors',
              searchDragOver && 'ring-2 ring-[var(--brand)] bg-[var(--brand-tint)]',
            )}
          >
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索题干、公式片段或考点…"
                aria-label="搜索高频错题"
                className="h-8 max-sm:min-h-[40px] pl-8 pr-7 max-sm:pr-10 sm:text-xs max-sm:text-[16px]"
              />
              {(queryInput || activeSearchQuery || imageSearchState) && (
                <button
                  type="button"
                  aria-label="清空错题搜索"
                  onClick={handleClearSearch}
                  className="absolute right-2 max-sm:right-0 top-1/2 -translate-y-1/2 rounded-[3px] p-0.5 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center text-[var(--ink-muted)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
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
                triggerImageSearch(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              type="button"
              aria-label="拍照搜题"
              title="拍照识别找相似错题"
              loading={imageSearchMutation.isPending}
              disabled={imageSearchMutation.isPending}
              onClick={() => imageSearchInputRef.current?.click()}
              className="h-8 max-sm:min-h-[40px] max-sm:min-w-[40px] px-2.5"
            >
              <Camera className="h-3.5 w-3.5 text-[var(--brand)]" />
            </Button>
            <Button
              size="sm"
              variant="secondary"
              type="submit"
              loading={Boolean(activeSearchQuery) && hybridSearchQuery.isFetching}
              className="h-8 max-sm:min-h-[40px] whitespace-nowrap"
            >
              搜索
            </Button>
          </form>

          {/* 班级与学生筛选行 */}
          {(classes.length > 0 || studentOptions.length > 0 || selectedStudentId) && (
            <div className="grid grid-cols-2 gap-1.5">
              <Select
                aria-label="按班级筛选错题"
                value={selectedClassId ?? ''}
                onValueChange={(val) => setSelectedClassId(val || null)}
                size="sm"
                className="sm:h-7 max-sm:min-h-[40px] sm:text-xs max-sm:text-sm"
                options={[
                  { value: '', label: '全部班级' },
                  ...classes.map((c) => ({ value: c.id, label: c.name })),
                ]}
              />
              <Select
                aria-label="按学生筛选错题"
                value={selectedStudentId ?? ''}
                onValueChange={(val) => setSelectedStudentId(val || null)}
                size="sm"
                className="sm:h-7 max-sm:min-h-[40px] sm:text-xs max-sm:text-sm"
                options={[
                  { value: '', label: '全部学生' },
                  ...studentOptions,
                  ...(selectedStudentId && !studentOptions.some((o) => o.value === selectedStudentId)
                    ? [{ value: selectedStudentId, label: selectedStudentId }]
                    : []),
                ]}
              />
            </div>
          )}

          {/* 排序切换 + 专题与收藏快筛 */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div role="group" aria-label="错题排序方式" className="inline-flex items-center gap-1">
              <ArrowUpDown className="h-3 w-3 text-[var(--ink-muted)]" aria-hidden="true" />
              <button
                type="button"
                aria-pressed={sortBy === 'freq'}
                onClick={() => setSortBy('freq')}
                className={cn(
                  'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                  sortBy === 'freq'
                    ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                )}
              >
                高频优先
              </button>
              <button
                type="button"
                aria-pressed={sortBy === 'latest'}
                onClick={() => setSortBy('latest')}
                className={cn(
                  'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                  sortBy === 'latest'
                    ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                )}
              >
                最新归集
              </button>
            </div>

            <button
              type="button"
              aria-pressed={favoriteOnly}
              onClick={() => setFavoriteOnly((v) => !v)}
              className={cn(
                'rounded-[3px] border px-2 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                favoriteOnly
                  ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
              )}
            >
              ★ 收藏
            </button>
          </div>

          {topics.length > 0 && (
            <div className="space-y-1.5 pt-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={!selectedTopicId && !favoriteOnly}
                  onClick={() => {
                    searchRequestSeqRef.current += 1;
                    setImageSearchState(null);
                    resetFocusAndScroll();
                    patchSearchParams(setSearchParams, {
                      topic: null,
                      fav: null,
                      id: null,
                      mistakeId: null,
                      questionResultId: null,
                    });
                  }}
                  className={cn(
                    'rounded-[3px] border px-2.5 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    !selectedTopicId && !favoriteOnly
                      ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  全部专题
                </button>
                {topics.map((t) => {
                  const isSelected = selectedTopicId === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedTopicId(isSelected ? null : t.id)}
                      className={cn(
                        'rounded-[3px] border px-2.5 py-0.5 max-sm:min-h-[40px] text-[11px] font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                        isSelected
                          ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      {t.title}
                    </button>
                  );
                })}
              </div>
              {selectedTopic && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px]">
                  <span className="truncate text-[var(--ink-secondary)]">
                    专题「<strong className="font-medium text-[var(--ink-primary)]">{selectedTopic.title}</strong>」
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`重命名专题 ${selectedTopic.title}`}
                      onClick={() => {
                        setRenameTopic(selectedTopic);
                        setRenameTopicText(selectedTopic.title);
                        setRenameTopicFieldError(undefined);
                        setRenameTopicFormError(undefined);
                      }}
                      className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:min-w-[40px] justify-center font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                      <span>重命名</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除专题 ${selectedTopic.title}`}
                      onClick={(event) => {
                        deleteTriggerRef.current = event.currentTarget;
                        setDeleteError(undefined);
                        setDeleteTarget({ kind: 'topic', item: selectedTopic });
                      }}
                      className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:min-w-[40px] justify-center font-medium text-[var(--verdict-wrong)] hover:bg-[var(--bg-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      <span>删除</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 学生穿透筛选上下文提示条 */}
        {selectedStudentId && (
          <div
            data-slot="student-filter-banner"
            className="no-print flex items-center justify-between gap-2 border-b border-[var(--brand-border)] bg-[var(--brand-tint)] px-3.5 py-2 text-xs text-[var(--ink-primary)]"
          >
            <span className="truncate font-medium">
              正在查看学生：<strong className="text-[var(--brand-ink)]">{activeStudentLabel}</strong>
              {activeClass ? `（${activeClass.name}）` : ''}
            </span>
            <button
              type="button"
              onClick={() => setSelectedStudentId(null)}
              className="shrink-0 rounded-[3px] max-sm:min-h-[40px] max-sm:px-2 text-[11px] font-medium text-[var(--brand-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
            >
              查看全班
            </button>
          </div>
        )}

        {/* 列表全选条 */}
        <MistakeSelectAllBar
          totalVisible={renderedClusters.length}
          checkedCount={visibleCheckedClusters.length}
          disabled={bulkDelete.hasRunningJobs}
          onToggleAll={toggleSelectAllVisible}
          onClear={() => toggleSelectAllVisible(false)}
        />

        {/* 拍照搜题识别结果横幅 */}
        {imageSearchState && (
          <div className="no-print flex items-start justify-between gap-2 border-b border-[var(--brand-border)] bg-[var(--brand-tint)] px-3.5 py-2 text-[11px]">
            <div className="min-w-0 flex-1 text-[var(--ink-primary)]">
              <span className="font-semibold text-[var(--brand-ink)]">拍照识别：</span>
              <span>「{imageSearchState.extractedSummary}」</span>
              <span className="ml-1 font-mono-data text-[var(--ink-secondary)]">
                · 命中 {imageSearchState.items.length} 道同类错题
              </span>
            </div>
            <button
              type="button"
              aria-label="清除拍照搜题结果"
              onClick={() => {
                searchRequestSeqRef.current += 1;
                setImageSearchState(null);
                resetFocusAndScroll();
              }}
              className="shrink-0 rounded-[4px] p-0.5 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 清爽 1px 细线错题列表（杜绝灰框套白框） */}
        <div ref={listScrollRef} className="print-flow flex-1 overflow-y-auto bg-[var(--bg-surface)]">
          {isListLoading ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              {imageSearchMutation.isPending ? '正在拍照识别并检索相似错题…' : '加载中…'}
            </div>
          ) : isListError ? (
            <div className="p-4 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
              <p className="flex items-center justify-center gap-1 font-medium">
                <AlertCircle className="h-3.5 w-3.5" />
                加载失败
              </p>
              <p>{(listError as Error)?.message}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void (activeSearchQuery ? hybridSearchQuery.refetch() : mistakesQuery.refetch())
                }
              >
                重试
              </Button>
            </div>
          ) : renderedClusters.length === 0 ? (
            <p className="p-6 text-center text-xs text-[var(--ink-muted)]">
              {isFilteredOrSearched ? '暂无符合当前筛选条件的错题。' : '暂无高频错题记录，批改错题会自动归集至此。'}
            </p>
          ) : (
            <ul aria-label="错题列表" className="divide-y divide-[var(--border-default)]">
              {renderedClusters.map((cluster) => {
                const m = cluster.primary;
                const active = cluster.key === selectedCluster?.key;
                const checked =
                  cluster.memberIds.length > 0 && cluster.memberIds.every((id) => checkedIds.has(id));
                const isDeleting = bulkDelete.busy(cluster.key);
                const titleId = `mistake-title-${m.id}`;
                const sourceLabel = formatDeduplicatedMistakeSource(m.source);
                const matchedTerms = cluster.bestMatchMeta?.matchedTerms;
                const studentsSummary = formatClusterStudentsSummary(cluster, 3);
                return (
                  <li
                    key={cluster.key}
                    ref={(node) => {
                      if (node) itemRefs.current.set(cluster.key, node);
                      else itemRefs.current.delete(cluster.key);
                    }}
                    data-mistake-id={m.id}
                    data-cluster-key={cluster.key}
                    data-deeplink-flash={deepLinkFlashKey === cluster.key ? 'true' : undefined}
                    onClick={() => {
                      setSelectedClusterKey(cluster.key);
                      setNarrowPane('detail');
                    }}
                    className={cn(
                      'relative flex items-start gap-2.5 px-3.5 py-3 text-left transition-colors cursor-pointer',
                      active ? 'bg-[var(--brand-tint)]' : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]',
                      deepLinkFlashKey === cluster.key && 'hb-deeplink-pulse',
                      isDeleting && 'opacity-60',
                    )}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 w-[3px] bg-[var(--brand)]"
                      />
                    )}
                    <label
                      className="cursor-pointer max-sm:-m-2 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center max-sm:p-2 sm:pt-0.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={isDeleting}
                        aria-label={`选择错题 ${m.title}`}
                        onCheckedChange={(v) => toggleClusterChecked(cluster, Boolean(v))}
                      />
                    </label>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      aria-labelledby={titleId}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedClusterKey(cluster.key);
                        setNarrowPane('detail');
                      }}
                      className="min-w-0 flex-1 rounded-[3px] text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                    >
                      {/* 第 1 层：标题 + 命中程度 / 含图 / 收藏 */}
                      <span className="flex items-start justify-between gap-1.5">
                        <span
                          id={titleId}
                          className="truncate text-[13px] font-semibold leading-snug text-[var(--ink-primary)]"
                        >
                          {renderHighlightedText(m.title, matchedTerms)}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {cluster.bestMatchMeta && (
                            <span
                              className={cn(
                                'inline-flex items-center rounded-[3px] border px-1.5 py-0.5 font-mono-data text-[10px] font-medium leading-none',
                                matchTierBadgeClass(cluster.bestMatchMeta.tier),
                              )}
                            >
                              {cluster.bestMatchMeta.label} {cluster.bestMatchMeta.score}%
                            </span>
                          )}
                          {cluster.hasFigure && (
                            <Badge tone="info" className="px-1.5 py-0 text-[10px]">
                              <ImageIcon className="mr-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                              含图
                            </Badge>
                          )}
                          {cluster.members.some((member) => member.favorite) && (
                            <Star className="h-3.5 w-3.5 shrink-0 fill-[var(--verdict-review)] text-[var(--verdict-review)]" />
                          )}
                        </span>
                      </span>

                      {/* 第 2 层：醒目共性失分人数与累计错次标签 */}
                      {(studentsSummary || (m.attemptCount ?? 1) > 1) && (
                        <span className="mt-1.5 flex flex-wrap items-center gap-1">
                          {studentsSummary && (
                            <span
                              className={cn(
                                'inline-flex max-w-full items-center gap-1 rounded-[3px] border px-1.5 py-0.5 text-[11px] font-medium leading-4',
                                cluster.errorCount >= 2
                                  ? 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]'
                                  : 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]',
                              )}
                            >
                              <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{studentsSummary}</span>
                            </span>
                          )}
                          {(m.attemptCount ?? 1) > 1 && (
                            <span className="inline-flex items-center rounded-[3px] border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-1.5 py-0.5 font-mono-data text-[10.5px] font-semibold leading-4 text-[var(--verdict-wrong)]">
                              累计错 {m.attemptCount} 次
                            </span>
                          )}
                        </span>
                      )}

                      {/* 第 3 层：2 行清晰可读公式摘要 */}
                      <span className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
                        {renderHighlightedText(formatMathSummaryText(m.stemLatex), matchedTerms)}
                      </span>

                      {/* 第 4 层：来源批次与归集时间 */}
                      {sourceLabel && (
                        <span
                          className="mt-1.5 block truncate text-[11px] text-[var(--ink-secondary)]"
                          title={`${sourceLabel}${m.source?.page ? ` · P${m.source.page}` : ''}`}
                        >
                          来源：{sourceLabel}
                          {m.source?.page ? ` · P${m.source.page}` : ''}
                        </span>
                      )}
                      <span className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]">
                        <span>{formatDateTime(cluster.latestCreatedAt)}</span>
                        {cluster.classNames.length > 0 && <span>{cluster.classNames[0]}</span>}
                        {m.paperQuestionId && <span>已联原题</span>}
                        {(m.similarItems?.length ?? 0) > 0 && <span>变式 {m.similarItems.length}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* 底部批量操作条（严格只作用于当前可见的已选题） */}
        <MistakeBulkBar
          visibleCheckedTargets={visibleCheckedTargets}
          bulkDelete={bulkDelete}
          topics={topics}
          bulkTopicId={bulkTopicId}
          onBulkTopicIdChange={setBulkTopicId}
          topicPending={bulkMutation.isPending}
          onApplyTopic={() =>
            bulkTopicId &&
            bulkMutation.mutate({
              ids: visibleCheckedMemberIds,
              action: 'add_topic',
              topicId: bulkTopicId,
            })
          }
          onAssemble={() => {
            if (assembleCandidatesFromChecked.length === 0) {
              push('所选错题还未关联题库原题，可点击「出练习卷」直接打印或先匹配原题', 'info');
              return;
            }
            if (skippedWithoutQuestionIdCount > 0) {
              push(
                `已跳过 ${skippedWithoutQuestionIdCount} 条未关联题库的历史错题，其余题目已加入组卷清单`,
                'info',
              );
            }
            setAssembleOpen(true);
          }}
          onOpenPrint={() => setPrintOpen(true)}
          onClearSelection={() => setCheckedIds(new Set())}
        />
      </aside>

      {/* 右栏详情：清爽单页纸面排版 */}
      <div
        data-slot="mistakes-detail-pane"
        className={cn(
          'print-flow min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-4 lg:p-6',
          effectiveNarrowPane === 'list' ? 'hidden lg:block' : 'block',
        )}
      >
        {selectedCluster && (
          <div className="no-print mx-auto mb-3 flex max-w-3xl items-center justify-between gap-2 lg:hidden">
            <Button
              size="sm"
              variant="secondary"
              className="max-sm:min-h-[40px]"
              onClick={() => setNarrowPane('list')}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回错题列表
            </Button>
            <span className="truncate font-mono-data text-[11px] text-[var(--ink-muted)]">
              共 {renderedClusters.length} 题
            </span>
          </div>
        )}

        {!selectedCluster ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<BookmarkCheck className="h-7 w-7" />}
              title="选择或录入一道错题"
              description="全班阅卷产生的错题会自动按题归集于此，便于备课讲评、抽样错解与一键组卷打印。"
              action={
                <Button
                  variant="primary"
                  className="max-sm:min-h-[40px]"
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
            key={`${selectedCluster.key}:${selectedCluster.primary.id}`}
            cluster={selectedCluster}
            topics={topics}
            inWorksheet={
              selectedCluster.memberIds.length > 0 &&
              selectedCluster.memberIds.every((id) => checkedIds.has(id))
            }
            deleting={bulkDelete.busy(selectedCluster.key)}
            onToggleWorksheet={() =>
              toggleClusterChecked(
                selectedCluster,
                !(
                  selectedCluster.memberIds.length > 0 &&
                  selectedCluster.memberIds.every((id) => checkedIds.has(id))
                ),
              )
            }
            onOpenPrintWorksheet={() => {
              if (!selectedCluster.memberIds.some((id) => checkedIds.has(id))) {
                toggleClusterChecked(selectedCluster, true);
              }
              setPrintOpen(true);
            }}
            onUpdated={patchLocalMistakeCaches}
            onRequestDelete={(cluster, trigger) => {
              deleteTriggerRef.current = trigger ?? null;
              setDeleteError(undefined);
              setDeleteTarget({ kind: 'mistake', cluster });
            }}
          />
        )}
      </div>
        </div>
      </div>

      {/* 打印练习卷 Portal */}
      {typeof document !== 'undefined' &&
        printOpen &&
        createPortal(
          <div className="print-only-worksheet">
            <WorksheetPrintBody
              heading={worksheetHeading}
              subtitle={`共 ${worksheetItems.length} 题 · 姓名：____________ · 日期：____________`}
              items={worksheetItems.map(
                (m): PrintableWorksheetItem => ({
                  key: `print-${m.id}`,
                  title: m.title,
                  questionId: m.questionId,
                  stemLatex: m.stemLatex,
                  figureImageUrl: m.figureImageKey ? api.mistakeFigureUrl(m.id, m.figureImageKey) : null,
                  figureSvg: m.figureSvg,
                  figureMode: m.figureMode,
                  figureKind: m.figureKind,
                  structuredOptions: m.structuredOptions,
                  optionsJson: m.optionsJson,
                  optionLayout: m.optionLayout,
                  parts: m.parts,
                  studentWrongLatex: m.studentWrongLatex,
                  studentWrongLabel: '典型错解',
                  analysisLatex: m.analysisLatex,
                }),
              )}
              includeAnswers={printWithAnswers}
              isPrintPortal
            />
          </div>,
          document.body,
        )}

      {/* 从班级高频错题一键零拷贝组班级巩固卷 */}
      <AssemblePaperModal
        open={assembleOpen}
        onOpenChange={setAssembleOpen}
        items={assembleCandidatesFromChecked}
        defaultTitle={`班级高频错题巩固卷（${assembleCandidatesFromChecked.length} 题）`}
        onAssembled={(res) => {
          setCheckedIds(new Set());
          push(`已生成「${res.paper.title}」（共 ${res.questions.length} 题）`, 'success', {
            action: {
              label: '编辑试卷',
              onClick: () => navigate(`/papers/${res.paper.id}`),
            },
          });
        }}
      />

      {/* 批量删除二次确认 */}
      <MistakeBulkDeleteDialog bulkDelete={bulkDelete} />

      {/* 印刷级错题练习卷打印与导出抽屉 */}
      <Sheet
        open={printOpen}
        onOpenChange={(open) => {
          if (!open) {
            worksheetExportAbortRef.current?.abort();
            worksheetExportAbortRef.current = null;
            setExportingWorksheet(false);
          }
          setPrintOpen(open);
        }}
      >
        <SheetContent
          title={`${worksheetHeading}（共 ${worksheetItems.length} 题）`}
          description="高清公式与清晰配图排版，支持直接打印为 A4 PDF 或导出源码"
          descriptionClassName="max-sm:hidden"
          widthClass="max-w-4xl"
          headerRight={
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none max-sm:min-h-[40px] max-sm:py-1">
                <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                <span>含答案与解析（卷末换页）</span>
              </label>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={exportingWorksheet}
                    disabled={exportingWorksheet || worksheetItems.length === 0}
                    className="max-sm:min-h-[40px]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出
                    <ChevronDown className="h-3 w-3 opacity-70" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={exportingWorksheet || worksheetItems.length === 0}
                    onSelect={() => {
                      const includeAnswers = printWithAnswers;
                      worksheetExportAbortRef.current?.abort();
                      const controller = new AbortController();
                      worksheetExportAbortRef.current = controller;
                      setExportingWorksheet(true);
                      void paperExportApi
                        .downloadWorksheetExport(
                          {
                            title: worksheetHeading,
                            format: 'tex_zip' satisfies WorksheetExportFormat,
                            includeAnswers,
                            mistakeIds: worksheetItems.map((m) => m.id),
                          },
                          { signal: controller.signal },
                        )
                        .then(() => {
                          if (controller.signal.aborted) return;
                          push(
                            includeAnswers
                              ? '已打包导出 LaTeX 含图压缩包（含 figures/ 目录与卷末答案）'
                              : '已打包导出 LaTeX 含图压缩包（纯试题版，含 figures/ 目录）',
                            'success',
                          );
                        })
                        .catch((err) => {
                          if (
                            controller.signal.aborted ||
                            err instanceof StaleSessionError ||
                            (err as { name?: string })?.name === 'AbortError'
                          ) {
                            return;
                          }
                          push((err as Error).message || '导出失败', 'error');
                        })
                        .finally(() => {
                          if (worksheetExportAbortRef.current === controller) {
                            setExportingWorksheet(false);
                          }
                        });
                    }}
                  >
                    导出 LaTeX 含图包 (.zip)
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={exportingWorksheet || worksheetItems.length === 0}
                    onSelect={() => {
                      const includeAnswers = printWithAnswers;
                      worksheetExportAbortRef.current?.abort();
                      const controller = new AbortController();
                      worksheetExportAbortRef.current = controller;
                      setExportingWorksheet(true);
                      void paperExportApi
                        .downloadWorksheetExport(
                          {
                            title: worksheetHeading,
                            format: 'md_zip' satisfies WorksheetExportFormat,
                            includeAnswers,
                            mistakeIds: worksheetItems.map((m) => m.id),
                          },
                          { signal: controller.signal },
                        )
                        .then(() => {
                          if (controller.signal.aborted) return;
                          push(
                            includeAnswers
                              ? '已打包导出 Markdown 含图压缩包（含 figures/ 目录与卷末答案）'
                              : '已打包导出 Markdown 含图压缩包（纯试题版，含 figures/ 目录）',
                            'success',
                          );
                        })
                        .catch((err) => {
                          if (
                            controller.signal.aborted ||
                            err instanceof StaleSessionError ||
                            (err as { name?: string })?.name === 'AbortError'
                          ) {
                            return;
                          }
                          push((err as Error).message || '导出失败', 'error');
                        })
                        .finally(() => {
                          if (worksheetExportAbortRef.current === controller) {
                            setExportingWorksheet(false);
                          }
                        });
                    }}
                  >
                    导出 Markdown 含图包 (.zip)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                size="sm"
                variant="brand"
                className="max-sm:min-h-[40px]"
                onClick={() => window.print()}
              >
                <Printer className="h-3.5 w-3.5" />
                打印 / 存为 PDF
              </Button>
            </div>
          }
        >
          <WorksheetPrintBody
            heading={worksheetHeading}
            subtitle={`共 ${worksheetItems.length} 题 · 姓名：____________ · 日期：____________`}
            items={worksheetItems.map(
              (m): PrintableWorksheetItem => ({
                key: m.id,
                title: m.title,
                questionId: m.questionId,
                stemLatex: m.stemLatex,
                figureImageUrl: m.figureImageKey ? api.mistakeFigureUrl(m.id, m.figureImageKey) : null,
                figureSvg: m.figureSvg,
                figureMode: m.figureMode,
                figureKind: m.figureKind,
                structuredOptions: m.structuredOptions,
                optionsJson: m.optionsJson,
                optionLayout: m.optionLayout,
                parts: m.parts,
                studentWrongLatex: m.studentWrongLatex,
                studentWrongLabel: '典型错解',
                analysisLatex: m.analysisLatex,
              }),
            )}
            includeAnswers={printWithAnswers}
          />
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
            const firstInvalid = errors.title
              ? 'new-mistake-title'
              : errors.stem
                ? 'new-mistake-stem'
                : null;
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
              className={cn(
                'rounded-[6px] border border-dashed p-3 space-y-2 transition-colors',
                mPhotoDragOver
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
              )}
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
                  className="max-sm:min-h-[40px]"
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
                <div className="flex items-center gap-2 rounded-[4px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] px-2.5 py-2 text-xs text-[var(--verdict-info)]">
                  <Spinner className="h-3.5 w-3.5" />
                  <span>正在识别题干、公式、参考解析并检测高频错题/题库相似题…</span>
                </div>
              )}
            </div>
          )}

          {/* 相似错题防重提醒 */}
          {mRecognized && mRecognized.similarMistakes.length > 0 && (
            <div
              role="status"
              data-slot="mistake-duplicate-warning"
              className="rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] p-3 text-xs text-[var(--ink-primary)] space-y-1.5"
            >
              <div className="flex items-center gap-1.5 font-semibold text-[var(--verdict-review)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>高频错题已有 {mRecognized.similarMistakes.length} 道相似错题，可直接查看避免重复录入</span>
              </div>
              <ul className="divide-y divide-[var(--verdict-review-border)]">
                {mRecognized.similarMistakes.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold text-[var(--ink-primary)]">{item.title}</span>
                      <span className="ml-2 inline-block whitespace-nowrap font-mono-data text-[10px] text-[var(--verdict-review)]">
                        相似度 {item.score}%
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px] text-[var(--brand-ink)]"
                      onClick={() => {
                        searchRequestSeqRef.current += 1;
                        consumedDeepLinkRef.current = null;
                        pendingDeepLinkRef.current = `id:${item.id}`;
                        setNewMistakeOpen(false);
                        resetNewMistakeDraft();
                        setImageSearchState(null);
                        patchSearchParams(setSearchParams, {
                          q: null,
                          classId: null,
                          studentId: null,
                          topic: null,
                          fav: null,
                          mistakeId: null,
                          questionResultId: null,
                          id: item.id,
                        });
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

          {/* 命中题库原题提示 */}
          {mRecognized && mRecognized.similarPaperQuestions.length > 0 && (
            <div
              role="status"
              data-slot="mistake-paper-match-bar"
              className="rounded-[6px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] p-3 text-xs space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--verdict-info)]">
                  命中 {mRecognized.similarPaperQuestions.length} 道题库原题，可一键关联
                </span>
                {mLinkedPaperQuestionId && <Badge tone="info">已关联题库原题</Badge>}
              </div>
              <ul className="divide-y divide-[var(--verdict-info-border)]">
                {mRecognized.similarPaperQuestions.map((item) => {
                  const linked = mLinkedPaperQuestionId === item.id;
                  return (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11px]"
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
            <div className="border-l-2 border-[var(--brand-border)] pl-3 py-1 text-xs">
              <p className="mb-1 text-[10px] font-medium text-[var(--ink-muted)]">公式渲染预览</p>
              <MathText text={mStem} />
            </div>
          )}

          {mRecognized?.croppedFigure && (
            <div className="rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-primary)] cursor-pointer select-none">
                  <Checkbox checked={mKeepFigure} onCheckedChange={(v) => setMKeepFigure(Boolean(v))} />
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
              placeholder="拍照识别后自动填充，也可手动补充讲评要点…"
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
            renameTopicLock.trigger(() =>
              renameTopicMutation.mutate({ id: renameTopic.id, title: trimmed }),
            );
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

      {/* 删除单条错题 / 删除专题二次确认 */}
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
        onCloseAutoFocus={(event) => {
          const button = deleteTriggerRef.current;
          deleteTriggerRef.current = null;
          if (button?.isConnected && !button.disabled) {
            event.preventDefault();
            button.focus({ preventScroll: true });
            return;
          }
          const fallback =
            document.querySelector<HTMLElement>('[aria-label="全选当前列表"]:not([disabled])') ??
            document.querySelector<HTMLElement>('[aria-label="搜索高频错题"]');
          if (fallback?.isConnected) {
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }
        }}
        title={
          deleteTarget?.kind === 'topic'
            ? `确认删除专题「${deleteTarget.item.title}」？`
            : `确认永久删除错题「${deleteTarget?.cluster.primary.title ?? ''}」？`
        }
        description={
          deleteTarget?.kind === 'topic'
            ? '删除专题不会删除其下错题，但会移除所有错题对该专题的归类标签。'
            : deleteTarget && deleteTarget.cluster.memberIds.length > 1
              ? `将移除该共性错题下的全部 ${deleteTarget.cluster.memberIds.length} 条学生错题记录，关联批注与变式题也将一并移除，操作不可撤销。`
              : '该操作不可撤销，关联的批注记录也将一并移除。'
        }
        confirmLabel="确认删除"
        loading={deleteMistakeMutation.isPending || deleteTopicMutation.isPending || deleteLock.locked}
        error={deleteError}
        onConfirm={() => {
          if (!deleteTarget) return;
          setDeleteError(undefined);
          deleteLock.trigger(() => {
            if (deleteTarget.kind === 'topic') deleteTopicMutation.mutate(deleteTarget.item.id);
            else deleteMistakeMutation.mutate(deleteTarget.cluster);
          });
        }}
      />
    </div>
  );
}
