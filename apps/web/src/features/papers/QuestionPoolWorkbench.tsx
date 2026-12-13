import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  Layers,
  ListChecks,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  normalizeQuestionNo,
  type OptionLayout,
  type Paper,
  type PaperQuestion,
  type PoolQuestionView,
  type PoolStatus,
} from '@hongbi/schema';
import {
  api,
  type RecognizeQuestionResponse,
} from '@/lib/api';
import {
  extractClipboardImageFiles,
  prepareSingleQuestionPhoto,
  SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES,
} from '@/lib/files';
import { resolveCorrectionImageMime } from '@/lib/mistakesApi';
import {
  formatScore,
  getPoolStatusMeta,
  getQuestionKindLabel,
  QUESTION_KIND_LABEL,
} from '@/lib/format';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { AssemblePaperModal, type AssembleCandidateItem } from '@/components/AssemblePaperModal';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { Checkbox, Skeleton, Switch } from '@/components/ui/controls';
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
import { cn } from '@/components/ui/utils';
import { ContentSoftSwap } from '@/components/ui/motion';
import { formatMathSummaryText } from '@/components/MathText';
import { useQuestionManagement } from './useQuestionManagement';

type PoolKindFilter = 'all' | PaperQuestion['kind'];
type PoolStatusFilter = 'all' | PoolStatus;

const POOL_PAGE_SIZE = 50;

