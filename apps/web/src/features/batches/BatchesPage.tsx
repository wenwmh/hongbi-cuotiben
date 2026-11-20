import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  Search,
  ClipboardCheck,
  Users,
  Sparkles,
  ArrowRight,
  Clock,
  CheckCircle2,
  AlertCircle,
  FileCode2,
  Paperclip,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { prepareUploadPayloads } from '@/lib/files';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  ModalDialog,
  Select,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';

type StatusFilter = 'all' | 'running' | 'review' | 'done' | 'failed';

export function BatchesPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const refFileInputRef = useRef<HTMLInputElement>(null);

  const [search, setSearch] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | 'class' | 'free'>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);

  // 新建任务表单
  const [title, setTitle] = useState('');
  const [classId, setClassId] = useState('');
  const [paperId, setPaperId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [referenceText, setReferenceText] = useState('');
  const [instructions, setInstructions] = useState('');
  const [refFiles, setRefFiles] = useState<File[]>([]);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const batchesQuery = useQuery({ queryKey: ['batches'], queryFn: api.listBatches });
  const classesQuery = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const papersQuery = useQuery({ queryKey: ['papers'], queryFn: api.listPapers });
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: api.listProviders });

  const me = meQuery.data;
  const usableClasses = useMemo(
    () => (classesQuery.data ?? []).filter((c) => !me || c.ownerId === me.id),
    [classesQuery.data, me],
  );
  const usablePapers = useMemo(
    () => (papersQuery.data ?? []).filter((p) => p.status === 'done' && (!me || p.ownerId === me.id)),
    [papersQuery.data, me],
  );
  const usableProviders = useMemo(
    () => (providersQuery.data ?? []).filter((p) => !me || p.ownerId === me.id || p.shared),
    [providersQuery.data, me],
  );

  // 支持从试卷详情页点击“用此卷发起阅卷”（/batches?paperId=xxx）直接弹出预填
  const urlPaperId = searchParams.get('paperId');
  useEffect(() => {
    if (!urlPaperId) return;
    const hit = usablePapers.find((p) => p.id === urlPaperId);
    setPaperId(urlPaperId);
    if (hit && !title) setTitle(`${hit.title} · 阅卷`);
    setCreateOpen(true);
    setSearchParams({}, { replace: true });
  }, [urlPaperId, usablePapers, title, setSearchParams]);

  const classMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classesQuery.data ?? []) map.set(c.id, c.name);
    return map;
  }, [classesQuery.data]);

  const paperMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of papersQuery.data ?? []) map.set(p.id, p.title);
    return map;
  }, [papersQuery.data]);

  const createMutation = useMutation({
    mutationFn: async () => {
      const uploadedRefs = refFiles.length > 0 ? await prepareUploadPayloads(refFiles) : [];
      return api.createBatch({
        title: title.trim(),
        classId: classId || null,
        paperId: paperId || null,
        providerId: providerId || null,
        referenceText: referenceText.trim(),
        instructions: instructions.trim(),
        referenceFiles: uploadedRefs,
      });
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      setCreateOpen(false);
      setTitle('');
      setClassId('');
      setPaperId('');
      setReferenceText('');
      setInstructions('');
      setRefFiles([]);
      push(`已创建阅卷任务「${created.title}」`, 'success');
      navigate(`/batches/${created.id}`);
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const filtered = useMemo(() => {
    const list = batchesQuery.data ?? [];
    const q = search.trim().toLowerCase();
    return list
      .filter((b) => {
        if (modeFilter === 'class' && !b.classId) return false;
        if (modeFilter === 'free' && b.classId) return false;
        if (statusFilter === 'running' && b.counts.running === 0) return false;
        if (statusFilter === 'review' && b.counts.needsReview === 0) return false;
        if (statusFilter === 'failed' && b.counts.failed === 0) return false;
        if (statusFilter === 'done' && !(b.counts.total > 0 && b.counts.done === b.counts.total)) return false;
        if (q) {
          const clsName = b.classId ? (classMap.get(b.classId) ?? '') : '';
          const pName = b.paperId ? (paperMap.get(b.paperId) ?? '') : '';
          return (
            b.title.toLowerCase().includes(q) ||
            clsName.toLowerCase().includes(q) ||
            pName.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [batchesQuery.data, modeFilter, statusFilter, search, classMap, paperMap]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div>
          <h1 className="font-display text-xl font-semibold text-[var(--ink-primary)]">阅卷台</h1>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            上传整套答卷即刻自动直批，无需前置画框；可绑定结构化试卷、临时参考答案或自由批改
          </p>
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          新建阅卷任务
        </Button>
      </header>

      {/* 筛选栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-canvas)] px-7 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-xs">
            {(
              [
                { id: 'all', label: '全部任务' },
                { id: 'class', label: '班级任务' },
                { id: 'free', label: '自由批改' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setModeFilter(tab.id)}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${
                  modeFilter === tab.id
                    ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-xs">
            {(
              [
                { id: 'all', label: '全部状态' },
                { id: 'running', label: '批改中' },
                { id: 'review', label: '有待确认' },
                { id: 'done', label: '全部完成' },
                { id: 'failed', label: '有失败' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${
                  statusFilter === tab.id
                    ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="relative w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索任务、班级或关联试卷…"
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      {/* 任务卡片网格 */}
      <div className="flex-1 overflow-y-auto px-7 py-6">
        {batchesQuery.isLoading ? (
          <div className="flex items-center justify-center py-20 text-sm text-[var(--ink-muted)]">
            <Spinner className="mr-2" />
            正在加载阅卷任务…
          </div>
        ) : batchesQuery.isError ? (
          <EmptyState
            icon={<ClipboardCheck className="h-6 w-6 text-[var(--verdict-wrong)]" />}
            title="加载任务列表失败"
            description={(batchesQuery.error as Error).message}
            action={
              <Button variant="secondary" onClick={() => void batchesQuery.refetch()}>
                重试
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<ClipboardCheck className="h-6 w-6" />}
            title={search || modeFilter !== 'all' || statusFilter !== 'all' ? '没有匹配的阅卷任务' : '还没有阅卷任务'}
            description="点击右上角「新建阅卷任务」，拖入学生答卷即可自动批改并出分。"
            action={
              <Button variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus className="h-4 w-4" />
                新建首个阅卷任务
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {filtered.map((batch) => {
              const clsName = batch.classId ? classMap.get(batch.classId) : null;
              const pName = batch.paperId ? paperMap.get(batch.paperId) : null;
              const c = batch.counts;
              return (
                <Card
                  key={batch.id}
                  onClick={() => navigate(`/batches/${batch.id}`)}
                  className="group flex cursor-pointer flex-col justify-between p-5 transition-all hover:border-[var(--border-strong)] hover:shadow-xs"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="font-display text-base font-semibold text-[var(--ink-primary)] group-hover:text-[var(--brand)]">
                        {batch.title}
                      </h2>
                      <Badge tone={batch.classId ? 'info' : 'neutral'}>
                        {batch.classId ? (
                          <span className="inline-flex items-center gap-1">
                            <Users className="h-3 w-3" />
                            {clsName ?? '班级任务'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <Sparkles className="h-3 w-3" />
                            自由批改
                          </span>
                        )}
                      </Badge>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
                      {pName ? (
                        <Badge tone="info">
                          <FileCode2 className="h-3 w-3" />
                          试卷：{pName}
                        </Badge>
                      ) : batch.referenceFiles.length > 0 || batch.referenceText ? (
                        <Badge tone="neutral">已附参考答案</Badge>
                      ) : (
                        <Badge tone="neutral">AI 自主求解批改</Badge>
                      )}
                      {batch.published && <Badge tone="correct">已发布成绩</Badge>}
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-2.5 font-mono-data text-[11px]">
                      <span className="text-[var(--ink-secondary)]">共 {c.total} 份</span>
                      {c.running > 0 && <span className="text-[var(--verdict-info)]">批改中 {c.running}</span>}
                      {c.done > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-[var(--verdict-correct)]">
                          <CheckCircle2 className="h-3 w-3" />
                          完成 {c.done}
                        </span>
                      )}
                      {c.needsReview > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-[var(--verdict-review)]">
                          <AlertCircle className="h-3 w-3" />
                          待确认 {c.needsReview} 题
                        </span>
                      )}
                      {c.failed > 0 && <span className="text-[var(--verdict-wrong)]">失败 {c.failed}</span>}
                    </div>

                    {batch.instructions && (
                      <p className="mt-2 line-clamp-2 text-xs text-[var(--ink-muted)]">{batch.instructions}</p>
                    )}
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-[var(--border-default)] pt-3 text-[11px] text-[var(--ink-muted)]">
                    <span className="inline-flex items-center gap-1 font-mono-data">
                      <Clock className="h-3 w-3" />
                      {formatDateTime(batch.createdAt)}
                    </span>
                    <span className="inline-flex items-center gap-1 font-medium text-[var(--ink-secondary)] group-hover:text-[var(--brand)]">
                      进入阅卷
                      <ArrowRight className="h-3.5 w-3.5" />
                    </span>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {/* 新建任务弹窗：同时支持 关联结构化试卷 / 临时参考答案附件或文本 / 空白自由批改 */}
      <ModalDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="新建阅卷任务"
        description="可选关联结构化试卷或临时上传参考答案；也可以全部留空，直接上传学生作业让模型自解并批改。"
        widthClass="max-w-2xl"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) {
              push('请填写任务标题', 'error');
              return;
            }
            createMutation.mutate();
          }}
          className="space-y-4"
        >
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">任务标题 *</label>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：八年级 3 班数学期中测验"
              autoFocus
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">归属班级（可选）</label>
              <Select value={classId} onChange={(e) => setClassId(e.target.value)}>
                <option value="">自由批改（不绑定班级）</option>
                {usableClasses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}（{c.code}）
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">
                关联结构化试卷（可选）
              </label>
              <Select value={paperId} onChange={(e) => setPaperId(e.target.value)}>
                <option value="">不关联（或事后一键回绑）</option>
                {usablePapers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                    {p.subject ? ` · ${p.subject}` : ''}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">AI 模型接口（可选）</label>
            <Select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
              <option value="">沿用我的默认模型接口</option>
              {usableProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.model}）
                </option>
              ))}
            </Select>
          </div>

          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--ink-primary)]">
                临时参考答案材料（可选，PDF/图片或文本）
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => refFileInputRef.current?.click()}
              >
                <Paperclip className="h-3.5 w-3.5" />
                附加答案文件
              </Button>
              <input
                ref={refFileInputRef}
                type="file"
                multiple
                accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
                className="hidden"
                onChange={(e) => {
                  const next = Array.from(e.target.files ?? []);
                  if (next.length) setRefFiles((prev) => [...prev, ...next]);
                  e.target.value = '';
                }}
              />
            </div>

            {refFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {refFiles.map((f, idx) => (
                  <span
                    key={`${f.name}_${idx}`}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-white px-2 py-0.5 text-[11px]"
                  >
                    {f.name}
                    <button
                      type="button"
                      onClick={() => setRefFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <Textarea
              rows={3}
              value={referenceText}
              onChange={(e) => setReferenceText(e.target.value)}
              placeholder="也可直接粘贴标准答案或采分要求（支持 LaTeX），留空则由模型按关联试卷或自主求解批改…"
              className="bg-white text-xs"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--ink-secondary)]">附加阅卷口径（可选）</label>
            <Input
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="例如：第 19 题过程缺失但结果正确最多给一半分数"
            />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              创建并进入阅卷
            </Button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
