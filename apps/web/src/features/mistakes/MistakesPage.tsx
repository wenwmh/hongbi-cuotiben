import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Mistake, PaperQuestion, Topic } from '@hongbi/schema';
import {
  BookmarkCheck,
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
  Link2,
} from 'lucide-react';
import { api, type SimilarPracticeResponse } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { MathText } from '@/components/MathText';
import { SvgFigure } from '@/components/SvgFigure';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  ModalDialog,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

/** 按 mistake.id 强隔离的详情子组件；正文编辑与收藏/专题元数据 PATCH 完全分离，互不覆盖草稿 */
function MistakeDetailPane({
  mistake,
  topics,
  onUpdated,
  onRequestDelete,
}: {
  mistake: Mistake;
  topics: Topic[];
  onUpdated: (updated: Mistake) => void;
  onRequestDelete: (m: Mistake) => void;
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

  const [hintText, setHintText] = useState<string | null>(null);
  const [similarResult, setSimilarResult] = useState<SimilarPracticeResponse | null>(null);
  const [candidates, setCandidates] = useState<PaperQuestion[] | null>(null);
  const [correctionAnswer, setCorrectionAnswer] = useState('');
  const [correctionNote, setCorrectionNote] = useState('');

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
    onError: (err) => push((err as Error).message, 'error'),
  });

  // 独立用于收藏/专题/绑定题库原题的元数据 mutation，不关闭正文编辑器、不覆盖草稿
  const patchMetaMutation = useMutation({
    mutationFn: (body: { favorite?: boolean; topicIds?: string[]; paperQuestionId?: string | null }) =>
      api.updateMistake(mistake.id, body),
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
    onError: (err) => push((err as Error).message, 'error'),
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
    onError: (err) => push((err as Error).message, 'error'),
  });

  const hintMutation = useMutation({
    mutationFn: () => api.getMistakeHint(mistake.id),
    onSuccess: (res) => {
      if (activeIdRef.current === mistake.id) setHintText(res.hint);
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const similarMutation = useMutation({
    mutationFn: () => api.generateSimilarPractice(mistake.id),
    onSuccess: (res) => {
      if (activeIdRef.current === mistake.id) setSimilarResult(res);
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const correctionMutation = useMutation({
    mutationFn: () =>
      api.addMistakeCorrection(mistake.id, {
        answer: correctionAnswer.trim(),
        note: correctionNote.trim() || undefined,
      }),
    onSuccess: (entry) => {
      if (activeIdRef.current === mistake.id) {
        setCorrectionAnswer('');
        setCorrectionNote('');
        onUpdated({ ...mistake, corrections: [...mistake.corrections, entry] });
      }
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push('订正记录已保存', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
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

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Card className="p-5 space-y-3.5">
        <div className="flex items-start justify-between gap-3">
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
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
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
                      ? 'border-[var(--brand)] bg-[var(--verdict-wrong-tint)] text-[var(--brand)]'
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
              <div className="mt-2">
                <SvgFigure svg={mistake.figureSvg} />
              </div>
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
            loading={hintMutation.isPending}
            onClick={() => hintMutation.mutate()}
          >
            <Lightbulb className="h-3.5 w-3.5 text-[var(--verdict-review)]" />
            防泄题提示
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={similarMutation.isPending}
            onClick={() => similarMutation.mutate()}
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

        {hintText && (
          <div className="rounded-lg border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] p-3 text-xs space-y-1">
            <p className="font-semibold text-[var(--verdict-review)]">防泄题启发提示</p>
            <MathText text={hintText} />
          </div>
        )}

        {similarResult && (
          <div className="rounded-lg border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)]/60 p-3.5 text-xs space-y-2">
            <p className="font-semibold text-[var(--verdict-info)]">AI 生成同型变式练习</p>
            <div className="text-sm text-[var(--ink-primary)]">
              <MathText text={similarResult.stemLatex} />
            </div>
            {similarResult.answerLatex && (
              <details className="rounded border border-[var(--border-default)] bg-white p-2">
                <summary className="cursor-pointer font-medium text-[var(--verdict-correct)]">
                  查看参考答案与解析
                </summary>
                <div className="mt-1.5 space-y-1">
                  <p>
                    <strong>答案：</strong>
                    <MathText text={similarResult.answerLatex} />
                  </p>
                  {similarResult.analysisLatex && (
                    <p>
                      <strong>解析：</strong>
                      <MathText text={similarResult.analysisLatex} />
                    </p>
                  )}
                </div>
              </details>
            )}
          </div>
        )}
      </Card>

      {/* 订正记录 */}
      <Card className="p-5 space-y-3">
        <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
          订正历程（{mistake.corrections.length}）
        </h3>
        {mistake.corrections.length > 0 && (
          <ol className="space-y-2">
            {mistake.corrections.map((c, idx) => (
              <li
                key={idx}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--verdict-correct)]">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    第 {idx + 1} 次订正
                  </span>
                  <span className="font-mono-data">{formatDateTime(c.createdAt)}</span>
                </div>
                <div className="text-[var(--ink-primary)]">
                  <MathText text={c.answer} />
                </div>
                {c.note && <p className="text-[11px] text-[var(--ink-secondary)]">备注：{c.note}</p>}
              </li>
            ))}
          </ol>
        )}

        <div className="space-y-2">
          <Textarea
            rows={3}
            value={correctionAnswer}
            onChange={(e) => setCorrectionAnswer(e.target.value)}
            placeholder="记录正确解题过程或订正答案（支持 LaTeX 公式）…"
          />
          <div className="flex items-center gap-2">
            <Input
              value={correctionNote}
              onChange={(e) => setCorrectionNote(e.target.value)}
              placeholder="错因复盘备注（可选）"
              className="h-8 flex-1 text-xs"
            />
            <Button
              size="sm"
              variant="primary"
              disabled={!correctionAnswer.trim()}
              loading={correctionMutation.isPending}
              onClick={() => correctionMutation.mutate()}
            >
              提交订正
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

export function MistakesPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [searchMode, setSearchMode] = useState<'keyword' | 'hybrid'>('keyword');
  const [queryInput, setQueryInput] = useState('');
  const [keywordFilter, setKeywordFilter] = useState('');
  const [hybridResults, setHybridResults] = useState<Mistake[] | null>(null);
  const [selectedMistakeId, setSelectedMistakeId] = useState<string | null>(null);

  // 弹窗状态
  const [newMistakeOpen, setNewMistakeOpen] = useState(false);
  const [mTitle, setMTitle] = useState('');
  const [mStem, setMStem] = useState('');
  const [mTopicId, setMTopicId] = useState('');

  const [newTopicOpen, setNewTopicOpen] = useState(false);
  const [tTitle, setTTitle] = useState('');

  const [renameTopic, setRenameTopic] = useState<Topic | null>(null);
  const [renameTopicText, setRenameTopicText] = useState('');

  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'mistake'; item: Mistake } | { kind: 'topic'; item: Topic } | null
  >(null);

  const topicsQuery = useQuery({ queryKey: ['topics'], queryFn: api.listTopics });

  // 仅负责常规列表，不会在语义模式下悄悄触发付费 Embedding
  const mistakesQuery = useQuery({
    queryKey: ['mistakes', 'list', { topicId: selectedTopicId, favorite: favoriteOnly, q: keywordFilter }],
    queryFn: () =>
      api.listMistakes({
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        q: keywordFilter || undefined,
      }),
    enabled: searchMode === 'keyword',
  });

  // 混合语义检索由用户显式点击提交触发（叠加专题和收藏筛选，绝不在普通刷新时自动重发）
  const hybridSearchMutation = useMutation({
    mutationFn: () =>
      api.searchMistakes({
        q: queryInput.trim(),
        mode: 'hybrid',
        topicId: selectedTopicId ?? undefined,
        favorite: favoriteOnly ? true : undefined,
        limit: 40,
      }),
    onSuccess: (rows) => setHybridResults(rows),
    onError: (err) => push((err as Error).message, 'error'),
  });

  const list: Mistake[] = useMemo(() => {
    if (searchMode === 'hybrid') return hybridResults ?? [];
    return mistakesQuery.data ?? [];
  }, [searchMode, hybridResults, mistakesQuery.data]);

  const selected = useMemo(
    () => list.find((m) => m.id === selectedMistakeId) ?? list[0] ?? null,
    [list, selectedMistakeId],
  );

  const createTopicMutation = useMutation({
    mutationFn: () => api.createTopic(tTitle.trim()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setNewTopicOpen(false);
      setTTitle('');
      push('专题已创建', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const renameTopicMutation = useMutation({
    mutationFn: () => api.updateTopic(renameTopic!.id, renameTopicText.trim()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setRenameTopic(null);
      setRenameTopicText('');
      push('专题名称已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteTopicMutation = useMutation({
    mutationFn: (id: string) => api.deleteTopic(id),
    onSuccess: (_, id) => {
      if (selectedTopicId === id) setSelectedTopicId(null);
      setHybridResults((prev) =>
        prev ? prev.map((m) => ({ ...m, topicIds: m.topicIds.filter((tid) => tid !== id) })) : prev,
      );
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push('专题已删除', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const createMistakeMutation = useMutation({
    mutationFn: () =>
      api.createMistake({
        title: mTitle.trim(),
        stemLatex: mStem.trim(),
        topicIds: mTopicId ? [mTopicId] : [],
        favorite: false,
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      setNewMistakeOpen(false);
      setMTitle('');
      setMStem('');
      setSearchMode('keyword');
      setSelectedMistakeId(created.id);
      push('已录入新错题', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteMistakeMutation = useMutation({
    mutationFn: (id: string) => api.deleteMistake(id),
    onSuccess: (_, id) => {
      if (selectedMistakeId === id) setSelectedMistakeId(null);
      setHybridResults((prev) => (prev ? prev.filter((m) => m.id !== id) : prev));
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['mistakes', 'list'] });
      push('错题已删除', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const topics = topicsQuery.data ?? [];

  const onSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchMode === 'hybrid') {
      if (!queryInput.trim()) return;
      hybridSearchMutation.mutate();
    } else {
      setKeywordFilter(queryInput.trim());
    }
  };

  return (
    <div className="flex h-full overflow-hidden">
      {/* 左栏 */}
      <aside className="flex w-80 shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between border-b border-[var(--border-default)] px-4 py-3.5">
          <h1 className="font-display text-base font-semibold">错题本</h1>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" title="新建专题" onClick={() => setNewTopicOpen(true)}>
              <FolderPlus className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setNewMistakeOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              录入
            </Button>
          </div>
        </div>

        <div className="border-b border-[var(--border-default)] p-3 space-y-2">
          <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSearchMode('keyword')}
              className={`flex-1 rounded py-1 font-medium cursor-pointer ${
                searchMode === 'keyword'
                  ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs'
                  : 'text-[var(--ink-muted)]'
              }`}
            >
              关键词筛选
            </button>
            <button
              type="button"
              onClick={() => setSearchMode('hybrid')}
              className={`flex-1 rounded py-1 font-medium cursor-pointer ${
                searchMode === 'hybrid'
                  ? 'bg-[var(--bg-surface)] text-[var(--verdict-info)] shadow-2xs'
                  : 'text-[var(--ink-muted)]'
              }`}
            >
              <Sparkles className="mr-0.5 inline h-3 w-3" />
              混合语义检索
            </button>
          </div>

          <form onSubmit={onSearchSubmit} className="flex gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder={searchMode === 'hybrid' ? '输入题意按向量+关键词检索…' : '搜索标题或题干…'}
                className="h-8 pl-8 text-xs"
              />
            </div>
            <Button
              size="sm"
              variant="secondary"
              type="submit"
              loading={hybridSearchMutation.isPending}
            >
              查
            </Button>
          </form>

          {/* 专题筛选 */}
          <div className="flex flex-wrap gap-1 pt-0.5">
            <button
              type="button"
              onClick={() => {
                setSelectedTopicId(null);
                setFavoriteOnly(false);
              }}
              className={`rounded-full px-2 py-0.5 text-[11px] cursor-pointer ${
                !selectedTopicId && !favoriteOnly
                  ? 'bg-[var(--brand)] text-white'
                  : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]'
              }`}
            >
              全部
            </button>
            <button
              type="button"
              onClick={() => setFavoriteOnly((v) => !v)}
              className={`rounded-full px-2 py-0.5 text-[11px] cursor-pointer ${
                favoriteOnly
                  ? 'bg-[var(--verdict-review)] text-white'
                  : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]'
              }`}
            >
              ★ 收藏
            </button>
            {topics.map((t) => (
              <span
                key={t.id}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                  selectedTopicId === t.id
                    ? 'bg-[var(--verdict-info)] text-white'
                    : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]'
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
                  }}
                  className="opacity-70 hover:opacity-100 cursor-pointer"
                >
                  <Pencil className="h-2.5 w-2.5" />
                </button>
                <button
                  type="button"
                  aria-label={`删除专题 ${t.title}`}
                  onClick={() => setDeleteTarget({ kind: 'topic', item: t })}
                  className="opacity-70 hover:opacity-100 cursor-pointer"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>

        {/* 错题列表 */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {searchMode === 'hybrid' && hybridResults === null && !hybridSearchMutation.isPending ? (
            <p className="p-6 text-center text-xs text-[var(--ink-muted)]">
              输入错题描述或公式并点击「查」执行混合语义检索。
            </p>
          ) : (searchMode === 'hybrid' ? hybridSearchMutation.isPending : mistakesQuery.isLoading) ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--ink-muted)]">
              <Spinner className="mr-2" />
              加载中…
            </div>
          ) : searchMode === 'keyword' && mistakesQuery.isError ? (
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
          ) : list.length === 0 ? (
            <p className="p-6 text-center text-xs text-[var(--ink-muted)]">暂无符合条件的错题。</p>
          ) : (
            list.map((m) => {
              const active = m.id === selected?.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSelectedMistakeId(m.id)}
                  className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                    active
                      ? 'border-[var(--brand)] bg-[var(--verdict-wrong-tint)]/45'
                      : 'border-transparent hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <p className="truncate text-xs font-semibold text-[var(--ink-primary)]">{m.title}</p>
                    {m.favorite && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] text-[var(--ink-muted)]">{m.stemLatex}</p>
                  <p className="mt-1 font-mono-data text-[10px] text-[var(--ink-muted)]">
                    {m.paperQuestionId ? '已关联原题 · ' : ''}订正 {m.corrections.length} 次
                  </p>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* 右栏详情 */}
      <div className="flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-6">
        {!selected ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<BookmarkCheck className="h-7 w-7" />}
              title="选择或录入一道错题"
              description="整卷批改产生的错题会自动同步于此；支持 pgvector 混合语义检索、相似题库原题一键归并、防泄题提示与变式练习。"
              action={
                <Button variant="primary" onClick={() => setNewMistakeOpen(true)}>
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
                prev ? prev.map((m) => (m.id === updated.id ? updated : m)) : prev,
              );
              queryClient.setQueriesData<Mistake[]>({ queryKey: ['mistakes', 'list'] }, (rows) =>
                rows ? rows.map((m) => (m.id === updated.id ? updated : m)) : rows,
              );
            }}
            onRequestDelete={(item) => setDeleteTarget({ kind: 'mistake', item })}
          />
        )}
      </div>

      {/* 手动录入错题弹窗 */}
      <ModalDialog open={newMistakeOpen} onOpenChange={setNewMistakeOpen} title="录入新错题">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!mTitle.trim() || !mStem.trim()) return;
            createMistakeMutation.mutate();
          }}
          className="space-y-3"
        >
          <div>
            <label className="mb-1 block text-xs text-[var(--ink-secondary)]">错题标题 *</label>
            <Input
              value={mTitle}
              onChange={(e) => setMTitle(e.target.value)}
              placeholder="如：二次根式开方符号易错题"
              autoFocus
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--ink-secondary)]">原题题干（LaTeX）*</label>
            <Textarea
              rows={5}
              value={mStem}
              onChange={(e) => setMStem(e.target.value)}
              placeholder="输入原题题干与公式…"
            />
          </div>
          {topics.length > 0 && (
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">归属专题（可选）</label>
              <select
                value={mTopicId}
                onChange={(e) => setMTopicId(e.target.value)}
                className="h-9 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm"
              >
                <option value="">不归类</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setNewMistakeOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!mTitle.trim() || !mStem.trim()}
              loading={createMistakeMutation.isPending}
            >
              保存错题
            </Button>
          </div>
        </form>
      </ModalDialog>

      {/* 新建专题 */}
      <ModalDialog open={newTopicOpen} onOpenChange={setNewTopicOpen} title="新建错题专题">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!tTitle.trim()) return;
            createTopicMutation.mutate();
          }}
          className="space-y-3"
        >
          <Input
            value={tTitle}
            onChange={(e) => setTTitle(e.target.value)}
            placeholder="如：二次函数、几何证明"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setNewTopicOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!tTitle.trim()} loading={createTopicMutation.isPending}>
              创建专题
            </Button>
          </div>
        </form>
      </ModalDialog>

      {/* 重命名专题 */}
      <ModalDialog
        open={Boolean(renameTopic)}
        onOpenChange={(v) => !v && setRenameTopic(null)}
        title={`重命名专题「${renameTopic?.title ?? ''}」`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!renameTopicText.trim()) return;
            renameTopicMutation.mutate();
          }}
          className="space-y-3"
        >
          <Input value={renameTopicText} onChange={(e) => setRenameTopicText(e.target.value)} autoFocus />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setRenameTopic(null)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!renameTopicText.trim()}
              loading={renameTopicMutation.isPending}
            >
              保存名称
            </Button>
          </div>
        </form>
      </ModalDialog>

      {/* 删除二次确认 */}
      <ModalDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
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
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteTarget(null)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={deleteMistakeMutation.isPending || deleteTopicMutation.isPending}
            onClick={() => {
              if (!deleteTarget) return;
              if (deleteTarget.kind === 'topic') deleteTopicMutation.mutate(deleteTarget.item.id);
              else deleteMistakeMutation.mutate(deleteTarget.item.id);
            }}
          >
            确认删除
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}
