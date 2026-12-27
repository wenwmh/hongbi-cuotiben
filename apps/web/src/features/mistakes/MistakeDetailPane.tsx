import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type MistakeView, type PaperQuestion, type Topic } from '@hongbi/schema';
import {
  BookCopy,
  Check,
  ExternalLink,
  Image as ImageIcon,
  Lightbulb,
  Link2,
  Maximize2,
  Pencil,
  Plus,
  Printer,
  Save,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { api, type EnrichedMistakeView } from '@/lib/api';
import { resolveAllowedMimeAsync } from '@/lib/files';
import { formatDeduplicatedMistakeSource, matchTierBadgeClass } from '@/lib/mistakesApi';
import { formatDateTime } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { AnswerSlicePreview, CompositeQuestionView } from '@/components/CompositeQuestionView';
import { Badge, Button, Input, Textarea } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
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
  type MistakeCluster,
  isSilentRequestError,
  extractStudentName,
  hasMistakeFigure,
  buildMistakeSourceHref,
  formatClusterStudentsSummary,
} from './clusters';
/** 清爽单页纸面排版详情组件（无框套框：原题与配图 → 典型学生错解抽样 → 标准解析与教师批注 → 备课讲评动作） */
export function MistakeDetailPane({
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
            <Lightbulb className="h-3.5 w-3.5 text-[var(--brand)]" />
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
