import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Upload,
  RotateCw,
  FileSpreadsheet,
  FolderArchive,
  Download,
  Link2,
  Trash2,
  Wifi,
  WifiOff,
  CheckCircle2,
  AlertCircle,
  BarChart3,
  Eye,
  EyeOff,
  X,
  Layers,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  matchStudentFromFilename,
  prepareUploadPayloads,
  stripExtension,
  validateUploadFile,
} from '@/lib/files';
import { formatPercent, formatScore, SUBMISSION_STATUS_META } from '@/lib/format';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  ModalDialog,
  Select,
  Spinner,
} from '@/components/ui/primitives';
import { useToast } from '@/app/providers';
import { useBatchStream } from './BatchLayout';

interface PendingSubmissionDraft {
  localId: string;
  /** 合并多个失败行时保留所有源 ID，确保合并后重试成功时一次性清理全部已覆盖的失败项 */
  sourceIds: string[];
  files: File[];
  label: string;
  studentId: string;
  /** 班级模式下：未匹配/多候选行必须由老师显式选择学生或明确勾选“不绑定学生” */
  confirmedUnbound: boolean;
  matchNote: string;
  needsDecision: boolean;
}

interface UploadReportItem {
  label: string;
  ok: boolean;
  message: string;
}

let draftSeq = 1;

