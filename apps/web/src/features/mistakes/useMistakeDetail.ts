import { useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type MistakeView, type PaperQuestion, type Topic } from '@hongbi/schema';
import { api, type EnrichedMistakeView } from '@/lib/api';
import { formatDeduplicatedMistakeSource } from '@/lib/mistakesApi';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';

import {
  type MistakeCluster,
  isSilentRequestError,
  hasMistakeFigure,
  buildMistakeSourceHref,
  formatClusterStudentsSummary,
} from './clusters';
import { useMistakeHints } from './useMistakeHints';

export function useMistakeDetail({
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

  const similarLock = useSubmitLock();
  const noteLock = useSubmitLock();
  const [candidates, setCandidates] = useState<PaperQuestion[] | null>(null);
  const [teacherNoteText, setTeacherNoteText] = useState('');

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

  const hints = useMistakeHints(mistake, activeIdRef, setTeacherNoteText);

  return {
    cluster, topics, inWorksheet, deleting, onToggleWorksheet, onOpenPrintWorksheet,
    onRequestDelete, mistake, figureHolder, isClusterFavorited, editing, setEditing, editTitle,
    setEditTitle, editStem, setEditStem, editWrong, setEditWrong, editAnalysis, setEditAnalysis,
    similarLock, noteLock, candidates, setCandidates, teacherNoteText, setTeacherNoteText,
    saveBodyMutation, patchMetaMutation, matchPaperMutation, similarMutation, teacherNoteMutation,
    handleSaveBody, primarySourceHref, primarySourceSummary, enrichedPrimary, maxAttemptCount,
    wrongSamples, studentsHeadline, ...hints,
  };
}

export type MistakeDetail = ReturnType<typeof useMistakeDetail>;