function computeNextAvailablePaperNo(
  existingQuestions: readonly PaperQuestion[],
  preferred?: string | null,
): string {
  const used = new Set(existingQuestions.map((q) => normalizeQuestionNo(q.no)));
  const trimmed = preferred?.trim();
  if (trimmed && !used.has(normalizeQuestionNo(trimmed))) {
    return trimmed;
  }
  let maxNum = 0;
  for (const q of existingQuestions) {
    const m = q.no.trim().match(/^(\d+)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let candidate = Math.max(1, maxNum + 1);
  while (used.has(normalizeQuestionNo(String(candidate)))) {
    candidate += 1;
  }
  return String(candidate);
}

export function PoolPhotoCaptureDialog({
  open,
  onOpenChange,
  papers,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  papers: readonly Paper[];
  onCreated: (question: PoolQuestionView, reused: boolean) => void;
}) {
  const { push } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const saveLock = useSubmitLock();

  const [dragOver, setDragOver] = useState(false);
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);
  const [recognized, setRecognized] = useState<RecognizeQuestionResponse | null>(null);
  const [subject, setSubject] = useState('');
  const [kind, setKind] = useState<PaperQuestion['kind']>('written');
  const [optionLayout, setOptionLayout] = useState<OptionLayout>('auto');
  const [maxScoreText, setMaxScoreText] = useState('5');
  const [stemLatex, setStemLatex] = useState('');
  const [optionsText, setOptionsText] = useState('');
  const [answerLatex, setAnswerLatex] = useState('');
  const [analysisLatex, setAnalysisLatex] = useState('');
  const [kpText, setKpText] = useState('');
  const [figureCaption, setFigureCaption] = useState('');
  const [keepCroppedFigure, setKeepCroppedFigure] = useState(true);
  const [alsoAddToPaper, setAlsoAddToPaper] = useState(false);
  const [targetPaperId, setTargetPaperId] = useState('');
  const [paperQuestionNo, setPaperQuestionNo] = useState('');
  const [createdInSession, setCreatedInSession] = useState<{
    question: PoolQuestionView;
    reused: boolean;
  } | null>(null);
  const [formError, setFormError] = useState<string>();

  const readyPapers = useMemo(() => papers.filter((p) => p.status === 'done'), [papers]);

  const targetPaperQuery = useQuery({
    queryKey: ['paper', targetPaperId],
    queryFn: () => api.getPaper(targetPaperId),
    enabled: open && alsoAddToPaper && Boolean(targetPaperId),
  });

  useEffect(() => {
    if (!alsoAddToPaper || !targetPaperId) return;
    const existing = targetPaperQuery.data?.questions ?? [];
    setPaperQuestionNo(computeNextAvailablePaperNo(existing, recognized?.question.no));
  }, [alsoAddToPaper, targetPaperId, targetPaperQuery.data?.questions, recognized?.question.no]);

  const resetState = () => {
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return null;
    });
    setRecognized(null);
    setSubject('');
    setKind('written');
    setOptionLayout('auto');
    setMaxScoreText('5');
    setStemLatex('');
    setOptionsText('');
    setAnswerLatex('');
    setAnalysisLatex('');
    setKpText('');
    setFigureCaption('');
    setKeepCroppedFigure(true);
    setAlsoAddToPaper(false);
    setTargetPaperId('');
    setPaperQuestionNo('');
    setCreatedInSession(null);
    setFormError(undefined);
  };

  useEffect(() => {
    if (!open) resetState();
  }, [open]);

  const recognizeMutation = useMutation({
    mutationFn: async (file: File) => {
      const prepared = await prepareSingleQuestionPhoto(file);
      return api.recognizeQuestion({ image: prepared, checkDuplicates: true });
    },
    onSuccess: (res) => {
      setRecognized(res);
      setCreatedInSession(null);
      setKind(res.question.kind);
      setOptionLayout(res.question.optionLayout ?? 'auto');
      setMaxScoreText(String(res.question.maxScore));
      setStemLatex(res.question.stemLatex);
      setOptionsText(res.question.optionsJson.join('\n'));
      setAnswerLatex(res.question.answerLatex);
      setAnalysisLatex(res.question.analysisLatex);
      setKpText(res.question.knowledgePoints.join(', '));
      setFigureCaption(res.question.figureCaption ?? '');
      setKeepCroppedFigure(Boolean(res.croppedFigure));
      setFormError(undefined);
    },
    onError: (err) => setFormError((err as Error).message),
  });

  const handleImageFile = (file: File | undefined) => {
    if (!file || recognizeMutation.isPending) return;
    const mime = resolveCorrectionImageMime(file);
    if (!mime) {
      setFormError('仅支持 JPEG、PNG 或 WebP 格式图片');
      return;
    }
    if (file.size === 0 || file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
      setFormError('单题图片为空或超过 30 MB 上限，请适当裁剪后重试');
      return;
    }
    setFormError(undefined);
    setSourcePreviewUrl((prev) => {
      if (prev && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev);
      return typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
    });
    recognizeMutation.mutate(file);
  };

  const handleImageFileRef = useRef(handleImageFile);
  handleImageFileRef.current = handleImageFile;

  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleImageFileRef.current(imgs[0]);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedStem = stemLatex.trim();
      const maxScore = Number(maxScoreText);
      if (!trimmedStem) throw new Error('题干内容不能为空');
      if (!Number.isFinite(maxScore) || maxScore < 0) throw new Error('分值必须为非负数字');
      const effectiveOptionLayout = kind === 'choice' ? optionLayout : ('auto' as const);
      const isGraphicOptions = kind === 'choice' && effectiveOptionLayout === 'in_stem_figure';
      const optionsJson = isGraphicOptions
        ? []
        : optionsText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
      const knowledgePoints = kpText
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const inlineFigure =
        keepCroppedFigure && recognized?.croppedFigure ? recognized.croppedFigure : undefined;
      const recQ = recognized?.question;
      const resolvedAnswerSource = answerLatex.trim()
        ? recQ?.answerSource && answerLatex.trim() === recQ.answerLatex.trim()
          ? recQ.answerSource
          : ('teacher' as const)
        : (recQ?.answerSource ?? ('none' as const));
      const sharedRichFields = {
        ...(isGraphicOptions
          ? { structuredOptions: [] }
          : recQ?.structuredOptions?.length
            ? { structuredOptions: recQ.structuredOptions }
            : {}),
        optionLayout: effectiveOptionLayout,
        ...(recQ?.parts?.length ? { parts: recQ.parts } : {}),
        answerSource: resolvedAnswerSource,
        ...(recQ?.figureKind ? { figureKind: recQ.figureKind } : {}),
        ...(recQ?.diagramSpec !== undefined ? { diagramSpec: recQ.diagramSpec } : {}),
        ...(recQ?.figureSvg !== undefined ? { figureSvg: recQ.figureSvg } : {}),
        ...(recQ?.figureTikz !== undefined ? { figureTikz: recQ.figureTikz } : {}),
        ...(recQ?.figureMode ? { figureMode: recQ.figureMode } : {}),
      };

      const created =
        createdInSession ??
        (await api.createPoolQuestion({
          poolStatus: 'verified',
          subject: subject.trim(),
          kind,
          defaultMaxScore: maxScore,
          stemLatex: trimmedStem,
          optionsJson,
          ...sharedRichFields,
          answerLatex: answerLatex.trim(),
          analysisLatex: analysisLatex.trim(),
          figureCaption: figureCaption.trim() || null,
          knowledgePoints,
          inlineFigure,
          deduplicate: true,
        }));

      if (alsoAddToPaper && targetPaperId) {
        const targetNo =
          paperQuestionNo.trim() ||
          computeNextAvailablePaperNo(targetPaperQuery.data?.questions ?? [], recQ?.no);
        try {
          await api.addPaperQuestion(targetPaperId, {
            no: targetNo,
            kind,
            maxScore,
            stemLatex: trimmedStem,
            optionsJson,
            ...sharedRichFields,
            answerLatex: answerLatex.trim(),
            analysisLatex: analysisLatex.trim(),
            figureCaption: figureCaption.trim() || null,
            knowledgePoints,
            figureImage: inlineFigure,
          });
        } catch (addErr) {
          setCreatedInSession(created);
          onCreated(created.question, created.reused);
          throw new Error(
            `题目已存入独立题池，但加入所选试卷失败（${(addErr as Error).message || '题号冲突'}）。请调整「加入试卷题号」后重试，或关闭弹窗。`,
          );
        }
      }
      return created;
    },
    onSuccess: (res) => {
      onCreated(res.question, res.reused);
      onOpenChange(false);
      push(
        res.reused
          ? '题池已存在相同题目，已自动复用避免重复录入'
          : alsoAddToPaper && targetPaperId
            ? '已存入独立题池并同步加入所选试卷'
            : '已直接存入独立题池，可随时勾选零拷贝组卷',
        'success',
      );
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const busy = recognizeMutation.isPending || saveMutation.isPending || saveLock.locked;

  return (
    <ModalDialog
      open={open}
      preventClose={busy}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title="单题拍照直接入题池"
      description="拍照、拖入或粘贴单题截图，AI 引擎自动识别公式与配图后直接存入独立题池，无需先创建容器试卷。"
      widthClass="max-w-3xl"
      footer={
        <DialogActionBar error={formError}>
          <Button
            variant="secondary"
            disabled={busy}
            className="max-sm:min-h-[40px]"
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form="pool-photo-capture-form"
            variant="brand"
            disabled={!stemLatex.trim() || recognizeMutation.isPending}
            loading={saveMutation.isPending || saveLock.locked}
            className="max-sm:min-h-[40px]"
          >
            直接存入独立题池
          </Button>
        </DialogActionBar>
      }
    >
      <form
        id="pool-photo-capture-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (saveLock.lockedRef.current || !stemLatex.trim()) return;
          setFormError(undefined);
          saveLock.trigger(() => saveMutation.mutate());
        }}
        className="space-y-4"
      >
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleImageFile(e.dataTransfer.files?.[0]);
          }}
          className={cn(
            'rounded-[6px] border border-dashed p-3 transition-colors',
            dragOver
              ? 'border-[var(--brand)] bg-[var(--brand-tint)]/45'
              : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-[var(--ink-primary)]">
              <Camera className="h-4 w-4 text-[var(--brand)]" />
              <span className="font-medium">
                {recognizeMutation.isPending
                  ? '正在识别题目公式与配图…'
                  : recognized
                    ? '识别完成，可核对微调后直接入池'
                    : '选择单题照片、拖拽图片，或直接 Ctrl/⌘+V 粘贴截图（也可直接手动填题）'}
              </span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              className="max-sm:min-h-[40px]"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              {recognized ? '重新拍照 / 换图' : '拍照 / 选图'}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              aria-label="选择单题图片入池"
              className="hidden"
              onChange={(e) => {
                handleImageFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
          {recognizeMutation.isPending && (
            <div className="mt-2.5 flex items-center gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs text-[var(--brand-ink)]">
              <Spinner className="h-3.5 w-3.5" />
              <span>AI 引擎正在识别题干公式、裁剪配图并查重…</span>
            </div>
          )}
          {sourcePreviewUrl && !recognized && !recognizeMutation.isPending && (
            <img
              src={sourcePreviewUrl}
              alt="单题预览"
              className="mt-2.5 max-h-40 rounded-[4px] border border-[var(--border-default)] object-contain"
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field id="pool-cap-kind" label="题型">
            <Select
              aria-label="题型"
              value={kind}
              onChange={(e) => setKind(e.target.value as PaperQuestion['kind'])}
              className="max-sm:min-h-[40px] max-sm:text-[16px]"
            >
              {(Object.entries(QUESTION_KIND_LABEL) as Array<[PaperQuestion['kind'], string]>).map(
                ([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ),
              )}
            </Select>
          </Field>
          <Field id="pool-cap-score" label="默认分值">
            <Input
              type="number"
              min="0"
              step="0.5"
              value={maxScoreText}
              onChange={(e) => setMaxScoreText(e.target.value)}
              className="font-mono-data max-sm:min-h-[40px] max-sm:text-[16px]"
            />
          </Field>
          <Field id="pool-cap-subject" label="学科（可选）">
            <Input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="数学 / 物理"
              className="max-sm:min-h-[40px] max-sm:text-[16px]"
            />
          </Field>
        </div>

        <Field id="pool-cap-stem" label="题干内容（支持 LaTeX）" required>
          <Textarea
            rows={4}
            value={stemLatex}
            onChange={(e) => setStemLatex(e.target.value)}
            placeholder="拍照识别后自动填充，也可直接输入题干…"
            className="font-mono-data max-sm:text-[16px] sm:text-xs"
          />
        </Field>

        {kind === 'choice' && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">选择题选项排版</span>
              <div className="inline-flex rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5 text-xs">
                <button
                  type="button"
                  aria-pressed={optionLayout !== 'in_stem_figure'}
                  onClick={() => setOptionLayout('auto')}
                  className={cn(
                    'rounded-[3px] px-2.5 py-1 max-sm:min-h-[36px] cursor-pointer transition-colors',
                    optionLayout !== 'in_stem_figure'
                      ? 'bg-[var(--brand)] text-white font-medium'
                      : 'text-[var(--ink-secondary)]',
                  )}
                >
                  文字/公式选项
                </button>
                <button
                  type="button"
                  aria-pressed={optionLayout === 'in_stem_figure'}
                  onClick={() => setOptionLayout('in_stem_figure')}
                  className={cn(
                    'rounded-[3px] px-2.5 py-1 max-sm:min-h-[36px] cursor-pointer transition-colors',
                    optionLayout === 'in_stem_figure'
                      ? 'bg-[var(--brand)] text-white font-medium'
                      : 'text-[var(--ink-secondary)]',
                  )}
                >
                  选项已在配图中
                </button>
              </div>
            </div>
            {optionLayout === 'in_stem_figure' ? (
              <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)]/60 px-3 py-2 text-xs">
                <span className="text-[var(--brand-ink)]">标准答案键：</span>
                {(['A', 'B', 'C', 'D'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={answerLatex.trim().toUpperCase() === key}
                    onClick={() => setAnswerLatex(key)}
                    className={cn(
                      'inline-flex h-7 w-9 max-sm:min-h-[40px] items-center justify-center rounded-[4px] border font-mono-data font-semibold cursor-pointer transition-colors',
                      answerLatex.trim().toUpperCase() === key
                        ? 'border-[var(--brand)] bg-[var(--brand)] text-white'
                        : 'border-[var(--border-default)] bg-white text-[var(--ink-primary)] hover:border-[var(--brand)]',
                    )}
                  >
                    {key}
                  </button>
                ))}
              </div>
            ) : (
              <Textarea
                aria-label="选择题选项内容（每行一个，支持 LaTeX）"
                rows={3}
                value={optionsText}
                onChange={(e) => setOptionsText(e.target.value)}
                placeholder={'A. $x = 1$\nB. $x = 2$\nC. $x = 3$\nD. $x = 4$'}
                className="font-mono-data max-sm:text-[16px] sm:text-xs"
              />
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="pool-cap-answer" label="参考答案（可选）">
            <Textarea
              rows={2}
              value={answerLatex}
              onChange={(e) => setAnswerLatex(e.target.value)}
              className="font-mono-data max-sm:text-[16px] sm:text-xs"
            />
          </Field>
          <Field id="pool-cap-kp" label="知识点标签（逗号分隔）">
            <Input
              value={kpText}
              onChange={(e) => setKpText(e.target.value)}
              placeholder="勾股定理, 相似三角形"
              className="max-sm:min-h-[40px] max-sm:text-[16px]"
            />
          </Field>
        </div>

        {recognized?.croppedFigure && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <Switch checked={keepCroppedFigure} onCheckedChange={setKeepCroppedFigure} />
              <span className="font-medium text-[var(--ink-primary)]">保留自动裁剪的原题配图</span>
            </label>
            <img
              src={`data:${recognized.croppedFigure.mime};base64,${recognized.croppedFigure.data}`}
              alt="识别配图预览"
              className="max-h-20 rounded-[4px] border border-[var(--border-default)] bg-white object-contain"
            />
          </div>
        )}

        {readyPapers.length > 0 && (
          <div className="space-y-2 border-t border-[var(--border-default)] pt-3 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <Switch checked={alsoAddToPaper} onCheckedChange={setAlsoAddToPaper} />
              <span className="font-medium text-[var(--ink-secondary)]">
                同时加入某张现有试卷（可选，默认仅存入独立题池）
              </span>
            </label>
            {alsoAddToPaper && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <Select
                    aria-label="选择目标试卷"
                    value={targetPaperId}
                    onChange={(e) => setTargetPaperId(e.target.value)}
                    className="max-sm:min-h-[40px] max-sm:text-[16px]"
                  >
                    <option value="">请选择试卷…</option>
                    {readyPapers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}
                      </option>
                    ))}
                  </Select>
                </div>
                {targetPaperId && (
                  <Input
                    id="pool-cap-paper-no"
                    aria-label="加入试卷题号"
                    value={paperQuestionNo}
                    onChange={(e) => setPaperQuestionNo(e.target.value)}
                    placeholder={targetPaperQuery.isLoading ? '自动分配题号…' : '加入试卷题号'}
                    className="font-mono-data max-sm:min-h-[40px] max-sm:text-[16px]"
                  />
                )}
              </div>
            )}
          </div>
        )}
      </form>
    </ModalDialog>
  );
}

export function QuestionPoolView({
  papers,
  initialQuery = '',
  selectedMap,
  setSelectedMap,
}: {
  papers: readonly Paper[];
  initialQuery?: string;
  selectedMap: Map<string, PoolQuestionView>;
  setSelectedMap: React.Dispatch<React.SetStateAction<Map<string, PoolQuestionView>>>;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [queryInput, setQueryInput] = useState(initialQuery);
  const [appliedQuery, setAppliedQuery] = useState(initialQuery);
  const [kindFilter, setKindFilter] = useState<PoolKindFilter>('all');
  const [statusFilter, setStatusFilter] = useState<PoolStatusFilter>('all');
  const [offset, setOffset] = useState(0);
  const [assembleOpen, setAssembleOpen] = useState(false);
  const [photoCaptureOpen, setPhotoCaptureOpen] = useState(false);
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const poolSearch = useRef<HTMLInputElement>(null);
  const [redrawTarget, setRedrawTarget] = useState<PoolQuestionView | null>(null);

  useEffect(() => {
    setQueryInput(initialQuery);
    setAppliedQuery(initialQuery);
    setOffset(0);
  }, [initialQuery]);

  const poolQueryParams = useMemo(
    () => ({
      ...(appliedQuery.trim() ? { q: appliedQuery.trim(), mode: 'hybrid' as const } : {}),
      ...(statusFilter !== 'all' ? { poolStatus: statusFilter } : {}),
      ...(kindFilter !== 'all' ? { kind: kindFilter } : {}),
      limit: POOL_PAGE_SIZE,
      offset,
    }),
    [appliedQuery, statusFilter, kindFilter, offset],
  );

  const poolQuery = useQuery({
    queryKey: ['pool-questions', poolQueryParams],
    queryFn: () => api.listPoolQuestions(poolQueryParams),
  });

  const applyRedraw = (updated: PoolQuestionView) => {
    queryClient.setQueryData(
      ['pool-questions', poolQueryParams],
      (prev: { items: PoolQuestionView[]; total: number } | undefined) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) => (item.id === updated.id ? updated : item)),
            }
          : prev,
    );
    setSelectedMap((prev) => {
      if (!prev.has(updated.id)) return prev;
      const next = new Map(prev);
      next.set(updated.id, updated);
      return next;
    });
    void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
    void queryClient.invalidateQueries({ queryKey: ['paper'] });
    void queryClient.invalidateQueries({ queryKey: ['mistakes'] });
    void queryClient.invalidateQueries({ queryKey: ['class-student-mistakes'] });
    push('AI 矢量重绘完成，已替换为高清矢量图', 'success');
  };

  const items = poolQuery.data?.items ?? [];
  const total = poolQuery.data?.total ?? 0;
  const pageKey = JSON.stringify(poolQueryParams);
  const manage = useQuestionManagement(items, setSelectedMap, pageKey);
  const deleting = manage.plan?.action === 'delete';
  const targets = manage.plan?.targets ?? [];
  const inBasket = targets.filter((q) => selectedMap.has(q.id)).length;
  const hasFilter = Boolean(appliedQuery || kindFilter !== 'all' || statusFilter !== 'all');

  function goToPage(nextOffset: number) {
    // 筛选、翻页与旧确认点击可能发生在同一次渲染前。
    manage.dismiss();
    setOffset(nextOffset);
  }

  useEffect(() => {
    if (poolQuery.isSuccess && !poolQuery.isFetching && offset > 0 && offset >= total) {
      setOffset(Math.max(0, Math.ceil(total / POOL_PAGE_SIZE) - 1) * POOL_PAGE_SIZE);
    }
  }, [poolQuery.isSuccess, poolQuery.isFetching, offset, total]);

  const selectedList = useMemo(() => [...selectedMap.values()], [selectedMap]);
  const selectedTotalScore = useMemo(
    () =>
      Math.round(selectedList.reduce((acc, q) => acc + (q.defaultMaxScore || 0), 0) * 100) / 100,
    [selectedList],
  );
  const assembleCandidates: AssembleCandidateItem[] = useMemo(
    () =>
      selectedList.map((q) => ({
        questionId: q.id,
        stemLatex: q.stemLatex,
        kind: q.kind,
        defaultMaxScore: q.defaultMaxScore,
        parts: q.parts,
        figureKind: q.figureKind,
      })),
    [selectedList],
  );

  const toggleSelect = (q: PoolQuestionView, checked: boolean) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (checked) next.set(q.id, q);
      else next.delete(q.id);
      return next;
    });
  };

  return (
    <div
      data-slot="question-pool-workbench"
      className="space-y-3 pb-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold text-[var(--ink-primary)]">题库</h1>
          {poolQuery.isSuccess && <span className="text-xs text-[var(--ink-muted)]">共 {total} 题</span>}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" disabled={manage.busy}
            className="max-sm:min-h-10" onClick={manage.active ? manage.exit : manage.enter}>
            {manage.active ? <X className="h-4 w-4" /> : <ListChecks className="h-4 w-4" />}
            {manage.active ? '退出管理' : '批量管理'}
          </Button>
          <Button
            size="sm"
            variant="brand"
            className="h-8 max-sm:min-h-[38px]"
            onClick={() => setPhotoCaptureOpen(true)}
          >
            <Camera className="h-3.5 w-3.5" />
            拍照录题
          </Button>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              goToPage(0);
              setAppliedQuery(queryInput);
            }}
            className="flex w-full min-w-0 items-center gap-1.5 md:w-auto md:flex-1"
          >
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                ref={poolSearch}
                aria-label="搜索题库题目"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索题干、公式或考点…"
                className="h-8 max-sm:min-h-[40px] pl-8 pr-9 sm:text-xs max-sm:text-[16px]"
              />
              {queryInput && (
                <button
                  type="button"
                  aria-label="清空题库筛选词"
                  onClick={() => {
                    setQueryInput('');
                    setAppliedQuery('');
                    goToPage(0);
                  }}
                  className="absolute right-1 top-1/2 inline-flex h-7 w-7 max-sm:min-h-[36px] max-sm:min-w-[36px] -translate-y-1/2 items-center justify-center rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <Button type="submit" size="sm" variant="secondary" className="h-8 max-sm:min-h-[40px]">
              搜索
            </Button>
          </form>

          <Select
            aria-label="按题型筛选"
            value={kindFilter}
            onChange={(e) => {
              setKindFilter(e.target.value as PoolKindFilter);
              goToPage(0);
            }}
            className="h-8 w-28 max-sm:min-h-10 max-sm:w-32 sm:text-xs max-sm:text-sm"
          >
            <option value="all">全部题型</option>
            <option value="choice">选择题</option>
            <option value="fill">填空题</option>
            <option value="boolean">判断题</option>
            <option value="written">解答题</option>
          </Select>

          <div role="group" aria-label="按入库状态筛选" className="flex flex-wrap items-center gap-1">
            {(
              [
                { value: 'all', label: '全部状态' },
                { value: 'verified', label: '已入库' },
                { value: 'candidate', label: '待确认' },
              ] as const
            ).map((opt) => {
              const active = statusFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setStatusFilter(opt.value);
                    goToPage(0);
                  }}
                  className={cn(
                    'inline-flex h-8 max-sm:min-h-10 items-center whitespace-nowrap rounded-[4px] border px-2 text-xs font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                      : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <Button size="sm" variant="ghost" className="max-sm:min-h-10 max-sm:px-1"
            onClick={() => navigate('/papers?tab=search')}>
            <Search className="h-3.5 w-3.5 max-sm:hidden" />
            试卷查重
          </Button>
      </div>
      {manage.active && (
        <div className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--brand-border)] bg-[var(--brand-tint)] px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex min-h-8 cursor-pointer items-center gap-2 font-medium">
              <Checkbox
                aria-label="全选本页"
                className="data-[state=indeterminate]:bg-[var(--brand)] data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:after:h-0.5 data-[state=indeterminate]:after:w-2 data-[state=indeterminate]:after:bg-white"
                checked={manage.selected.length > 0 && manage.selected.length < items.length
                  ? 'indeterminate'
                  : items.length > 0 && manage.selected.length === items.length}
                disabled={!items.length || manage.busy}
                onCheckedChange={manage.togglePage}
              />
              全选本页（{items.length} 题）
            </label>
            <span aria-live="polite">已选 {manage.selected.length} 题</span>
            {manage.selected.some((q) => q.usageCount > 0) && <span>已引用的题目不可删除</span>}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="brand" className="max-sm:min-h-10"
              disabled={!manage.verifyCount || manage.busy} onClick={(event) => manage.prepare('verify', event.currentTarget)}>
              <CheckCircle2 className="h-3.5 w-3.5" />确认入库（{manage.verifyCount}）
            </Button>
            <Button size="sm" variant="secondary" className="text-[var(--verdict-wrong)] max-sm:min-h-10"
              disabled={!manage.deleteCount || manage.busy} onClick={(event) => manage.prepare('delete', event.currentTarget)}>
              <Trash2 className="h-3.5 w-3.5" />删除（{manage.deleteCount}）
            </Button>
          </div>
        </div>
      )}
      {!manage.active && selectedList.length > 0 && (
        <div
          data-slot="pool-assemble-bar"
          className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-[4px] bg-[var(--brand)] px-3 py-2 text-white"
        >
          <div className="flex items-center gap-3 text-xs sm:text-sm">
            <span className="hidden sm:inline">组卷篮</span>
            <span className="font-mono-data font-semibold">
              已选 {selectedList.length} 题 · 合计 {formatScore(selectedTotalScore)} 分
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => setSelectedMap(new Map())}
              className="text-white hover:bg-white/10 hover:text-white max-sm:min-h-10">
              清空
            </Button>
            <Button size="sm" variant="secondary" disabled={manage.busy}
              onClick={() => setAssembleOpen(true)} className="max-sm:min-h-10">
              <FileCode2 className="h-3.5 w-3.5" />一键组卷
            </Button>
          </div>
        </div>
      )}
      <ContentSoftSwap swapKey={pageKey}>
      {poolQuery.isLoading ? (
        <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : poolQuery.isError ? (
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="加载题库失败"
          description={(poolQuery.error as Error).message}
          action={
            <Button variant="secondary" onClick={() => void poolQuery.refetch()}>
              重试
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Layers className="h-7 w-7" />}
          title={hasFilter ? '没有符合条件的题目' : '题库中还没有题目'}
          description={hasFilter ? '请换个关键词或调整筛选条件。' : '上传试卷或拍照录入第一道题。'}
          action={
            <Button variant="brand" onClick={() => setPhotoCaptureOpen(true)}>
              <Camera className="h-4 w-4" />
              拍照录题
            </Button>
          }
        />
      ) : (
        <ul
          aria-label="题库列表"
          className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
        >
          {items.map((q, index) => {
            const checked = manage.active ? manage.ids.has(q.id) : selectedMap.has(q.id);
            const statusMeta = getPoolStatusMeta(q.poolStatus);
            const hasFigure = Boolean(q.figureImageKey || q.figureSvg);
            return (
              <li
                key={q.id}
                data-pool-question-id={q.id}
                className={cn(
                  'px-3 py-3 sm:px-5 sm:py-4 transition-colors motion-reduce:transition-none',
                  checked ? 'bg-[var(--brand-tint)]/45' : 'hover:bg-[var(--bg-subtle)]/50',
                )}
              >
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                    <Checkbox
                      checked={checked}
                      className="relative scroll-mt-32 after:absolute after:-inset-2 max-sm:h-5 max-sm:w-5"
                      title={manage.active ? '选择题目' : checked ? '从组卷篮移除' : '加入组卷篮'}
                      aria-label={manage.active ? `管理第 ${index + 1} 题` : `勾选第 ${index + 1} 题加入组卷篮`}
                      disabled={manage.busy}
                      onKeyDown={(event) => {
                        if (manage.active && event.shiftKey && event.key === ' ') {
                          event.preventDefault();
                          if (!event.repeat) manage.toggle(q.id, true);
                        }
                      }}
                      onClick={(event) => {
                        if (manage.active) manage.toggle(q.id, event.shiftKey);
                        else toggleSelect(q, !checked);
                      }}
                    />
                    <span className="font-semibold text-[var(--ink-primary)]">{getQuestionKindLabel(q.kind)}</span>
                    <span className="font-mono-data">{formatScore(q.defaultMaxScore)} 分</span>
                    {q.subject && <span>{q.subject}</span>}
                    {q.parts && q.parts.length > 0 && <span>{q.parts.length} 小问</span>}
                    {q.usageCount > 0 && <span>已被 {q.usageCount} 份试卷引用</span>}
                    {q.answerSource === 'ai_generated' && <Badge tone="review">AI 拟答</Badge>}
                    <span className="ml-auto"><Badge tone={statusMeta.tone}>{statusMeta.label}</Badge></span>
                  </div>
                  <div className="min-w-0 space-y-2 sm:pl-6">
                    <CompositeQuestionView
                      stemLatex={q.stemLatex}
                      figureImageUrl={q.figureImageKey ? api.poolQuestionFigureUrl(q.id, q.figureImageKey) : null}
                      figureSvg={q.figureSvg}
                      figureMode={q.figureMode}
                      figureKind={q.figureKind}
                      figureCaption={q.figureCaption}
                      structuredOptions={q.structuredOptions}
                      optionsJson={q.optionsJson}
                      optionLayout={q.optionLayout}
                      parts={q.parts}
                    />
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                      {q.knowledgePoints.length > 0 && <span className="break-all">{q.knowledgePoints.join(' · ')}</span>}
                      {!manage.active && (
                      <div className="ml-auto flex flex-wrap items-center gap-1.5">
                        {q.poolStatus === 'candidate' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={manage.busy}
                            className="h-7 max-sm:min-h-[40px] px-2 text-xs text-[var(--brand-ink)]"
                            onClick={() => manage.verify(q)}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            确认入库
                          </Button>
                        )}
                        {hasFigure && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={manage.busy}
                            className="h-7 max-sm:min-h-[40px] px-2 text-xs"
                            onClick={(event) => {
                              redrawTrigger.current = event.currentTarget;
                              setRedrawTarget(q);
                            }}
                          >
                            <Sparkles className="h-3 w-3 text-[var(--brand)]" />
                            AI 矢量重绘
                          </Button>
                        )}
                        {q.usageCount === 0 && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={manage.busy}
                            title="删除题目"
                            aria-label={`删除第 ${index + 1} 题`}
                            className="h-7 max-sm:min-h-[40px] max-sm:min-w-[40px] px-1.5 hover:text-[var(--verdict-wrong)]"
                            onClick={(event) => manage.prepare('delete', event.currentTarget, [q])}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                      )}
                    </div>
                    {manage.errors.has(q.id) && (
                      <p role="alert" className="text-xs text-[var(--verdict-wrong)]">{manage.errors.get(q.id)}</p>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      </ContentSoftSwap>

      {total > POOL_PAGE_SIZE && (
        <div
          data-slot="pool-pagination"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs"
        >
          <span className="font-mono-data text-[var(--ink-secondary)]">
            第 {Math.floor(offset / POOL_PAGE_SIZE) + 1} / {Math.ceil(total / POOL_PAGE_SIZE)} 页 · 共 {total} 题
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={offset <= 0 || poolQuery.isFetching}
              onClick={() => goToPage(Math.max(0, offset - POOL_PAGE_SIZE))}
              className="h-8 max-sm:min-h-[40px]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={offset + POOL_PAGE_SIZE >= total || poolQuery.isFetching}
              onClick={() => goToPage(offset + POOL_PAGE_SIZE)}
              className="h-8 max-sm:min-h-[40px]"
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      <AssemblePaperModal
        open={assembleOpen}
        onOpenChange={setAssembleOpen}
        items={assembleCandidates}
        defaultTitle={`精选练习卷（${selectedList.length} 题）`}
        onAssembled={(res) => {
          setSelectedMap(new Map());
          push(`已生成「${res.paper.title}」（共 ${res.questions.length} 题）`, 'success', {
            action: {
              label: '编辑试卷',
              onClick: () => navigate(`/papers/${res.paper.id}`),
            },
          });
        }}
      />

      <PoolPhotoCaptureDialog
        open={photoCaptureOpen}
        onOpenChange={setPhotoCaptureOpen}
        papers={papers}
        onCreated={() => {
          void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
          void queryClient.invalidateQueries({ queryKey: ['papers'] });
        }}
      />

      <RedrawFigureModal
        targetId={redrawTarget?.id}
        returnFocus={() => redrawTrigger.current?.isConnected ? redrawTrigger.current : poolSearch.current}
        open={Boolean(redrawTarget)}
        onOpenChange={(open) => {
          if (!open) setRedrawTarget(null);
        }}
        initialFigureKind={redrawTarget?.figureKind}
        onSubmit={(id, input, signal) => api.redrawPoolQuestionFigure(id, input, { signal })}
        onSuccess={applyRedraw}
      />

      <ConfirmDialog
        open={Boolean(manage.plan)}
        onCloseAutoFocus={manage.onCloseAutoFocus}
        onOpenChange={(open) => { if (!open) manage.cancel(); }}
        title={deleting ? `永久删除 ${targets.length} 道题？` : `确认将 ${targets.length} 道题入库？`}
        description={deleting
          ? '将从题库中永久移除以下题目，删除后无法恢复。'
          : '以下待确认题目将标记为已入库，已有试卷的内容和分值保持原样。'}
        tone={deleting ? 'danger' : 'brand'}
        confirmLabel={deleting ? '确认删除' : '确认入库'}
        loading={manage.busy}
        onConfirm={manage.confirm}
      >
        {Boolean(manage.plan?.skipped) && (
          <p>已跳过 {manage.plan?.skipped} 道{deleting ? '已被试卷引用' : '已入库或待补全'}的题目。</p>
        )}
        {deleting && inBasket > 0 && <p>其中 {inBasket} 道也会从组卷篮移除。</p>}
        <ol className="list-inside list-decimal space-y-2">
          {targets.map((q) => <li key={q.id} className="break-words">{formatMathSummaryText(q.stemLatex) || '题干待补全'}</li>)}
        </ol>
      </ConfirmDialog>
    </div>
  );
}