export function BatchDetailPage() {
  const { batchId } = useParams<{ batchId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { connection } = useBatchStream();
  const [activeTab, setActiveTab] = useState<'submissions' | 'stats'>('submissions');
  const [dragOver, setDragOver] = useState(false);

  // 上传确认清单（支持「每文件一份卷」或「多张照片合并为一份卷」）
  const [pendingDrafts, setPendingDrafts] = useState<PendingSubmissionDraft[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadStatusText, setUploadStatusText] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<UploadReportItem[] | null>(null);
  const [failedDrafts, setFailedDrafts] = useState<PendingSubmissionDraft[]>([]);

  // 事后回绑结构化试卷弹窗
  const [linkPaperOpen, setLinkPaperOpen] = useState(false);
  const [linkPaperId, setLinkPaperId] = useState('');

  // 删除确认弹窗
  const [deleteSubTarget, setDeleteSubTarget] = useState<{ id: string; label: string } | null>(null);
  const [deleteBatchOpen, setDeleteBatchOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const batchQuery = useQuery({
    queryKey: ['batch', batchId],
    queryFn: () => api.getBatch(batchId!),
    enabled: Boolean(batchId),
  });
  const statsQuery = useQuery({
    queryKey: ['batch', batchId, 'stats'],
    queryFn: () => api.getBatchStats(batchId!),
    enabled: Boolean(batchId),
  });
  const papersQuery = useQuery({
    queryKey: ['papers'],
    queryFn: api.listPapers,
    enabled: linkPaperOpen,
  });

  const batch = batchQuery.data;

  const rosterQuery = useQuery({
    queryKey: ['class', batch?.classId, 'students'],
    queryFn: () => api.listClassStudents(batch!.classId!),
    enabled: Boolean(batch?.classId),
  });

  const submissions = batch?.submissions ?? [];

  const summary = useMemo(() => {
    const total = submissions.length;
    const running = submissions.filter((s) => s.status === 'queued' || s.status === 'grading').length;
    const done = submissions.filter((s) => s.status === 'done').length;
    const failed = submissions.filter((s) => s.status === 'failed').length;
    const needsReview = submissions.reduce((sum, s) => sum + s.needsReviewCount, 0);
    return { total, running, done, failed, needsReview };
  }, [submissions]);

  const existingStudentIds = useMemo(
    () => new Set(submissions.map((s) => s.studentId).filter((id): id is string => Boolean(id))),
    [submissions],
  );

  // 准备批量上传清单（保留严格边界匹配 + 未决行必须确认）
  const prepareFiles = (rawFiles: FileList | File[], mergeAsSingle = false) => {
    if (uploading) {
      push('正在上传上一批文件，请稍候', 'info');
      return;
    }
    const files = Array.from(rawFiles);
    if (!files.length) return;

    const validFiles: File[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      const check = validateUploadFile(f);
      if (check.ok) validFiles.push(f);
      else rejected.push(check.error);
    }
    if (rejected.length) {
      push(`已忽略 ${rejected.length} 个不支持的文件：${rejected[0]}`, 'error');
    }
    if (!validFiles.length) return;

    const students = rosterQuery.data ?? [];
    const rosterReady = !batch?.classId || (rosterQuery.isSuccess && !rosterQuery.isFetching);

    const groups: File[][] = mergeAsSingle ? [validFiles] : validFiles.map((f) => [f]);
    const drafts: PendingSubmissionDraft[] = groups.map((group) => {
      const primary = group[0];
      const stem = stripExtension(primary.name);
      const id = `d_${draftSeq++}`;
      if (!batch?.classId) {
        return {
          localId: id,
          sourceIds: [id],
          files: group,
          label: group.length > 1 ? `${stem}（共${group.length}页）` : stem,
          studentId: '',
          confirmedUnbound: true,
          matchNote: '自由批改（上传即开始）',
          needsDecision: false,
        };
      }
      if (!rosterReady) {
        return {
          localId: id,
          sourceIds: [id],
          files: group,
          label: stem,
          studentId: '',
          confirmedUnbound: false,
          matchNote: '班级名册尚未加载完成，请手动指定学生或勾选不绑定',
          needsDecision: true,
        };
      }
      const match = matchStudentFromFilename(primary.name, students);
      if (match.kind === 'unique') {
        const alreadyExists = existingStudentIds.has(match.student.id);
        return {
          localId: id,
          sourceIds: [id],
          files: group,
          label: match.student.username,
          studentId: alreadyExists ? '' : match.student.id,
          confirmedUnbound: false,
          matchNote: alreadyExists
            ? `该学生（${match.student.username}）已有答卷，请改选其他学生或勾选不绑定`
            : `已精确匹配：${match.student.username}`,
          needsDecision: alreadyExists,
        };
      }
      if (match.kind === 'ambiguous') {
        return {
          localId: id,
          sourceIds: [id],
          files: group,
          label: stem,
          studentId: '',
          confirmedUnbound: false,
          matchNote: `匹配到多名候选学生（${match.candidates.map((c) => c.username).join('、')}），请手动确认`,
          needsDecision: true,
        };
      }
      return {
        localId: id,
        sourceIds: [id],
        files: group,
        label: stem,
        studentId: '',
        confirmedUnbound: false,
        matchNote: '未匹配到班级学生，请手动选择或勾选不绑定',
        needsDecision: true,
      };
    });

    setPendingDrafts(drafts);
    setConfirmOpen(true);
  };

  // 将当前清单中所有行合并为同一份多页答卷：仅当所有行都明确指向同一学生才保留绑定
  const mergeAllPendingIntoOne = () => {
    if (pendingDrafts.length <= 1) return;
    const allFiles = pendingDrafts.flatMap((d) => d.files);
    const mergedSourceIds = [...new Set(pendingDrafts.flatMap((d) => d.sourceIds))];
    const first = pendingDrafts[0];
    const distinctIds = new Set(pendingDrafts.map((d) => d.studentId).filter(Boolean));
    const allMatchedSameStudent =
      Boolean(batch?.classId) &&
      distinctIds.size === 1 &&
      pendingDrafts.every((d) => d.studentId && !d.needsDecision);

    if (!batch?.classId) {
      setPendingDrafts([
        {
          localId: first.localId,
          sourceIds: mergedSourceIds,
          files: allFiles,
          label: `${stripExtension(allFiles[0].name)}（共${allFiles.length}文件）`,
          studentId: '',
          confirmedUnbound: true,
          matchNote: '自由批改（多页合并为同一份答卷）',
          needsDecision: false,
        },
      ]);
      return;
    }

    if (allMatchedSameStudent) {
      const sid = [...distinctIds][0];
      setPendingDrafts([
        {
          localId: first.localId,
          sourceIds: mergedSourceIds,
          files: allFiles,
          label: first.label,
          studentId: sid,
          confirmedUnbound: false,
          matchNote: `已合并同一学生的 ${allFiles.length} 个文件`,
          needsDecision: false,
        },
      ]);
      return;
    }

    setPendingDrafts([
      {
        localId: first.localId,
        sourceIds: mergedSourceIds,
        files: allFiles,
        label: `${stripExtension(allFiles[0].name)}（共${allFiles.length}文件）`,
        studentId: '',
        confirmedUnbound: false,
        matchNote: '合并前包含不同或未决学生，请重新指定归属学生或勾选不绑定',
        needsDecision: true,
      },
    ]);
  };

  const duplicatePendingStudentIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of pendingDrafts) {
      if (d.studentId) counts.set(d.studentId, (counts.get(d.studentId) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [sid, n] of counts) if (n > 1) dups.add(sid);
    return dups;
  }, [pendingDrafts]);

  const hasUnresolvedRow = useMemo(
    () =>
      pendingDrafts.some(
        (d) =>
          (batch?.classId && !d.studentId && !d.confirmedUnbound) ||
          (d.studentId && (duplicatePendingStudentIds.has(d.studentId) || existingStudentIds.has(d.studentId))),
      ),
    [pendingDrafts, batch?.classId, duplicatePendingStudentIds, existingStudentIds],
  );

  // 一步创建答卷并自动入队开始批改；失败行（如遇 429 限流）保留原文件与学生绑定，且新一轮上传不清空未重试的旧失败项
  const executeUploads = async () => {
    if (!batchId || uploading || !pendingDrafts.length || hasUnresolvedRow) return;
    const queue = [...pendingDrafts];
    const submittedIds = new Set(queue.flatMap((d) => d.sourceIds));
    setConfirmOpen(false);
    setUploading(true);
    setLastReport(null);
    const report: UploadReportItem[] = [];
    const failedThisRun: PendingSubmissionDraft[] = [];

    try {
      for (let i = 0; i < queue.length; i++) {
        const row = queue[i];
        setUploadStatusText(`正在上传并自动启动批改（${i + 1}/${queue.length}）：${row.label}`);
        try {
          const payloads = await prepareUploadPayloads(row.files);
          await api.createSubmission(batchId, {
            label: row.label.trim() || stripExtension(row.files[0].name),
            studentId: row.studentId || null,
            files: payloads,
          });
          report.push({ label: row.label, ok: true, message: '已入队自动批改' });
        } catch (err) {
          failedThisRun.push(row);
          report.push({ label: row.label, ok: false, message: (err as Error).message });
        }
      }
    } finally {
      setUploading(false);
      setUploadStatusText(null);
      setPendingDrafts([]);
      // 保留之前未被本轮重试的旧失败项（含合并覆盖的所有 sourceIds）+ 本轮新失败项
      setFailedDrafts((prev) => [
        ...prev.filter((d) => !d.sourceIds.some((id) => submittedIds.has(id))),
        ...failedThisRun,
      ]);
      setLastReport(report);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      const okCount = report.filter((r) => r.ok).length;
      const failCount = report.length - okCount;
      if (failCount === 0) push(`已上传 ${okCount} 份答卷，后台已自动开始整卷批改`, 'success');
      else push(`上传完成：成功 ${okCount} 份，失败 ${failCount} 份（已保留失败清单供重试）`, 'error');
    }
  };

  const retryFailedBatchMutation = useMutation({
    mutationFn: () => api.runBatchFailed(batchId!),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push(`已将 ${res.queued} 份失败答卷重新加入批改队列`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const retrySubMutation = useMutation({
    mutationFn: (subId: string) => api.runSubmission(subId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      push('已重新启动该答卷的整卷批改', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteSubMutation = useMutation({
    mutationFn: (subId: string) => api.deleteSubmission(subId),
    onSuccess: () => {
      setDeleteSubTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('答卷已删除', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const deleteBatchMutation = useMutation({
    mutationFn: () => api.deleteBatch(batchId!),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('阅卷任务已删除', 'info');
      navigate('/batches', { replace: true });
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const publishMutation = useMutation({
    mutationFn: (patch: { published?: boolean; showAnswers?: boolean }) => api.publishBatch(batchId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batches'] });
      push('发布设置已更新', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const linkPaperMutation = useMutation({
    mutationFn: () => api.linkBatchPaper(batchId!, linkPaperId),
    onSuccess: (res) => {
      setLinkPaperOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId] });
      void queryClient.invalidateQueries({ queryKey: ['batch', batchId, 'stats'] });
      void queryClient.invalidateQueries({ queryKey: ['submission'] });
      void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
      push(`已按题号回绑试卷，成功关联 ${res.matched} 条题次结果与对应错题`, 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const handleExport = async (kind: 'csv' | 'zip') => {
    if (!batch) return;
    setExporting(kind);
    try {
      await api.downloadBatchExport(batch.id, kind, batch.title);
      push(kind === 'csv' ? '已开始下载成绩 CSV' : '已开始下载全班批注 ZIP', 'success');
    } catch (err) {
      push((err as Error).message, 'error');
    } finally {
      setExporting(null);
    }
  };

  if (batchQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--ink-muted)]">
        <Spinner className="mr-2" />
        正在加载阅卷任务…
      </div>
    );
  }

  if (batchQuery.isError || !batch) {
    return (
      <div className="p-8">
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="无法加载阅卷任务"
          description={(batchQuery.error as Error)?.message ?? '任务不存在或无访问权限'}
          action={
            <Button variant="secondary" onClick={() => navigate('/batches')}>
              返回阅卷台
            </Button>
          }
        />
      </div>
    );
  }

  const linkablePapers = (papersQuery.data ?? []).filter(
    (p) => p.status === 'done' && p.ownerId === batch.ownerId,
  );
  const studentNameById = new Map((rosterQuery.data ?? []).map((u) => [u.id, u.username]));

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶部任务栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            to="/batches"
            className="rounded-md p-1.5 text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
            aria-label="返回阅卷台"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-display text-lg font-semibold text-[var(--ink-primary)]">
                {batch.title}
              </h1>
              {connection === 'connected' && (
                <Badge tone="correct">
                  <Wifi className="h-3 w-3" />
                  实时同步
                </Badge>
              )}
              {connection === 'reconnecting' && (
                <Badge tone="review">
                  <WifiOff className="h-3 w-3" />
                  重连中…
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              {batch.paper ? (
                <span>
                  已关联试卷：
                  <Link to={`/papers/${batch.paper.id}`} className="text-[var(--verdict-info)] hover:underline">
                    {batch.paper.title}
                  </Link>
                </span>
              ) : (
                '未绑定结构化试卷（可随时点击右侧“关联试卷”按题号一键升级高保真题干与统计）'
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary.failed > 0 && (
            <Button
              size="sm"
              variant="secondary"
              loading={retryFailedBatchMutation.isPending}
              onClick={() => retryFailedBatchMutation.mutate()}
            >
              <RotateCw className="h-3.5 w-3.5" />
              重试失败卷（{summary.failed}）
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setLinkPaperId(batch.paperId ?? '');
              setLinkPaperOpen(true);
            }}
          >
            <Link2 className="h-3.5 w-3.5" />
            {batch.paper ? '切换关联试卷' : '关联结构化试卷'}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={Boolean(exporting) || summary.done === 0}
            onClick={() => void handleExport('csv')}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            {exporting === 'csv' ? '导出中…' : '导出 CSV'}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={Boolean(exporting) || summary.done === 0}
            onClick={() => void handleExport('zip')}
          >
            <FolderArchive className="h-3.5 w-3.5" />
            {exporting === 'zip' ? '打包中…' : '导出批注 ZIP'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={summary.running > 0}
            className="text-[var(--verdict-wrong)]"
            onClick={() => setDeleteBatchOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      {/* 主体 */}
      <div className="flex-1 overflow-y-auto px-7 py-5 space-y-5">
        {/* 概览指标 + 发布控制 */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Card className="p-3.5">
            <p className="text-xs text-[var(--ink-muted)]">答卷总数</p>
            <p className="mt-1 font-mono-data text-2xl font-semibold">{summary.total}</p>
          </Card>
          <Card className="p-3.5">
            <p className="text-xs text-[var(--ink-muted)]">后台批改中</p>
            <p className="mt-1 font-mono-data text-2xl font-semibold text-[var(--verdict-info)]">
              {summary.running}
            </p>
          </Card>
          <Card className="p-3.5">
            <p className="text-xs text-[var(--ink-muted)]">已完成出分</p>
            <p className="mt-1 font-mono-data text-2xl font-semibold text-[var(--verdict-correct)]">
              {summary.done}
            </p>
          </Card>
          <Card className="p-3.5">
            <p className="text-xs text-[var(--ink-muted)]">AI 存疑待确认</p>
            <p className="mt-1 font-mono-data text-2xl font-semibold text-[var(--verdict-review)]">
              {summary.needsReview} <span className="text-xs font-normal">题</span>
            </p>
          </Card>
          <Card className="p-3.5 flex flex-col justify-between gap-2">
            <p className="text-xs text-[var(--ink-muted)]">成绩发布状态</p>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={batch.published ? 'primary' : 'secondary'}
                loading={publishMutation.isPending}
                onClick={() => publishMutation.mutate({ published: !batch.published })}
              >
                {batch.published ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                {batch.published ? '已发布' : '未发布'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={publishMutation.isPending}
                onClick={() => publishMutation.mutate({ showAnswers: !batch.showAnswers })}
                title="是否向学生公开参考解析"
              >
                {batch.showAnswers ? '含答案' : '隐答案'}
              </Button>
            </div>
          </Card>
        </div>

        {/* 拖放上传即刻批改区 */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!uploading) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            prepareFiles(e.dataTransfer.files);
          }}
          className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-5 text-center transition-colors ${
            dragOver
              ? 'border-[var(--brand)] bg-[var(--verdict-wrong-tint)]/45'
              : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
          }`}
        >
          <Upload className="h-5 w-5 text-[var(--ink-muted)]" />
          <p className="mt-1.5 text-sm font-medium text-[var(--ink-primary)]">
            {uploadStatusText ?? '拖拽学生整套答卷 PDF / 图片到此处 — 上传即自动开始整卷批改'}
          </p>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            支持 PDF、JPG、PNG、WebP、HEIC（单文件 ≤ 20 MB，单卷 ≤ 40 文件 / 32 MB）；无需前置画题框
          </p>
          <div className="mt-3 flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              选择学生答卷文件
            </Button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) prepareFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>

        {((lastReport && lastReport.some((r) => !r.ok)) || failedDrafts.length > 0) && (
          <Card className="border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)]/50 p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--verdict-wrong)]">
                有 {failedDrafts.length} 份答卷尚未上传成功（已保留原文件与学生绑定）
              </span>
              <div className="flex items-center gap-2">
                {failedDrafts.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={uploading}
                    onClick={() => {
                      setPendingDrafts(failedDrafts);
                      setConfirmOpen(true);
                    }}
                  >
                    <RotateCw className="h-3 w-3" />
                    重试失败项（{failedDrafts.length}）
                  </Button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setLastReport(null);
                    setFailedDrafts([]);
                  }}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            {lastReport && lastReport.some((r) => !r.ok) && (
              <ul className="mt-1.5 space-y-1">
                {lastReport.map((r, i) => (
                  <li key={i} className="flex justify-between gap-3">
                    <span>{r.label}</span>
                    <span className={r.ok ? 'text-[var(--verdict-correct)]' : 'text-[var(--verdict-wrong)]'}>
                      {r.message}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        {/* 标签切换：答卷列表 / 班级逐题错率统计 */}
        <div className="flex items-center gap-2 border-b border-[var(--border-default)]">
          <button
            type="button"
            onClick={() => setActiveTab('submissions')}
            className={`border-b-2 px-3 py-2 text-xs font-semibold cursor-pointer ${
              activeTab === 'submissions'
                ? 'border-[var(--brand)] text-[var(--brand)]'
                : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
            }`}
          >
            答卷与成绩（{submissions.length}）
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('stats')}
            className={`inline-flex items-center gap-1 border-b-2 px-3 py-2 text-xs font-semibold cursor-pointer ${
              activeTab === 'stats'
                ? 'border-[var(--brand)] text-[var(--brand)]'
                : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            逐题平均分与共性错题
          </button>
        </div>

        {activeTab === 'submissions' ? (
          <Card className="overflow-hidden">
            {submissions.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                暂无答卷。把学生试卷拖到上方虚线框内即可自动开始批改。
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                    <tr>
                      <th className="px-4 py-2.5">学生 / 答卷</th>
                      <th className="px-4 py-2.5">文件 / 页数</th>
                      <th className="px-4 py-2.5">批改状态</th>
                      <th className="px-4 py-2.5">得分</th>
                      <th className="px-4 py-2.5 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-default)]">
                    {submissions.map((sub) => {
                      const meta = SUBMISSION_STATUS_META[sub.status];
                      const boundName = sub.studentId ? studentNameById.get(sub.studentId) : null;
                      return (
                        <tr key={sub.id} className="hover:bg-[var(--bg-subtle)]/50">
                          <td className="px-4 py-3">
                            <p className="font-medium text-[var(--ink-primary)]">{sub.label}</p>
                            <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                              {sub.studentId ? `关联学生：${boundName ?? sub.studentId.slice(0, 8)}` : '未绑定学生账号'}
                            </p>
                          </td>
                          <td className="px-4 py-3 font-mono-data text-[var(--ink-secondary)]">
                            {sub.sourceFiles.length} 文件 / {sub.pageCount || '—'} 页
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone={meta.tone} pulse={meta.pulse}>
                                {meta.label}
                              </Badge>
                              {sub.needsReviewCount > 0 && sub.status === 'done' && (
                                <Badge tone="review">{sub.needsReviewCount} 题待确认</Badge>
                              )}
                              {sub.progressText && sub.status !== 'done' && (
                                <span className="text-[11px] text-[var(--ink-muted)]">{sub.progressText}</span>
                              )}
                            </div>
                            {sub.error && (
                              <p
                                className="mt-1 max-w-md truncate text-[11px] text-[var(--verdict-wrong)]"
                                title={sub.error}
                              >
                                {sub.error}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 font-mono-data text-sm font-semibold text-[var(--ink-primary)]">
                            {sub.totalScore !== null ? (
                              <>
                                {formatScore(sub.totalScore)}
                                {sub.maxScore !== null && (
                                  <span className="text-xs font-normal text-[var(--ink-muted)]">
                                    {' '}
                                    / {formatScore(sub.maxScore)}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="text-[var(--ink-muted)]">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-end gap-1.5">
                              {sub.status === 'done' && (
                                <>
                                  <Button
                                    size="sm"
                                    variant={sub.needsReviewCount > 0 ? 'brand' : 'secondary'}
                                    onClick={() => navigate(`/batches/${batch.id}/submissions/${sub.id}`)}
                                  >
                                    {sub.needsReviewCount > 0 ? '去确认改分' : '查看/改分'}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    title="导出红笔批注 PDF"
                                    onClick={() =>
                                      void api
                                        .downloadSubmissionPdf(sub.id, sub.label)
                                        .catch((e) => push((e as Error).message, 'error'))
                                    }
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                  </Button>
                                </>
                              )}
                              {(sub.status === 'failed' || sub.status === 'done') && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="整卷重新批改"
                                  disabled={retrySubMutation.isPending}
                                  onClick={() => retrySubMutation.mutate(sub.id)}
                                >
                                  <RotateCw className="h-3.5 w-3.5" />
                                  {sub.status === 'failed' ? '重试' : ''}
                                </Button>
                              )}
                              {sub.status !== 'grading' && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  title="删除答卷"
                                  className="text-[var(--verdict-wrong)]"
                                  onClick={() => setDeleteSubTarget({ id: sub.id, label: sub.label })}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        ) : (
          <Card className="overflow-hidden">
            {statsQuery.isLoading ? (
              <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
                <Spinner className="mr-2" />
                正在汇总逐题数据…
              </div>
            ) : statsQuery.isError ? (
              <div className="p-6 text-center text-xs text-[var(--verdict-wrong)]">
                加载统计失败：{(statsQuery.error as Error).message}
              </div>
            ) : !(statsQuery.data?.length) ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                尚无已完成批改的答卷统计数据。
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                  <tr>
                    <th className="px-4 py-2.5">题号</th>
                    <th className="px-4 py-2.5">关联题库</th>
                    <th className="px-4 py-2.5">已批人数</th>
                    <th className="px-4 py-2.5">平均得分</th>
                    <th className="px-4 py-2.5">失分率</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {[...(statsQuery.data ?? [])]
                    .sort((a, b) => b.errorRate - a.errorRate)
                    .map((row) => (
                      <tr key={row.paperQuestionId ?? row.questionNo}>
                        <td className="px-4 py-2.5 font-mono-data font-semibold">第 {row.questionNo} 题</td>
                        <td className="px-4 py-2.5">
                          {row.paperQuestionId ? (
                            <Badge tone="info">已关联原题</Badge>
                          ) : (
                            <Badge tone="neutral">按题号聚合</Badge>
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono-data">{row.count}</td>
                        <td className="px-4 py-2.5 font-mono-data">{formatScore(row.averageScore)}</td>
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <div className="h-2 w-28 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                              <div
                                className="h-full rounded-full bg-[var(--verdict-wrong)]"
                                style={{ width: `${Math.round(row.errorRate * 100)}%` }}
                              />
                            </div>
                            <span className="font-mono-data font-medium text-[var(--verdict-wrong)]">
                              {formatPercent(row.errorRate)}
                            </span>
                          </div>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}
          </Card>
        )}
      </div>

      {/* 批量上传前「文件 → 学生」严格核对弹窗 */}
      <ModalDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open) setPendingDrafts([]);
          setConfirmOpen(open);
        }}
        title={`确认上传并自动批改（${pendingDrafts.length} 份答卷）`}
        description={
          batch.classId
            ? '未自动匹配的行请手动选择学生，或勾选「不绑定」后再提交；若多个图片属于同一位学生的多页卷面，可点击下方「合并为同一份多页答卷」。'
            : '确认答卷名称后将直接上传并自动启动整卷批改。'
        }
        widthClass="max-w-3xl"
      >
        <div className="space-y-3">
          {pendingDrafts.length > 1 && (
            <div className="flex items-center justify-between rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
              <span className="text-[var(--ink-secondary)]">
                这些文件若是同一名学生拍的多张照片，可合并为 1 份多页答卷：
              </span>
              <Button size="sm" variant="secondary" onClick={mergeAllPendingIntoOne}>
                <Layers className="h-3.5 w-3.5" />
                合并为 1 份答卷
              </Button>
            </div>
          )}

          {duplicatePendingStudentIds.size > 0 && (
            <div className="rounded-lg border border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] px-3 py-2 text-xs text-[var(--verdict-wrong)]">
              存在多个行绑定了同一位学生，请改选或将其合并为同一份多页答卷。
            </div>
          )}

          <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-[var(--border-default)]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                <tr>
                  <th className="px-3 py-2">文件</th>
                  <th className="px-3 py-2">答卷显示名</th>
                  {batch.classId && <th className="px-3 py-2">绑定学生</th>}
                  <th className="px-3 py-2">状态 / 确认</th>
                  <th className="px-2 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-default)]">
                {pendingDrafts.map((row) => {
                  const isDup = Boolean(
                    row.studentId &&
                      (duplicatePendingStudentIds.has(row.studentId) || existingStudentIds.has(row.studentId)),
                  );
                  return (
                    <tr key={row.localId}>
                      <td className="px-3 py-2 font-mono-data text-[11px] max-w-[160px] truncate" title={row.files.map((f) => f.name).join(', ')}>
                        {row.files.length > 1 ? `${row.files[0].name} 等 ${row.files.length} 个` : row.files[0].name}
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          value={row.label}
                          onChange={(e) =>
                            setPendingDrafts((prev) =>
                              prev.map((d) => (d.localId === row.localId ? { ...d, label: e.target.value } : d)),
                            )
                          }
                          className="h-7 text-xs"
                        />
                      </td>
                      {batch.classId && (
                        <td className="px-3 py-2">
                          <Select
                            value={row.studentId}
                            onChange={(e) => {
                              const nextId = e.target.value;
                              const stu = (rosterQuery.data ?? []).find((s) => s.id === nextId);
                              setPendingDrafts((prev) =>
                                prev.map((d) =>
                                  d.localId === row.localId
                                    ? {
                                        ...d,
                                        studentId: nextId,
                                        label: stu ? stu.username : d.label,
                                        confirmedUnbound: false,
                                        needsDecision: !nextId,
                                        matchNote: stu ? `已指定：${stu.username}` : '请选择学生或勾选不绑定',
                                      }
                                    : d,
                                ),
                              );
                            }}
                            className={`h-7 text-xs ${isDup ? 'border-[var(--verdict-wrong)]' : ''}`}
                          >
                            <option value="">— 选择班级学生 —</option>
                            {(rosterQuery.data ?? []).map((s) => (
                              <option
                                key={s.id}
                                value={s.id}
                                disabled={existingStudentIds.has(s.id)}
                              >
                                {s.username}
                                {existingStudentIds.has(s.id) ? '（已有答卷）' : ''}
                              </option>
                            ))}
                          </Select>
                        </td>
                      )}
                      <td className="px-3 py-2 text-[11px]">
                        {isDup ? (
                          <span className="text-[var(--verdict-wrong)]">该学生重复或已有答卷</span>
                        ) : batch.classId && !row.studentId ? (
                          <div className="space-y-1">
                            <p className="text-[var(--verdict-review)]">{row.matchNote}</p>
                            <label className="inline-flex items-center gap-1.5 text-[var(--ink-primary)] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={row.confirmedUnbound}
                                onChange={(e) =>
                                  setPendingDrafts((prev) =>
                                    prev.map((d) =>
                                      d.localId === row.localId
                                        ? { ...d, confirmedUnbound: e.target.checked }
                                        : d,
                                    ),
                                  )
                                }
                              />
                              确认不绑定学生账号
                            </label>
                          </div>
                        ) : (
                          <span className="text-[var(--verdict-correct)]">
                            <CheckCircle2 className="mr-1 inline h-3 w-3" />
                            {row.matchNote}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <button
                          type="button"
                          aria-label="移除"
                          onClick={() =>
                            setPendingDrafts((prev) => prev.filter((d) => d.localId !== row.localId))
                          }
                          className="rounded p-1 text-[var(--ink-muted)] hover:text-[var(--verdict-wrong)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button
              variant="secondary"
              onClick={() => {
                setPendingDrafts([]);
                setConfirmOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!pendingDrafts.length || hasUnresolvedRow}
              onClick={() => void executeUploads()}
            >
              确认上传并自动批改（{pendingDrafts.length} 份）
            </Button>
          </div>
        </div>
      </ModalDialog>

      {/* 事后一键回绑结构化试卷 */}
      <ModalDialog
        open={linkPaperOpen}
        onOpenChange={setLinkPaperOpen}
        title="关联 / 回绑结构化试卷"
        description="选择一份已完成 LaTeX 提取的试卷，系统将按题号自动为本批次所有答卷结果与错题绑定高保真原题和矢量配图。"
      >
        <div className="space-y-4">
          {papersQuery.isLoading ? (
            <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
              <Spinner />
              正在加载试卷库…
            </div>
          ) : linkablePapers.length === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">
              当前没有可绑定的已完成试卷。请先前往「试卷与题库」上传空白试卷并完成提取。
            </p>
          ) : (
            <Select value={linkPaperId} onChange={(e) => setLinkPaperId(e.target.value)}>
              <option value="">请选择要绑定的试卷…</option>
              {linkablePapers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                  {p.subject ? ` · ${p.subject}` : ''}
                </option>
              ))}
            </Select>
          )}
          {meQuery.data?.role === 'admin' && batch.ownerId !== meQuery.data.id && (
            <p className="text-[11px] text-[var(--ink-muted)]">仅显示与该批次归属同一教师的试卷。</p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setLinkPaperOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!linkPaperId}
              loading={linkPaperMutation.isPending}
              onClick={() => linkPaperMutation.mutate()}
            >
              一键按题号回绑
            </Button>
          </div>
        </div>
      </ModalDialog>

      {/* 删除答卷确认 */}
      <ModalDialog
        open={Boolean(deleteSubTarget)}
        onOpenChange={(v) => !v && setDeleteSubTarget(null)}
        title={`确认删除答卷「${deleteSubTarget?.label ?? ''}」？`}
        description="删除后该答卷的原卷文件与批改记录将被永久清除。"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteSubTarget(null)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={deleteSubMutation.isPending}
            onClick={() => deleteSubTarget && deleteSubMutation.mutate(deleteSubTarget.id)}
          >
            确认删除
          </Button>
        </div>
      </ModalDialog>

      {/* 删除整个批次确认 */}
      <ModalDialog
        open={deleteBatchOpen}
        onOpenChange={setDeleteBatchOpen}
        title={`确认删除整个阅卷任务「${batch.title}」？`}
        description="将一并删除任务下的全部答卷文件与批改结果，无法恢复。"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteBatchOpen(false)}>
            取消
          </Button>
          <Button
            variant="danger"
            loading={deleteBatchMutation.isPending}
            onClick={() => deleteBatchMutation.mutate()}
          >
            确认永久删除
          </Button>
        </div>
      </ModalDialog>
    </div>
  );
}
